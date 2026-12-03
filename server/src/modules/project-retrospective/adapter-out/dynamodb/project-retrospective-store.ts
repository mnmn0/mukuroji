import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import { parseProjectRetrospective, type ProjectRetrospective } from '@mukuroji/contracts'
import { createAuditFieldChanges, createMutationAuditEventPut, type MutationAuditContext } from '../../../audit'
import { ProjectDataError } from '../../../directory'
import type {
  ProjectRetrospectiveScope,
  ProjectRetrospectiveStore as RetrospectiveStore,
  SaveProjectRetrospectiveStoreInput,
} from '../../application/project-retrospective-use-cases'

/** DynamoDB condition checks that pin the caller's authorization in the same transaction. */
export type ProjectRetrospectiveCallerAuthorizationCheck = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Retrospective persistence bound to DynamoDB fences and the request audit context. */
export type ProjectRetrospectiveStore = RetrospectiveStore<ProjectRetrospectiveCallerAuthorizationCheck, MutationAuditContext>

/** Save input bound to DynamoDB fences. */
type SaveInput = SaveProjectRetrospectiveStoreInput<ProjectRetrospectiveCallerAuthorizationCheck, MutationAuditContext>

/** Planning-table record type of one retrospective. */
const ENTRY_TYPE = 'project-retrospective'
/** Schema version of the retrospective row. */
const SCHEMA_VERSION = 1
/** Fields whose changes are recorded in audit events. */
const AUDIT_FIELDS = ['status', 'summary', 'lessons', 'unfinishedWorkItems', 'revision']
/** Free text and record titles are redacted in audit changes; the event records that they changed. */
const AUDIT_REDACTED_FIELDS = ['summary', 'lessons', 'unfinishedWorkItems']

/**
 * Builds the record key prefix of every retrospective of a Team.
 *
 * @param teamId - Team ID.
 * @returns The prefix, which ends with the separator before the Project ID.
 */
function teamPrefix(teamId: string) {
  return `PROJECT_RETROSPECTIVE#${encodeURIComponent(teamId)}#`
}

/**
 * Builds the record key of one Project's retrospective.
 *
 * @param scope - Team and Project.
 * @returns The record key.
 */
function recordKey(scope: Pick<ProjectRetrospectiveScope, 'teamId' | 'projectId'>) {
  return `${teamPrefix(scope.teamId)}${encodeURIComponent(scope.projectId)}`
}

/** Stores each Project's retrospective as one Planning-table row (ADR 0130). */
export class DynamoDbProjectRetrospectiveStore implements ProjectRetrospectiveStore {
  /** Existing Planning table name. */
  private readonly tableName: string
  /** Injected document client. */
  private readonly client: DynamoDBDocumentClient
  /** Audit event table, when audit is configured. */
  private readonly auditTableName: string | undefined

  /**
   * Creates the store.
   *
   * @param tableName - Existing Planning table.
   * @param client - Configured document client.
   * @param auditTableName - Audit event table written in the same transaction, when configured.
   */
  constructor(tableName: string, client: DynamoDBDocumentClient, auditTableName?: string) {
    this.tableName = tableName
    this.client = client
    this.auditTableName = auditTableName
  }

  /**
   * Reads one Project's retrospective with a strongly consistent read.
   *
   * @param scope - Team and Project.
   * @returns The validated retrospective, or `null`.
   */
  async get(scope: ProjectRetrospectiveScope): Promise<ProjectRetrospective | null> {
    const response = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId: scope.workspaceId, recordKey: recordKey(scope) },
      ConsistentRead: true,
    }))
    return response.Item ? parseStoredRow(response.Item, scope) : null
  }

  /**
   * Reads every retrospective of the Team's Projects, following every page. A broken row fails
   * the read instead of being left out.
   *
   * @param workspaceId - Workspace directory ID.
   * @param teamId - Team ID.
   * @returns Every validated retrospective.
   */
  async listTeam(workspaceId: string, teamId: string): Promise<ProjectRetrospective[]> {
    const retrospectives: ProjectRetrospective[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const page = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': teamPrefix(teamId) },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const row of page.Items ?? []) {
        const projectId = row.projectId
        if (typeof projectId !== 'string') throw corruptRetrospective()
        retrospectives.push(parseStoredRow(row, { workspaceId, teamId, projectId }))
      }
      exclusiveStartKey = page.LastEvaluatedKey
    } while (exclusiveStartKey)
    return retrospectives
  }

  /**
   * Stores a retrospective with the caller fences and the audit event in one transaction.
   *
   * @param input - Save input.
   * @returns The stored retrospective.
   */
  async save(input: SaveInput): Promise<ProjectRetrospective> {
    requireCallerAuthorization(input.callerAuthorization)
    const action = input.next.status === 'confirmed' ? 'retrospective_confirmed' : 'retrospective_saved'
    const audit = createMutationAuditEventPut(this.auditTableName, input.auditContext, {
      directoryId: input.workspaceId,
      eventType: `project.${action}`,
      entityType: 'project',
      entityId: input.projectId,
      target: { type: ENTRY_TYPE, id: input.projectId },
      action,
      occurredAt: input.next.updatedAt,
      changes: createAuditFieldChanges(
        input.previous ? { ...input.previous } : undefined,
        { ...input.next },
        AUDIT_FIELDS,
        AUDIT_REDACTED_FIELDS,
      ),
      metadata: { projectId: input.projectId, teamId: input.teamId },
    })
    try {
      await this.client.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: {
                workspaceId: input.workspaceId,
                recordKey: recordKey(input),
                entryType: ENTRY_TYPE,
                schemaVersion: SCHEMA_VERSION,
                ...input.next,
              },
              ...(input.previous
                ? {
                    ConditionExpression: '#type = :type AND #revision = :revision',
                    ExpressionAttributeNames: { '#type': 'entryType', '#revision': 'revision' },
                    ExpressionAttributeValues: { ':type': ENTRY_TYPE, ':revision': input.previous.revision },
                  }
                : { ConditionExpression: 'attribute_not_exists(recordKey)' }),
            },
          },
          ...input.callerAuthorization,
          ...(audit ? [audit] : []),
        ],
      }))
    } catch (error) {
      if (isTransactionCanceled(error)) {
        throw new ProjectDataError(409, 'ProjectRetrospectiveConflict', 'The retrospective or your permissions changed. Reload and try again.')
      }
      throw new ProjectDataError(502, 'ProjectRetrospectiveStorageFailure', 'Retrospective storage request failed.')
    }
    return input.next
  }
}

/** Keeps retrospectives in memory for tests and local runs without DynamoDB. */
export class InMemoryProjectRetrospectiveStore implements ProjectRetrospectiveStore {
  /** Stored retrospectives by Workspace and record key. */
  private readonly rows = new Map<string, ProjectRetrospective>()

  /**
   * Reads one Project's retrospective.
   *
   * @param scope - Team and Project.
   * @returns The retrospective, or `null`.
   */
  async get(scope: ProjectRetrospectiveScope): Promise<ProjectRetrospective | null> {
    return this.rows.get(memoryKey(scope)) ?? null
  }

  /**
   * Reads every retrospective of a Team.
   *
   * @param workspaceId - Workspace directory ID.
   * @param teamId - Team ID.
   * @returns The Team's retrospectives.
   */
  async listTeam(workspaceId: string, teamId: string): Promise<ProjectRetrospective[]> {
    const prefix = `${workspaceId}\u0000${teamPrefix(teamId)}`
    return [...this.rows.entries()].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value)
  }

  /**
   * Stores a retrospective when the stored revision still matches.
   *
   * @param input - Save input.
   * @returns The stored retrospective.
   */
  async save(input: SaveInput): Promise<ProjectRetrospective> {
    requireCallerAuthorization(input.callerAuthorization)
    const current = this.rows.get(memoryKey(input))
    if ((current?.revision ?? 0) !== (input.previous?.revision ?? 0)) {
      throw new ProjectDataError(409, 'ProjectRetrospectiveConflict', 'The retrospective changed. Reload and try again.')
    }
    this.rows.set(memoryKey(input), input.next)
    return input.next
  }
}

/**
 * Builds the in-memory key of one retrospective.
 *
 * @param scope - Workspace, Team, and Project.
 * @returns The key.
 */
function memoryKey(scope: ProjectRetrospectiveScope) {
  return `${scope.workspaceId}\u0000${recordKey(scope)}`
}

/**
 * Validates a stored row against the scope it was read for.
 *
 * @param row - Stored row.
 * @param scope - Workspace, Team, and Project the row must belong to.
 * @returns The retrospective.
 * @throws ProjectDataError 502 when the row is broken.
 */
function parseStoredRow(row: Record<string, unknown>, scope: ProjectRetrospectiveScope): ProjectRetrospective {
  if (
    row.entryType !== ENTRY_TYPE ||
    row.schemaVersion !== SCHEMA_VERSION ||
    row.workspaceId !== scope.workspaceId ||
    row.recordKey !== recordKey(scope)
  ) {
    throw corruptRetrospective()
  }
  const retrospective = parseProjectRetrospective(row)
  if (!retrospective || retrospective.teamId !== scope.teamId || retrospective.projectId !== scope.projectId) {
    throw corruptRetrospective()
  }
  return retrospective
}

/**
 * Refuses a write without caller fences, so a misconfigured route cannot skip them.
 *
 * @param checks - Caller fences.
 * @throws ProjectDataError 503 when there are none.
 */
function requireCallerAuthorization(checks: readonly unknown[]) {
  if (checks.length === 0) {
    throw new ProjectDataError(503, 'ProjectRetrospectiveAuthorizationUnavailable', 'Caller authorization is unavailable.')
  }
}

/**
 * Tells whether a DynamoDB error is a canceled transaction.
 *
 * @param error - Thrown error.
 * @returns Whether a condition or a concurrent write canceled the transaction.
 */
function isTransactionCanceled(error: unknown) {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'TransactionCanceledException'
}

/**
 * Builds the error for a stored retrospective that does not parse.
 *
 * @returns The error.
 */
function corruptRetrospective() {
  return new ProjectDataError(502, 'ProjectRetrospectiveStorageFailure', 'A stored retrospective is broken.')
}
