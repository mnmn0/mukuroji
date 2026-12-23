import { createHash } from 'node:crypto'
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'
import { AGENT_RUN_DISPATCH_STATES, type AgentRunDispatchState } from '@mukuroji/contracts'
import {
  AGENT_DISPATCH_RETENTION_SECONDS,
  AGENT_DISPATCH_SCHEMA_VERSION,
  type StoredAgentDispatch,
  type StoredAgentDispatchClaim,
} from '../../domain/agent-dispatch'
import { createAgentRunIntegrityError } from '../../domain/agent-run-error'
import { AGENT_USAGE_TTL_ATTRIBUTE } from './agent-run-usage-store'

/** One item of a DynamoDB transaction. */
type DispatchTransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Sort key prefix of dispatch rows (ADR 0147). */
export const AGENT_DISPATCH_RECORD_KEY_PREFIX = 'agent-dispatch#'

/**
 * Sort key prefix of dispatch claim rows. It differs from {@link AGENT_DISPATCH_RECORD_KEY_PREFIX}
 * before the `#`, so a `begins_with` on either prefix never reads the other kind.
 */
export const AGENT_DISPATCH_CLAIM_RECORD_KEY_PREFIX = 'agent-dispatch-claim#'

/**
 * Builds the sort key of a dispatch.
 *
 * @param dispatchId - Dispatch ID.
 * @returns Sort key.
 */
export function agentDispatchRecordKey(dispatchId: string): string {
  return `${AGENT_DISPATCH_RECORD_KEY_PREFIX}${dispatchId}`
}

/**
 * Builds the sort key of a Work Item's dispatch claim. The Work Item ID is hashed like artifact
 * keys, so the key stays short and free of the separator.
 *
 * @param workItemId - Work Item ID.
 * @returns Sort key.
 */
export function agentDispatchClaimRecordKey(workItemId: string): string {
  return `${AGENT_DISPATCH_CLAIM_RECORD_KEY_PREFIX}${createHash('sha256').update(workItemId).digest('base64url')}`
}

/**
 * Computes the TTL of a dispatch's rows: a day after the dispatch was recorded.
 *
 * @param dispatch - Dispatch.
 * @returns Epoch seconds.
 */
function retentionEpochSeconds(dispatch: Pick<StoredAgentDispatch, 'createdAt'>): number {
  return Math.floor(Date.parse(dispatch.createdAt) / 1_000) + AGENT_DISPATCH_RETENTION_SECONDS
}

/**
 * Builds the writes that record a dispatch and claim its Work Item while it is pending.
 *
 * @param tableName - Agent Runs table name.
 * @param partition - Team partition of the dispatch.
 * @param dispatch - New dispatch in the `sending` state.
 * @returns The dispatch put, which fails when the dispatch exists, then the claim put, which fails
 * while the claim of another dispatch has not expired.
 */
export function createAgentDispatchItems(
  tableName: string,
  partition: string,
  dispatch: StoredAgentDispatch,
): DispatchTransactItem[] {
  const usageExpiresAt = retentionEpochSeconds(dispatch)
  return [
    {
      Put: {
        TableName: tableName,
        Item: {
          directoryTeamId: partition,
          recordKey: agentDispatchRecordKey(dispatch.dispatchId),
          entityType: 'agent-dispatch',
          schemaVersion: AGENT_DISPATCH_SCHEMA_VERSION,
          workspaceId: dispatch.directoryId,
          teamId: dispatch.teamId,
          dispatchId: dispatch.dispatchId,
          workItemId: dispatch.workItemId,
          ...(dispatch.workItemKey === undefined ? {} : { workItemKey: dispatch.workItemKey }),
          workItemCreatedAt: dispatch.workItemCreatedAt,
          ...(dispatch.workItemProjectId === undefined ? {} : { workItemProjectId: dispatch.workItemProjectId }),
          memberId: dispatch.memberId,
          repositoryId: dispatch.repositoryId,
          installationId: dispatch.installationId,
          repository: dispatch.repository,
          correlationId: dispatch.correlationId,
          state: dispatch.state,
          createdAt: dispatch.createdAt,
          exchangeDeadline: dispatch.exchangeDeadline,
          [AGENT_USAGE_TTL_ATTRIBUTE]: usageExpiresAt,
        },
        ConditionExpression: 'attribute_not_exists(#recordKey)',
        ExpressionAttributeNames: { '#recordKey': 'recordKey' },
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: {
          directoryTeamId: partition,
          recordKey: agentDispatchClaimRecordKey(dispatch.workItemId),
          entityType: 'agent-dispatch-claim',
          schemaVersion: AGENT_DISPATCH_SCHEMA_VERSION,
          workspaceId: dispatch.directoryId,
          teamId: dispatch.teamId,
          workItemId: dispatch.workItemId,
          dispatchId: dispatch.dispatchId,
          expiresAt: dispatch.exchangeDeadline,
          [AGENT_USAGE_TTL_ATTRIBUTE]: usageExpiresAt,
        },
        // ISO 8601 UTC times of the same format compare in time order.
        ConditionExpression: 'attribute_not_exists(#recordKey) OR #expiresAt <= :now',
        ExpressionAttributeNames: { '#recordKey': 'recordKey', '#expiresAt': 'expiresAt' },
        ExpressionAttributeValues: { ':now': dispatch.createdAt },
      },
    },
  ]
}

/**
 * Builds the writes that mark a dispatch GitHub refused, or never confirmed, as failed and release
 * its claim.
 *
 * @param tableName - Agent Runs table name.
 * @param partition - Team partition of the dispatch.
 * @param dispatch - Dispatch as recorded.
 * @param releaseClaim - Whether the claim names the dispatch as read; a claim another dispatch
 *   took after this one's expired, or one already deleted, is left alone.
 * @returns The state update, conditioned on the dispatch still being this reservation and `sending`,
 * then, when releasing, the claim delete, conditioned on the claim still naming this reservation.
 */
export function createAgentDispatchFailureItems(
  tableName: string,
  partition: string,
  dispatch: StoredAgentDispatch,
  releaseClaim: boolean,
): DispatchTransactItem[] {
  const stateUpdate: DispatchTransactItem = {
    Update: {
      TableName: tableName,
      Key: { directoryTeamId: partition, recordKey: agentDispatchRecordKey(dispatch.dispatchId) },
      UpdateExpression: 'SET #state = :failed',
      // Bound to this reservation: a later dispatch with the same ID, recorded after this row
      // expired, is never failed by a request that read this one.
      ConditionExpression: '#state = :sending AND #createdAt = :createdAt',
      ExpressionAttributeNames: { '#state': 'state', '#createdAt': 'createdAt' },
      ExpressionAttributeValues: { ':failed': 'failed', ':sending': 'sending', ':createdAt': dispatch.createdAt },
    },
  }
  if (!releaseClaim) return [stateUpdate]
  return [
    stateUpdate,
    {
      Delete: {
        TableName: tableName,
        Key: { directoryTeamId: partition, recordKey: agentDispatchClaimRecordKey(dispatch.workItemId) },
        // The claim's expiry comes from the reservation, so it names this reservation, not a later one.
        ConditionExpression: '#dispatchId = :dispatchId AND #expiresAt = :expiresAt',
        ExpressionAttributeNames: { '#dispatchId': 'dispatchId', '#expiresAt': 'expiresAt' },
        ExpressionAttributeValues: { ':dispatchId': dispatch.dispatchId, ':expiresAt': dispatch.exchangeDeadline },
      },
    },
  ]
}

/**
 * Builds the writes that consume a dispatch once: the workflow's exchange moves it from
 * `dispatched` to `exchanged`. The claim row stays and expires on its own, so the Work Item is not
 * dispatched again while the agent starts its Run.
 *
 * @param tableName - Agent Runs table name.
 * @param partition - Team partition of the dispatch.
 * @param dispatch - Dispatch as read.
 * @param exchangedAt - Exchange time.
 * @returns The state update, conditioned on the dispatch still being `dispatched` before its deadline,
 * then a check that the Work Item's claim still names this reservation. The exchange time is taken
 * before the write, so the deadline alone could let an exchange that reached the table late commit
 * after another dispatch took the expired claim.
 */
export function createAgentDispatchExchangeItems(
  tableName: string,
  partition: string,
  dispatch: StoredAgentDispatch,
  exchangedAt: Date,
): DispatchTransactItem[] {
  return [{
    Update: {
      TableName: tableName,
      Key: { directoryTeamId: partition, recordKey: agentDispatchRecordKey(dispatch.dispatchId) },
      UpdateExpression: 'SET #state = :exchanged, #exchangedAt = :now',
      // ISO 8601 UTC times of the same format compare in time order.
      ConditionExpression: '#state = :dispatched AND #exchangeDeadline > :now',
      ExpressionAttributeNames: { '#state': 'state', '#exchangedAt': 'exchangedAt', '#exchangeDeadline': 'exchangeDeadline' },
      ExpressionAttributeValues: { ':exchanged': 'exchanged', ':dispatched': 'dispatched', ':now': exchangedAt.toISOString() },
    },
  }, {
    ConditionCheck: {
      TableName: tableName,
      Key: { directoryTeamId: partition, recordKey: agentDispatchClaimRecordKey(dispatch.workItemId) },
      // The claim's expiry comes from the reservation, so it names this reservation, not a later one.
      ConditionExpression: '#dispatchId = :dispatchId AND #expiresAt = :expiresAt',
      ExpressionAttributeNames: { '#dispatchId': 'dispatchId', '#expiresAt': 'expiresAt' },
      ExpressionAttributeValues: { ':dispatchId': dispatch.dispatchId, ':expiresAt': dispatch.exchangeDeadline },
    },
  }]
}

/**
 * Builds the write that marks a dispatch GitHub took as `dispatched`, the only state the workflow
 * can exchange, with the name the event went to.
 *
 * @param tableName - Agent Runs table name.
 * @param partition - Team partition of the dispatch.
 * @param dispatch - Dispatch as recorded.
 * @param repository - `owner/repo` the event went to.
 * @returns The update, conditioned on the dispatch still being this reservation and `sending`.
 */
export function createAgentDispatchSentItems(
  tableName: string,
  partition: string,
  dispatch: StoredAgentDispatch,
  repository: string,
): DispatchTransactItem[] {
  return [
    {
      Update: {
        TableName: tableName,
        Key: { directoryTeamId: partition, recordKey: agentDispatchRecordKey(dispatch.dispatchId) },
        UpdateExpression: 'SET #state = :dispatched, #repository = :repository',
        ConditionExpression: '#state = :sending AND #createdAt = :createdAt',
        ExpressionAttributeNames: { '#state': 'state', '#repository': 'repository', '#createdAt': 'createdAt' },
        ExpressionAttributeValues: {
          ':dispatched': 'dispatched', ':sending': 'sending', ':repository': repository, ':createdAt': dispatch.createdAt,
        },
      },
    },
  ]
}

/**
 * Builds the write that records the name a dispatch went to, when the repository was renamed
 * after it was linked.
 *
 * @param tableName - AgentRunsTable name.
 * @param partition - Team partition key.
 * @param dispatch - Dispatch as recorded.
 * @param repository - `owner/repo` GitHub resolved for the repository ID.
 * @returns The update, conditioned on the row still holding the name read with the dispatch, so a
 *   name observed before a concurrent replay recorded a newer one does not overwrite it.
 */
export function createAgentDispatchRepositoryItems(
  tableName: string,
  partition: string,
  dispatch: StoredAgentDispatch,
  repository: string,
): DispatchTransactItem[] {
  return [
    {
      Update: {
        TableName: tableName,
        Key: { directoryTeamId: partition, recordKey: agentDispatchRecordKey(dispatch.dispatchId) },
        UpdateExpression: 'SET #repository = :repository',
        ConditionExpression:
          'attribute_exists(#recordKey) AND #repository = :recordedRepository AND #createdAt = :createdAt',
        ExpressionAttributeNames: { '#recordKey': 'recordKey', '#repository': 'repository', '#createdAt': 'createdAt' },
        ExpressionAttributeValues: {
          ':repository': repository, ':recordedRepository': dispatch.repository, ':createdAt': dispatch.createdAt,
        },
      },
    },
  ]
}

/**
 * Checks that a stored value is a dispatch state.
 *
 * @param value - Stored value.
 * @returns Whether it is one of {@link AGENT_RUN_DISPATCH_STATES}.
 */
function isAgentDispatchState(value: unknown): value is AgentRunDispatchState {
  return AGENT_RUN_DISPATCH_STATES.some((state) => state === value)
}

/**
 * Reads a required non-empty string from a stored row.
 *
 * @param item - Stored row.
 * @param name - Attribute name.
 * @returns The value.
 */
function storedString(item: Record<string, unknown>, name: string): string {
  const value = item[name]
  if (typeof value !== 'string' || value.length === 0) throw createAgentRunIntegrityError()
  return value
}

/**
 * Reads a required UTC timestamp from a stored row. Conditions compare these strings in time
 * order, so only the `toISOString()` form the writer stores is accepted.
 *
 * @param item - Stored row.
 * @param name - Attribute name.
 * @returns The timestamp.
 */
function storedTimestamp(item: Record<string, unknown>, name: string): string {
  const value = storedString(item, name)
  const time = Date.parse(value)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw createAgentRunIntegrityError()
  return value
}

/**
 * Parses a stored dispatch row and fails closed on any unexpected shape.
 *
 * @param item - Stored row.
 * @param expected - Scope and dispatch the row must belong to.
 * @param expected.directoryId - Workspace ID.
 * @param expected.teamId - Team ID.
 * @param expected.dispatchId - Dispatch ID the row was read by.
 * @returns The dispatch.
 * @throws AgentRunError integrity failure for a malformed or misplaced row.
 */
export function parseAgentDispatch(
  item: Record<string, unknown>,
  expected: {
    /** Workspace ID. */
    directoryId: string
    /** Team ID. */
    teamId: string
    /** Dispatch ID the row was read by. */
    dispatchId: string
  },
): StoredAgentDispatch {
  if (
    item.entityType !== 'agent-dispatch' ||
    item.schemaVersion !== AGENT_DISPATCH_SCHEMA_VERSION ||
    item.workspaceId !== expected.directoryId ||
    item.teamId !== expected.teamId ||
    item.dispatchId !== expected.dispatchId ||
    !isAgentDispatchState(item.state) ||
    (item.workItemKey !== undefined && (typeof item.workItemKey !== 'string' || item.workItemKey === '')) ||
    (item.workItemProjectId !== undefined && (typeof item.workItemProjectId !== 'string' || item.workItemProjectId === '')) ||
    (item.state === 'exchanged') !== (item.exchangedAt !== undefined)
  ) {
    throw createAgentRunIntegrityError()
  }
  return {
    directoryId: expected.directoryId,
    teamId: expected.teamId,
    dispatchId: expected.dispatchId,
    workItemId: storedString(item, 'workItemId'),
    ...(typeof item.workItemKey === 'string' ? { workItemKey: item.workItemKey } : {}),
    workItemCreatedAt: storedTimestamp(item, 'workItemCreatedAt'),
    ...(typeof item.workItemProjectId === 'string' ? { workItemProjectId: item.workItemProjectId } : {}),
    memberId: storedString(item, 'memberId'),
    repositoryId: storedString(item, 'repositoryId'),
    installationId: storedString(item, 'installationId'),
    repository: storedString(item, 'repository'),
    correlationId: storedString(item, 'correlationId'),
    state: item.state,
    createdAt: storedTimestamp(item, 'createdAt'),
    exchangeDeadline: storedTimestamp(item, 'exchangeDeadline'),
    ...(item.exchangedAt === undefined ? {} : { exchangedAt: storedTimestamp(item, 'exchangedAt') }),
  }
}

/**
 * Parses a stored dispatch claim row and fails closed on any unexpected shape.
 *
 * @param item - Stored row.
 * @param expected - Scope and Work Item the row must belong to.
 * @param expected.directoryId - Workspace ID.
 * @param expected.teamId - Team ID.
 * @param expected.workItemId - Work Item ID the row was read by.
 * @returns The claim.
 * @throws AgentRunError integrity failure for a malformed or misplaced row.
 */
export function parseAgentDispatchClaim(
  item: Record<string, unknown>,
  expected: {
    /** Workspace ID. */
    directoryId: string
    /** Team ID. */
    teamId: string
    /** Work Item ID the row was read by. */
    workItemId: string
  },
): StoredAgentDispatchClaim {
  if (
    item.entityType !== 'agent-dispatch-claim' ||
    item.schemaVersion !== AGENT_DISPATCH_SCHEMA_VERSION ||
    item.workspaceId !== expected.directoryId ||
    item.teamId !== expected.teamId ||
    item.workItemId !== expected.workItemId
  ) {
    throw createAgentRunIntegrityError()
  }
  return {
    workItemId: expected.workItemId,
    dispatchId: storedString(item, 'dispatchId'),
    expiresAt: storedTimestamp(item, 'expiresAt'),
  }
}
