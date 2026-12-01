import {
  BatchGetCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  isSlackChannelId,
  isSlackIngestRetentionDays,
  parseSlackChannelTarget,
  SLACK_INGEST_DEFAULT_RETENTION_DAYS,
  type SlackChannelBackfillStatus,
  type SlackChannelTarget,
} from '@mukuroji/contracts'
import { createMutationAuditEventPut, type MutationAuditContext } from '../../../audit'
import { isSlackTeamOrAppId, isSlackTs, isSlackUserId } from '../../domain/slack-events'
import { isSlackTokenFingerprint } from '../../domain/slack-token-fingerprint'
import { messageExpiresAt } from '../../domain/slack-message'
import { SlackIngestError } from '../../errors'
import type {
  SlackBackfillProgress,
  SlackBackfillProgressRef,
  SlackChannelRecord,
  SlackIngestAuditInput,
  SlackIngestSettings,
  SlackIngestStore,
  SlackInstallation,
  SlackMessageRef,
  SlackMembershipChange,
  SlackMessageWriteOutcome,
  StoredSlackMessage,
} from '../../application/ports/slack-ingest-ports'

/** Prefix of every Slack ingest row in the Developer Platform table. */
const PREFIX = 'slack-ingest#'
/** Record key of the settings row. */
const SETTINGS_KEY = `${PREFIX}settings`
/** Record key of the installation row. */
const INSTALLATION_KEY = `${PREFIX}installation`
/** Schema version of every row. */
const SCHEMA_VERSION = 1
/** Attempts of a conditional message write that lost a race. */
const MESSAGE_WRITE_ATTEMPTS = 3

/** Most deletes in one cleanup transaction, leaving room for the mapping fence. */
const TRANSACTION_DELETE_LIMIT = 99
/** Backfill states accepted from storage. */
const BACKFILL_STATUSES: readonly SlackChannelBackfillStatus[] = ['pending', 'running', 'completed', 'failed']

/** Transaction item of a DynamoDB write. */
type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Stored row as returned by the document client. */
type Row = Record<string, unknown>

/**
 * Builds a channel row key.
 *
 * @param channelId - Channel ID.
 * @returns The record key.
 */
function channelKey(channelId: string): string {
  return `${PREFIX}channel#${channelId}`
}

/**
 * Builds the key prefix of a channel's message rows.
 *
 * @param channelId - Channel ID.
 * @returns The prefix.
 */
function messagePrefix(channelId: string): string {
  return `${PREFIX}message#${channelId}#`
}

/**
 * Builds a message row key.
 *
 * @param ref - Message.
 * @returns The record key.
 */
function messageKey(ref: SlackMessageRef): string {
  return `${messagePrefix(ref.channelId)}${ref.ts}`
}

/**
 * Builds the key prefix of one Work Item key's index rows.
 *
 * @param key - Canonical Work Item key.
 * @returns The prefix.
 */
function keyIndexPrefix(key: string): string {
  return `${PREFIX}key#${key}#`
}

/**
 * Builds a key index row key. The time comes first so a descending query reads the newest
 * messages first.
 *
 * @param key - Canonical Work Item key.
 * @param ref - Message.
 * @returns The record key.
 */
function keyIndexKey(key: string, ref: SlackMessageRef): string {
  return `${keyIndexPrefix(key)}${ref.ts}#${ref.channelId}`
}

/**
 * Builds a user name cache row key.
 *
 * @param userId - Slack user ID.
 * @returns The record key.
 */
function userKey(userId: string): string {
  return `${PREFIX}user#${userId}`
}

/**
 * Creates the error for a malformed stored row.
 *
 * @returns The error.
 */
function corruptRow(): SlackIngestError {
  return new SlackIngestError('unavailable', 'SlackIngestRowInvalid', 'Stored Slack data is unavailable.')
}

/**
 * Reports whether a transaction or write failed only on its conditions.
 *
 * @param error - Thrown SDK error.
 * @returns Whether a condition failed.
 */
function isConditionFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false
  if (error.name === 'ConditionalCheckFailedException') return true
  if (error.name !== 'TransactionCanceledException' || !('CancellationReasons' in error)) return false
  const reasons = error.CancellationReasons
  return Array.isArray(reasons) && reasons.some((reason: unknown) =>
    typeof reason === 'object' && reason !== null && 'Code' in reason && reason.Code === 'ConditionalCheckFailed')
}

/**
 * Reports whether a cancelled transaction failed the condition of one item.
 *
 * @param error - Thrown error.
 * @param index - Item position in the transaction.
 * @returns Whether that item's condition failed.
 */
function isConditionFailureAt(error: unknown, index: number): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false
  if (error.name !== 'TransactionCanceledException' || !('CancellationReasons' in error)) return false
  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return false
  const reason: unknown = reasons[index]
  return typeof reason === 'object' && reason !== null && 'Code' in reason && reason.Code === 'ConditionalCheckFailed'
}

/**
 * Lists the transaction items whose condition failed.
 *
 * @param error - Thrown error.
 * @returns Indexes of the failed items, empty when the error is not a cancelled transaction.
 */
function failedConditionIndexes(error: unknown): number[] {
  if (typeof error !== 'object' || error === null || !('name' in error)) return []
  if (error.name !== 'TransactionCanceledException' || !('CancellationReasons' in error)) return []
  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return []
  return reasons.flatMap((reason: unknown, index) =>
    typeof reason === 'object' && reason !== null && 'Code' in reason && reason.Code === 'ConditionalCheckFailed' ? [index] : [])
}

/**
 * Requires a row to be written by this schema version, so an unknown row fails closed.
 *
 * @param row - Stored row.
 * @throws SlackIngestError `SlackIngestRowInvalid` for another or missing schema version.
 */
function requireCurrentSchema(row: Row): void {
  if (row.schemaVersion !== SCHEMA_VERSION) throw corruptRow()
}

/**
 * Waits before retrying unprocessed keys, with full jitter.
 *
 * @param attempt - Retry number, from 1.
 */
async function backoff(attempt: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * 2 ** attempt))
}

/**
 * Tells whether a transaction was cancelled by any failed condition.
 *
 * @param error - Thrown error.
 * @returns Whether some item's condition failed.
 */
function isTransactionConditionFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false
  if (error.name !== 'TransactionCanceledException' || !('CancellationReasons' in error)) return false
  const reasons = error.CancellationReasons
  return Array.isArray(reasons) && reasons.some((reason: unknown) =>
    typeof reason === 'object' && reason !== null && 'Code' in reason && reason.Code === 'ConditionalCheckFailed')
}

/**
 * Reads a string array of Work Item keys from a row.
 *
 * @param value - Stored value.
 * @returns The keys.
 * @throws SlackIngestError when the value is not a string array.
 */
function readKeys(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((key) => typeof key === 'string')) throw corruptRow()
  return value.map(String)
}

/**
 * Parses a channel row.
 *
 * @param row - Stored row.
 * @returns The channel.
 * @throws SlackIngestError when the row is malformed.
 */
function parseChannel(row: Row): SlackChannelRecord {
  requireCurrentSchema(row)
  const { channelId, name, isPrivate, membership, mappingRevision, membershipEventTs, updatedAt } = row
  if (
    !isSlackChannelId(channelId) ||
    (membershipEventTs !== undefined && typeof membershipEventTs !== 'string') ||
    row.recordKey !== channelKey(channelId) ||
    (name !== undefined && typeof name !== 'string') ||
    typeof isPrivate !== 'boolean' ||
    (membership !== 'joined' && membership !== 'left') ||
    typeof mappingRevision !== 'number' ||
    typeof updatedAt !== 'string'
  ) {
    throw corruptRow()
  }
  let target: SlackChannelTarget | undefined
  try {
    target = row.target === undefined ? undefined : parseSlackChannelTarget(row.target)
  } catch {
    throw corruptRow()
  }
  const backfill = readBackfill(row.backfill)
  const backfillProgress = readBackfillProgress(row.backfillProgress)
  return {
    channelId,
    ...(typeof name === 'string' ? { name } : {}),
    isPrivate,
    membership,
    ...(target ? { target } : {}),
    mappingRevision,
    ...(backfill ? { backfill } : {}),
    ...(backfillProgress ? { backfillProgress } : {}),
    ...(typeof membershipEventTs === 'string' ? { membershipEventTs } : {}),
    updatedAt,
  }
}

/**
 * Parses a stored backfill state.
 *
 * @param value - Stored value.
 * @returns The state, when present.
 * @throws SlackIngestError when the value is malformed.
 */
function readBackfill(value: unknown): SlackChannelRecord['backfill'] {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) throw corruptRow()
  const status = BACKFILL_STATUSES.find((candidate) => candidate === Reflect.get(value, 'status'))
  const importedCount = Reflect.get(value, 'importedCount')
  if (!status || typeof importedCount !== 'number') throw corruptRow()
  return { status, importedCount }
}

/**
 * Parses a stored load advance.
 *
 * @param value - Stored value.
 * @returns The advance, when present.
 * @throws SlackIngestError when the value is malformed.
 */
function readBackfillProgress(value: unknown): SlackBackfillProgress | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) throw corruptRow()
  const step = Reflect.get(value, 'step')
  const load = Reflect.get(value, 'load')
  const continuation: unknown = Reflect.get(value, 'continuation')
  if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0) throw corruptRow()
  if (load !== undefined && typeof load !== 'string') throw corruptRow()
  const base = { step, ...(typeof load === 'string' ? { load } : {}) }
  if (continuation === undefined) return base
  if (typeof continuation !== 'object' || continuation === null) throw corruptRow()
  const cursor = Reflect.get(continuation, 'cursor')
  const examined = Reflect.get(continuation, 'examined')
  if (typeof cursor !== 'string' || typeof examined !== 'number' || !Number.isSafeInteger(examined) || examined < 0) {
    throw corruptRow()
  }
  return { ...base, continuation: { cursor, examined } }
}

/**
 * Builds the condition that the stored load advance is the one a page belongs to.
 *
 * @param expected - Step and load of the page.
 * @returns The condition expression, using `#step`, `#load`, `:expectedStep` and `:expectedLoad`.
 */
function progressCondition(expected: SlackBackfillProgressRef): string {
  if (expected.load !== undefined) {
    return '(backfillProgress.#step = :expectedStep AND backfillProgress.#load = :expectedLoad)'
  }
  const same = '(backfillProgress.#step = :expectedStep AND attribute_not_exists(backfillProgress.#load))'
  // The mapping's load has no progress attribute until it advances, which counts as step 0.
  return expected.step === 0 ? `(attribute_not_exists(backfillProgress) OR ${same})` : same
}

/** A message row, which may be a deletion tombstone. */
type MessageRow = {
  /** Message, absent for a tombstone. */
  message?: StoredSlackMessage
  /** Stored version. */
  version: string
  /** Keys indexed for the message. */
  keys: string[]
}

/**
 * Parses a message row.
 *
 * @param row - Stored row.
 * @returns The message or tombstone.
 * @throws SlackIngestError when the row is malformed.
 */
function parseMessageRow(row: Row): MessageRow {
  requireCurrentSchema(row)
  const { channelId, ts, version } = row
  if (!isSlackChannelId(channelId) || !isSlackTs(ts) || typeof version !== 'string') throw corruptRow()
  if (row.recordKey !== messageKey({ channelId, ts })) throw corruptRow()
  if (row.deleted === true) return { version, keys: [] }
  const { userId, text, permalink, expiresAt, threadTs, editedTs, authorName } = row
  if (
    !isSlackUserId(userId) ||
    typeof text !== 'string' ||
    typeof permalink !== 'string' ||
    typeof expiresAt !== 'number' ||
    (threadTs !== undefined && !isSlackTs(threadTs)) ||
    (editedTs !== undefined && !isSlackTs(editedTs)) ||
    (authorName !== undefined && typeof authorName !== 'string')
  ) {
    throw corruptRow()
  }
  const keys = readKeys(row.keys)
  return {
    version,
    keys,
    message: {
      channelId,
      ts,
      ...(isSlackTs(threadTs) ? { threadTs } : {}),
      userId,
      text,
      version,
      ...(isSlackTs(editedTs) ? { editedTs } : {}),
      ...(typeof authorName === 'string' ? { authorName } : {}),
      keys,
      permalink,
      expiresAt,
    },
  }
}

/**
 * Splits a list into chunks.
 *
 * @param items - Items.
 * @param size - Chunk size.
 * @returns Chunks in order.
 */
function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

/** Slack ingest rows in the Developer Platform table, partitioned by Workspace (ADR 0113). */
export class DynamoDbSlackIngestStore implements SlackIngestStore<MutationAuditContext> {
  /** Developer Platform table name. */
  private readonly tableName: string
  /** Document client. */
  private readonly client: DynamoDBDocumentClient
  /** Audit table written with administrator changes, when audit is configured. */
  private readonly auditTableName: string | undefined

  /**
   * Creates the store.
   *
   * @param tableName - Developer Platform table name.
   * @param client - Document client.
   * @param auditTableName - Audit table, when configured.
   */
  constructor(tableName: string, client: DynamoDBDocumentClient, auditTableName?: string) {
    this.tableName = tableName
    this.client = client
    this.auditTableName = auditTableName
  }

  /**
   * Reads one row with a consistent read.
   *
   * @param workspaceId - Workspace ID.
   * @param recordKey - Record key.
   * @returns The row, when present.
   */
  private async getRow(workspaceId: string, recordKey: string): Promise<Row | undefined> {
    const response = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey },
      ConsistentRead: true,
    }))
    return response.Item
  }

  /**
   * Builds the audit put of an administrator change.
   *
   * @param workspaceId - Workspace ID.
   * @param audit - Audit input.
   * @param event - Event details.
   * @returns The transaction item, when audit is configured.
   */
  private auditPut(
    workspaceId: string,
    audit: SlackIngestAuditInput<MutationAuditContext>,
    event: { eventType: string, action: string, entityId: string, metadata: Record<string, unknown> },
  ): TransactItem | undefined {
    return createMutationAuditEventPut(this.auditTableName, audit.context, {
      directoryId: workspaceId,
      eventType: event.eventType,
      entityType: 'slack-ingest',
      entityId: event.entityId,
      target: { type: 'slack-ingest', id: event.entityId },
      action: event.action,
      occurredAt: audit.now,
      changes: [],
      metadata: event.metadata,
    })
  }

  /**
   * Builds the condition that a channel is still joined with the mapping a reader saw, for a write
   * in another table that depends on that mapping, such as a decision recorded from the channel.
   * Every map, unmap, or remap advances the mapping revision, so an unchanged revision means an
   * unchanged target.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param mappingRevision - Mapping revision the reader saw.
   * @returns The transaction item.
   */
  channelMappingFence(workspaceId: string, channelId: string, mappingRevision: number): TransactItem {
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { workspaceId, recordKey: channelKey(channelId) },
        ConditionExpression: 'mappingRevision = :revision AND membership = :joined AND attribute_exists(#target)',
        ExpressionAttributeNames: { '#target': 'target' },
        ExpressionAttributeValues: { ':revision': mappingRevision, ':joined': 'joined' },
      },
    }
  }

  /**
   * Reads the Workspace settings.
   *
   * @param workspaceId - Workspace ID.
   * @returns The settings or the defaults.
   */
  async getSettings(workspaceId: string): Promise<SlackIngestSettings> {
    const row = await this.getRow(workspaceId, SETTINGS_KEY)
    if (!row) return { retentionDays: SLACK_INGEST_DEFAULT_RETENTION_DAYS, revision: 0 }
    requireCurrentSchema(row)
    if (!isSlackIngestRetentionDays(row.retentionDays) || typeof row.revision !== 'number') throw corruptRow()
    return { retentionDays: row.retentionDays, revision: row.revision }
  }

  /**
   * Saves the retention while the revision is unchanged.
   *
   * @param workspaceId - Workspace ID.
   * @param retentionDays - New retention.
   * @param expectedRevision - Revision read.
   * @param audit - Audit input.
   * @returns The saved settings.
   */
  async saveSettings(
    workspaceId: string,
    retentionDays: number,
    expectedRevision: number,
    audit: SlackIngestAuditInput<MutationAuditContext>,
  ): Promise<SlackIngestSettings> {
    const revision = expectedRevision + 1
    const auditItem = this.auditPut(workspaceId, audit, {
      eventType: 'slack_ingest.settings_updated',
      action: 'settings_updated',
      entityId: 'settings',
      metadata: { retentionDays },
    })
    const items: TransactItem[] = [
      {
        Put: {
          TableName: this.tableName,
          Item: {
            workspaceId,
            recordKey: SETTINGS_KEY,
            entryType: 'slack-ingest-settings',
            schemaVersion: SCHEMA_VERSION,
            retentionDays,
            revision,
            updatedAt: audit.now,
          },
          ...(expectedRevision === 0
            ? { ConditionExpression: 'attribute_not_exists(recordKey)' }
            : {
                ConditionExpression: '#revision = :expected',
                ExpressionAttributeNames: { '#revision': 'revision' },
                ExpressionAttributeValues: { ':expected': expectedRevision },
              }),
        },
      },
      ...(auditItem ? [auditItem] : []),
    ]
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: items }))
    } catch (error) {
      if (isConditionFailure(error)) {
        throw new SlackIngestError('conflict', 'SlackIngestSettingsConflict', 'The settings changed. Reload and try again.')
      }
      throw error
    }
    return { retentionDays, revision }
  }

  /**
   * Reads the stored installation.
   *
   * @param workspaceId - Workspace ID.
   * @returns The installation, when stored.
   */
  async getInstallation(workspaceId: string): Promise<SlackInstallation | undefined> {
    const row = await this.getRow(workspaceId, INSTALLATION_KEY)
    if (!row) return undefined
    requireCurrentSchema(row)
    const { teamId, tokenFingerprint, teamOrigin, botUserId, checkedAt } = row
    if (typeof teamOrigin !== 'string' || !isSlackUserId(botUserId) || typeof checkedAt !== 'string') throw corruptRow()
    if (teamId !== undefined && !isSlackTeamOrAppId(teamId)) throw corruptRow()
    if (tokenFingerprint !== undefined && !isSlackTokenFingerprint(tokenFingerprint)) throw corruptRow()
    return {
      ...(typeof teamId === 'string' ? { teamId } : {}),
      ...(typeof tokenFingerprint === 'string' ? { tokenFingerprint } : {}),
      teamOrigin,
      botUserId,
      checkedAt,
    }
  }

  /**
   * Saves the installation.
   *
   * @param workspaceId - Workspace ID.
   * @param installation - Installation.
   */
  async putInstallation(workspaceId: string, installation: SlackInstallation): Promise<void> {
    await this.client.send(new PutCommand({
      TableName: this.tableName,
      Item: {
        workspaceId,
        recordKey: INSTALLATION_KEY,
        entryType: 'slack-ingest-installation',
        schemaVersion: SCHEMA_VERSION,
        ...installation,
      },
    }))
  }

  /**
   * Reads one channel.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @returns The channel, when stored.
   */
  async getChannel(workspaceId: string, channelId: string): Promise<SlackChannelRecord | undefined> {
    const row = await this.getRow(workspaceId, channelKey(channelId))
    return row ? parseChannel(row) : undefined
  }

  /**
   * Lists every stored channel, reading every page.
   *
   * @param workspaceId - Workspace ID.
   * @returns Channels.
   */
  async listChannels(workspaceId: string): Promise<SlackChannelRecord[]> {
    const channels: SlackChannelRecord[] = []
    let startKey: Record<string, unknown> | undefined
    do {
      const response = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': `${PREFIX}channel#` },
        ConsistentRead: true,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }))
      for (const row of response.Items ?? []) channels.push(parseChannel(row))
      startKey = response.LastEvaluatedKey
    } while (startKey)
    return channels
  }

  /**
   * Records the bot joining or leaving a channel.
   *
   * @param workspaceId - Workspace ID.
   * @param channel - Channel facts.
   * @returns The channel.
   */
  async recordMembership(
    workspaceId: string,
    channel: SlackMembershipChange,
  ): Promise<SlackChannelRecord> {
    let response
    try {
      response = await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { workspaceId, recordKey: channelKey(channel.channelId) },
        UpdateExpression: [
          'SET entryType = :entryType, schemaVersion = :schemaVersion, channelId = :channelId',
          'isPrivate = :isPrivate, membership = :membership, updatedAt = :now',
          'mappingRevision = if_not_exists(mappingRevision, :zero)',
          ...(channel.name ? ['#name = :name'] : []),
          ...(channel.eventTs ? ['membershipEventTs = :eventTs'] : []),
        ].join(', '),
        // A delayed or redelivered event never undoes a newer join or leave.
        ...(channel.eventTs
          ? { ConditionExpression: 'attribute_not_exists(membershipEventTs) OR membershipEventTs <= :eventTs' }
          : {}),
        ...(channel.name ? { ExpressionAttributeNames: { '#name': 'name' } } : {}),
        ExpressionAttributeValues: {
          ':entryType': 'slack-ingest-channel',
          ':schemaVersion': SCHEMA_VERSION,
          ':channelId': channel.channelId,
          ':isPrivate': channel.isPrivate,
          ':membership': channel.membership,
          ':now': channel.now,
          ':zero': 0,
          ...(channel.name ? { ':name': channel.name } : {}),
          ...(channel.eventTs ? { ':eventTs': channel.eventTs } : {}),
        },
        ReturnValues: 'ALL_NEW',
      }))
    } catch (error) {
      if (!isConditionFailure(error)) throw error
      const current = await this.getChannel(workspaceId, channel.channelId)
      if (!current) throw corruptRow()
      return current
    }
    if (!response.Attributes) throw corruptRow()
    return parseChannel(response.Attributes)
  }

  /**
   * Changes a channel's mapping and resets its load.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param target - New target, or `undefined`.
   * @param expectedRevision - Mapping revision read.
   * @param audit - Audit input.
   * @returns The channel.
   */
  async setChannelTarget(
    workspaceId: string,
    channelId: string,
    target: SlackChannelTarget | undefined,
    expectedRevision: number,
    audit: SlackIngestAuditInput<MutationAuditContext>,
  ): Promise<SlackChannelRecord> {
    const auditItem = this.auditPut(workspaceId, audit, {
      eventType: target ? 'slack_ingest.channel_mapped' : 'slack_ingest.channel_unmapped',
      action: target ? 'channel_mapped' : 'channel_unmapped',
      entityId: channelId,
      metadata: { channelId, ...(target ? { target } : {}) },
    })
    const items: TransactItem[] = [
      {
        Update: {
          TableName: this.tableName,
          Key: { workspaceId, recordKey: channelKey(channelId) },
          UpdateExpression: target
            ? 'SET #target = :target, mappingRevision = :next, backfill = :backfill, updatedAt = :now REMOVE backfillProgress'
            : 'SET mappingRevision = :next, updatedAt = :now REMOVE #target, backfill, backfillProgress',
          ConditionExpression: 'attribute_exists(recordKey) AND mappingRevision = :expected',
          ExpressionAttributeNames: { '#target': 'target' },
          ExpressionAttributeValues: {
            ':expected': expectedRevision,
            ':next': expectedRevision + 1,
            ':now': audit.now,
            ...(target ? { ':target': target, ':backfill': { status: 'pending', importedCount: 0 } } : {}),
          },
        },
      },
      ...(auditItem ? [auditItem] : []),
    ]
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: items }))
    } catch (error) {
      if (isConditionFailure(error)) {
        if (!await this.getRow(workspaceId, channelKey(channelId))) {
          throw new SlackIngestError('not-found', 'SlackChannelNotFound', 'The bot has not joined this channel.')
        }
        throw new SlackIngestError('conflict', 'SlackChannelMappingConflict', 'The channel changed. Reload and try again.')
      }
      throw error
    }
    const updated = await this.getChannel(workspaceId, channelId)
    if (!updated) throw corruptRow()
    return updated
  }

  /**
   * Updates a load while its mapping is current.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param mappingRevision - Mapping revision.
   * @param backfill - New load state.
   * @param now - ISO 8601 time.
   * @param progress - Advance, conditional on `expected` when given.
   * @returns Whether the mapping, and the step when given, were current.
   */
  async updateBackfill(
    workspaceId: string,
    channelId: string,
    mappingRevision: number,
    backfill: NonNullable<SlackChannelRecord['backfill']>,
    now: string,
    progress?: { expected?: SlackBackfillProgressRef, joinEventTs?: string, newLoad?: boolean, next: SlackBackfillProgress },
  ): Promise<boolean> {
    const expected = progress?.expected
    const joinTs = progress?.joinEventTs
    const newLoad = progress?.newLoad === true && progress.next.load !== undefined ? progress.next.load : undefined
    const stepCondition = (expected ? ` AND ${progressCondition(expected)}` : '') +
      (joinTs === undefined ? '' : ' AND membershipEventTs = :joinEventTs') +
      (newLoad ? ' AND (attribute_not_exists(backfillProgress.#load) OR backfillProgress.#load <> :newLoad)' : '')
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { workspaceId, recordKey: channelKey(channelId) },
        UpdateExpression: progress
          ? 'SET backfill = :backfill, backfillProgress = :progress, updatedAt = :now'
          : 'SET backfill = :backfill, updatedAt = :now',
        ConditionExpression: `attribute_exists(#target) AND mappingRevision = :revision${stepCondition}`,
        ExpressionAttributeNames: {
          '#target': 'target',
          ...(expected ? { '#step': 'step' } : {}),
          ...(expected || newLoad ? { '#load': 'load' } : {}),
        },
        ExpressionAttributeValues: {
          ':backfill': backfill,
          ':now': now,
          ':revision': mappingRevision,
          ...(progress ? { ':progress': progress.next } : {}),
          ...(expected ? { ':expectedStep': expected.step } : {}),
          ...(expected?.load === undefined ? {} : { ':expectedLoad': expected.load }),
          ...(joinTs === undefined ? {} : { ':joinEventTs': joinTs }),
          ...(newLoad === undefined ? {} : { ':newLoad': newLoad }),
        },
      }))
      return true
    } catch (error) {
      if (isConditionFailure(error)) return false
      throw error
    }
  }

  /**
   * Reads a message row.
   *
   * @param workspaceId - Workspace ID.
   * @param ref - Message.
   * @returns The row, when stored.
   */
  private async getMessageRow(workspaceId: string, ref: SlackMessageRef): Promise<MessageRow | undefined> {
    const row = await this.getRow(workspaceId, messageKey(ref))
    return row ? parseMessageRow(row) : undefined
  }

  /**
   * Builds the condition that the stored row is still the one read.
   *
   * @param existing - Row read, or `undefined` when there was none.
   * @returns Condition fields of the put.
   */
  private unchangedCondition(existing: MessageRow | undefined) {
    return existing
      ? {
          ConditionExpression: '#version = :previousVersion',
          ExpressionAttributeNames: { '#version': 'version' },
          ExpressionAttributeValues: { ':previousVersion': existing.version },
        }
      : { ConditionExpression: 'attribute_not_exists(recordKey)' }
  }

  /**
   * Builds the key index changes from the old keys to the new ones.
   *
   * @param workspaceId - Workspace ID.
   * @param ref - Message.
   * @param oldKeys - Keys indexed now.
   * @param newKeys - Keys to index.
   * @param expiresAt - TTL of new index rows.
   * @returns Transaction items.
   */
  private keyIndexItems(
    workspaceId: string,
    ref: SlackMessageRef,
    oldKeys: readonly string[],
    newKeys: readonly string[],
    expiresAt: number,
  ): TransactItem[] {
    return [
      ...oldKeys.filter((key) => !newKeys.includes(key)).map((key): TransactItem => ({
        Delete: { TableName: this.tableName, Key: { workspaceId, recordKey: keyIndexKey(key, ref) } },
      })),
      ...newKeys.map((key): TransactItem => ({
        Put: {
          TableName: this.tableName,
          Item: {
            workspaceId,
            recordKey: keyIndexKey(key, ref),
            entryType: 'slack-ingest-key',
            schemaVersion: SCHEMA_VERSION,
            key,
            channelId: ref.channelId,
            ts: ref.ts,
            expiresAt,
          },
        },
      })),
    ]
  }

  /**
   * Writes a message with its key rows unless a newer version or a deletion is stored. The same
   * transaction checks the channel mapping and the settings, so a remap or a retention change
   * made after the job read them is never written over.
   *
   * @param workspaceId - Workspace ID.
   * @param message - Message, with the expiry computed from the settings read.
   * @param mappingRevision - Channel mapping revision from the job or the channel row it read.
   * @param settingsRevision - Settings revision from the settings read the expiry came from.
   * @returns `written`; `stale` when a newer version or a tombstone is stored; `unmapped` when
   * the channel is unmapped or remapped; `retention-changed` when the settings changed.
   */
  async putMessage(
    workspaceId: string,
    message: StoredSlackMessage,
    mappingRevision: number,
    settingsRevision: number,
  ): Promise<SlackMessageWriteOutcome> {
    for (let attempt = 1; ; attempt += 1) {
      const existing = await this.getMessageRow(workspaceId, message)
      if (existing && (!existing.message || existing.version >= message.version)) return 'stale'
      const items: TransactItem[] = [
        {
          // An unmap or remap after the job read the channel fences this write out.
          ConditionCheck: {
            TableName: this.tableName,
            Key: { workspaceId, recordKey: channelKey(message.channelId) },
            ConditionExpression: 'mappingRevision = :revision AND attribute_exists(#target)',
            ExpressionAttributeNames: { '#target': 'target' },
            ExpressionAttributeValues: { ':revision': mappingRevision },
          },
        },
        {
          // A retention change after the job read the settings would leave this expiry too long.
          ConditionCheck: {
            TableName: this.tableName,
            Key: { workspaceId, recordKey: SETTINGS_KEY },
            ConditionExpression: settingsRevision === 0
              ? 'attribute_not_exists(recordKey)'
              : '#revision = :settingsRevision',
            ...(settingsRevision === 0
              ? {}
              : {
                  ExpressionAttributeNames: { '#revision': 'revision' },
                  ExpressionAttributeValues: { ':settingsRevision': settingsRevision },
                }),
          },
        },
        {
          Put: {
            TableName: this.tableName,
            Item: {
              workspaceId,
              recordKey: messageKey(message),
              entryType: 'slack-ingest-message',
              schemaVersion: SCHEMA_VERSION,
              ...message,
            },
            ...this.unchangedCondition(existing),
          },
        },
        ...this.keyIndexItems(workspaceId, message, existing?.keys ?? [], message.keys, message.expiresAt),
      ]
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems: items }))
        return 'written'
      } catch (error) {
        if (isConditionFailureAt(error, 0)) return 'unmapped'
        if (isConditionFailureAt(error, 1)) return 'retention-changed'
        if (!isConditionFailure(error) || attempt >= MESSAGE_WRITE_ATTEMPTS) throw error
      }
    }
  }

  /**
   * Replaces a message with a tombstone and removes its key rows.
   *
   * @param workspaceId - Workspace ID.
   * @param ref - Message.
   * @param eventTs - Deletion timestamp.
   * @param expiresAt - Tombstone TTL.
   */
  async deleteMessage(workspaceId: string, ref: SlackMessageRef, eventTs: string, expiresAt: number): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const existing = await this.getMessageRow(workspaceId, ref)
      if (existing && !existing.message) return
      const items: TransactItem[] = [
        {
          Put: {
            TableName: this.tableName,
            Item: {
              workspaceId,
              recordKey: messageKey(ref),
              entryType: 'slack-ingest-message',
              schemaVersion: SCHEMA_VERSION,
              channelId: ref.channelId,
              ts: ref.ts,
              version: eventTs,
              deleted: true,
              expiresAt,
            },
            ...this.unchangedCondition(existing),
          },
        },
        ...this.keyIndexItems(workspaceId, ref, existing?.keys ?? [], [], expiresAt),
      ]
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems: items }))
        return
      } catch (error) {
        if (!isConditionFailure(error) || attempt >= MESSAGE_WRITE_ATTEMPTS) throw error
      }
    }
  }

  /**
   * Reads stored messages, leaving out tombstones, missing rows, and rows past their TTL.
   *
   * @param workspaceId - Workspace ID.
   * @param refs - Messages.
   * @returns Messages that exist.
   */
  async getMessages(workspaceId: string, refs: readonly SlackMessageRef[]): Promise<StoredSlackMessage[]> {
    const messages: StoredSlackMessage[] = []
    const nowSeconds = Math.floor(Date.now() / 1000)
    for (const batch of chunk(refs, 100)) {
      let keys: Record<string, unknown>[] = batch.map((ref) => ({ workspaceId, recordKey: messageKey(ref) }))
      for (let attempt = 0; keys.length > 0; attempt += 1) {
        if (attempt >= 5) throw new SlackIngestError('unavailable', 'SlackIngestReadUnavailable', 'Stored Slack data is temporarily unavailable.')
        if (attempt > 0) await backoff(attempt)
        const response = await this.client.send(new BatchGetCommand({
          RequestItems: { [this.tableName]: { Keys: keys, ConsistentRead: true } },
        }))
        for (const row of response.Responses?.[this.tableName] ?? []) {
          const parsed = parseMessageRow(row)
          if (parsed.message && parsed.message.expiresAt > nowSeconds) messages.push(parsed.message)
        }
        keys = response.UnprocessedKeys?.[this.tableName]?.Keys ?? []
      }
    }
    return messages
  }

  /**
   * Lists the messages indexed under a Work Item key.
   *
   * @param workspaceId - Workspace ID.
   * @param key - Work Item key.
   * @param limit - Most references.
   * @returns References and whether more exist.
   */
  async listMessageRefsByKey(
    workspaceId: string,
    key: string,
    limit: number,
  ): Promise<{ refs: SlackMessageRef[], truncated: boolean }> {
    const refs: SlackMessageRef[] = []
    const nowSeconds = Math.floor(Date.now() / 1000)
    let startKey: Record<string, unknown> | undefined
    do {
      const response = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': keyIndexPrefix(key) },
        ScanIndexForward: false,
        Limit: limit + 1,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }))
      for (const row of response.Items ?? []) {
        const { channelId, ts } = row
        requireCurrentSchema(row)
        if (
          !isSlackChannelId(channelId) || !isSlackTs(ts) || row.recordKey !== keyIndexKey(key, { channelId, ts }) ||
          typeof row.expiresAt !== 'number'
        ) {
          throw corruptRow()
        }
        // A row past its TTL that DynamoDB has not removed yet does not take a place in the page.
        if (row.expiresAt <= nowSeconds) continue
        refs.push({ channelId, ts })
      }
      startKey = response.LastEvaluatedKey
    } while (startKey && refs.length <= limit)
    return { refs: refs.slice(0, limit), truncated: refs.length > limit }
  }

  /**
   * Lists a channel's newest stored messages. The sort key ends in the Slack timestamp, so a
   * descending query reads the newest first and stops at the oldest timestamp asked for.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param oldestTs - Leaves out messages older than this timestamp.
   * @param limit - Most messages to return.
   * @returns Messages newest first, without tombstones or rows past their TTL.
   */
  async listRecentChannelMessages(
    workspaceId: string,
    channelId: string,
    oldestTs: string,
    limit: number,
  ): Promise<StoredSlackMessage[]> {
    const messages: StoredSlackMessage[] = []
    const nowSeconds = Math.floor(Date.now() / 1000)
    const prefix = messagePrefix(channelId)
    let startKey: Record<string, unknown> | undefined
    do {
      const response = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND recordKey BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':workspaceId': workspaceId,
          ':from': `${prefix}${oldestTs}`,
          // `~` sorts after every digit and `.`, so this bound covers each timestamp.
          ':to': `${prefix}~`,
        },
        ScanIndexForward: false,
        // An edit or delete committed just before the question must not show its old text.
        ConsistentRead: true,
        Limit: limit,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }))
      for (const row of response.Items ?? []) {
        const parsed = parseMessageRow(row)
        if (parsed.message && parsed.message.expiresAt > nowSeconds) messages.push(parsed.message)
      }
      startKey = response.LastEvaluatedKey
    } while (startKey && messages.length < limit)
    return messages.slice(0, limit)
  }

  /**
   * Deletes up to `limit` messages of a channel with their key rows, keeping tombstones.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param beforeTs - Deletes only older messages, when given.
   * @param limit - Most rows read.
   * @param mappingRevision - Expected channel mapping revision.
   * @param afterTs - Continues after this timestamp, when given.
   * @returns Count, cursor, whether none remain, and whether the mapping changed.
   */
  async deleteChannelMessages(
    workspaceId: string,
    channelId: string,
    beforeTs: string | undefined,
    limit: number,
    mappingRevision: number,
    afterTs?: string,
  ): Promise<{ deleted: number, done: boolean, next?: string, superseded?: true }> {
    const prefix = messagePrefix(channelId)
    const rows: MessageRow[] = []
    const refs: SlackMessageRef[] = []
    let examined = 0
    let lastTs: string | undefined
    let startKey: Record<string, unknown> | undefined = afterTs
      ? { workspaceId, recordKey: `${prefix}${afterTs}` }
      : undefined
    do {
      const response = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: beforeTs
          ? 'workspaceId = :workspaceId AND recordKey BETWEEN :start AND :end'
          : 'workspaceId = :workspaceId AND begins_with(recordKey, :start)',
        ExpressionAttributeValues: {
          ':workspaceId': workspaceId,
          ':start': prefix,
          ...(beforeTs ? { ':end': `${prefix}${beforeTs}` } : {}),
        },
        Limit: limit - examined,
        // A message written just before the cleanup must be seen, or the job would end early.
        ConsistentRead: true,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }))
      for (const row of response.Items ?? []) {
        examined += 1
        if (isSlackTs(row.ts)) lastTs = row.ts
        const parsed = parseMessageRow(row)
        // A tombstone keeps rejecting older versions until its TTL, even across a remap.
        if (!parsed.message || !isSlackTs(row.ts)) continue
        rows.push(parsed)
        refs.push({ channelId, ts: row.ts })
      }
      startKey = response.LastEvaluatedKey
    } while (startKey && examined < limit)

    // Each transaction holds the mapping fence and whole messages with their key rows.
    const fence: TransactItem = {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { workspaceId, recordKey: channelKey(channelId) },
        ConditionExpression: 'mappingRevision = :revision',
        ExpressionAttributeValues: { ':revision': mappingRevision },
      },
    }
    const transactions: { items: TransactItem[], messages: number }[] = []
    let pending: TransactItem[] = []
    let pendingMessages = 0
    rows.forEach((row, index) => {
      const ref = refs[index]
      if (!ref) return
      // The message delete holds only while the row is the version read and not yet a tombstone,
      // so a deletion that lands after the query keeps its tombstone.
      const items: TransactItem[] = [
        {
          Delete: {
            TableName: this.tableName,
            Key: { workspaceId, recordKey: messageKey(ref) },
            ConditionExpression: '#version = :version AND attribute_not_exists(deleted)',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':version': row.version },
          },
        },
        ...row.keys.map((key) => ({
          Delete: { TableName: this.tableName, Key: { workspaceId, recordKey: keyIndexKey(key, ref) } },
        })),
      ]
      if (pending.length + items.length > TRANSACTION_DELETE_LIMIT) {
        transactions.push({ items: pending, messages: pendingMessages })
        pending = []
        pendingMessages = 0
      }
      pending.push(...items)
      pendingMessages += 1
    })
    if (pending.length > 0) transactions.push({ items: pending, messages: pendingMessages })
    let deleted = 0
    for (const { items, messages } of transactions) {
      try {
        await this.client.send(new TransactWriteCommand({ TransactItems: [fence, ...items] }))
        deleted += messages
      } catch (error) {
        if (isConditionFailureAt(error, 0)) return { deleted, done: true, superseded: true }
        // A message changed after it was read: read the same page again.
        if (isTransactionConditionFailure(error)) return { deleted, done: false, ...(afterTs ? { next: afterTs } : {}) }
        throw error
      }
    }
    const done = startKey === undefined
    return { deleted, done, ...(!done && lastTs ? { next: lastTs } : {}) }
  }

  /**
   * Shortens the expiry of a channel's remaining messages and their key rows. Each row is updated
   * only when it still exists and expires later, so the change never lengthens a TTL.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param afterTs - Continues after this message, when given.
   * @param retentionDays - Days messages are kept.
   * @param limit - Most messages to read.
   * @returns The `ts` to continue after, or nothing when done.
   */
  async shortenChannelExpiry(
    workspaceId: string,
    channelId: string,
    afterTs: string | undefined,
    retentionDays: number,
    limit: number,
  ): Promise<{ next?: string }> {
    const prefix = messagePrefix(channelId)
    const response = await this.client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :start)',
      ExpressionAttributeValues: { ':workspaceId': workspaceId, ':start': prefix },
      Limit: limit,
      ConsistentRead: true,
      ...(afterTs ? { ExclusiveStartKey: { workspaceId, recordKey: messageKey({ channelId, ts: afterTs }) } } : {}),
    }))
    let last: string | undefined
    for (const row of response.Items ?? []) {
      const parsed = parseMessageRow(row)
      if (isSlackTs(row.ts)) last = row.ts
      const message = parsed.message
      if (!message) continue
      const expiresAt = messageExpiresAt(message.ts, retentionDays)
      if (message.expiresAt <= expiresAt) continue
      // The message and its key rows change together, and only while the row is still this
      // version of a live message whose expiry is still later, so a concurrent edit, deletion or
      // shorter sweep is never overwritten with a longer expiry.
      const shorten = (recordKey: string, versioned: boolean): TransactItem => ({
        Update: {
          TableName: this.tableName,
          Key: { workspaceId, recordKey },
          UpdateExpression: 'SET expiresAt = :expiresAt',
          ConditionExpression: versioned
            ? 'attribute_exists(recordKey) AND #version = :version AND attribute_not_exists(deleted) AND expiresAt > :expiresAt'
            : 'attribute_exists(recordKey)',
          ...(versioned ? { ExpressionAttributeNames: { '#version': 'version' } } : {}),
          ExpressionAttributeValues: { ':expiresAt': expiresAt, ...(versioned ? { ':version': message.version } : {}) },
        },
      })
      let items = [
        shorten(messageKey(message), true),
        ...parsed.keys.map((key) => shorten(keyIndexKey(key, message), false)),
      ]
      for (let attempt = 1; ; attempt += 1) {
        try {
          await this.client.send(new TransactWriteCommand({ TransactItems: items }))
          break
        } catch (error) {
          const failed = failedConditionIndexes(error)
          if (failed.length === 0) throw error
          // The message changed since it was read; its new write carries its own expiry.
          if (failed.includes(0)) break
          // A key row TTL removed first must not keep the message's expiry long: retry without it.
          if (attempt >= parsed.keys.length + 1) throw error
          items = items.filter((_item, index) => !failed.includes(index))
        }
      }
    }
    return response.LastEvaluatedKey && last ? { next: last } : {}
  }

  /**
   * Reads a cached author name.
   *
   * @param workspaceId - Workspace ID.
   * @param userId - Slack user ID.
   * @returns The name, `null`, or `undefined` when not cached.
   */
  async getUserName(workspaceId: string, userId: string): Promise<string | null | undefined> {
    const response = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: userKey(userId) },
    }))
    const row = response.Item
    if (!row) return undefined
    requireCurrentSchema(row)
    if (typeof row.expiresAt !== 'number' || row.expiresAt <= Math.floor(Date.now() / 1000)) return undefined
    return typeof row.displayName === 'string' ? row.displayName : null
  }

  /**
   * Caches an author name.
   *
   * @param workspaceId - Workspace ID.
   * @param userId - Slack user ID.
   * @param name - Name or `null`.
   * @param expiresAt - Cache TTL.
   */
  async putUserName(workspaceId: string, userId: string, name: string | null, expiresAt: number): Promise<void> {
    await this.client.send(new PutCommand({
      TableName: this.tableName,
      Item: {
        workspaceId,
        recordKey: userKey(userId),
        entryType: 'slack-ingest-user',
        schemaVersion: SCHEMA_VERSION,
        userId,
        ...(name === null ? {} : { displayName: name }),
        expiresAt,
      },
    }))
  }
}
