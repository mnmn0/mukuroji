import {
  BatchGetCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import { isUsageBucketStart, type AgentUsageBucket } from '../../domain/agent-run-usage'
import { isLateForWorkItemAgentCostCheckpoints } from '../../domain/work-item-agent-cost-limit'
import {
  AGENT_ACTIVITY_MAX_WAIT_ITEMS,
  agentActivityRowKey,
  type AgentActivityRow,
  type AgentSessionCursor,
  type AgentSessionCursorClaim,
} from '../../domain/agent-run-activity'
import {
  createAgentRunIntegrityError,
  createAgentRunStorageUnavailableError,
  createAgentUsageUnavailableError,
} from '../../domain/agent-run-error'
import { isTransientDynamoDbFailure } from './transient-failure'

/** Days a usage bucket is kept before DynamoDB TTL removes it. */
export const AGENT_USAGE_RETENTION_DAYS = 400

/**
 * Days an export receipt is kept. The receiver accepts events up to 7 days old and 5 minutes ahead,
 * so a receipt outlives every export the receiver could still accept and a late resend is not counted twice.
 */
export const AGENT_USAGE_BATCH_RECEIPT_DAYS = 8

/** TTL attribute of usage rows and export receipts in the Agent Runs table. */
export const AGENT_USAGE_TTL_ATTRIBUTE = 'usageExpiresAt'

/** Activity tool rows one transaction carries next to its receipt; DynamoDB allows 100 items. */
const bucketsPerTransaction = 99

/**
 * Usage bucket updates one export transaction carries next to its receipt and the late usage sequence
 * update; DynamoDB allows 100 items.
 *
 * A receipt is keyed `<export ID>#<chunk index>`, so this number decides which buckets a given receipt
 * covers. Changing it changes what every receipt of an export in flight means, and a resend that crosses
 * the change can add a bucket twice or skip one. Carrying this number in the receipt key would not help,
 * since the other version writes a key it does not recognize and a crossing resend then adds every bucket
 * again. So a later change to this number must either keep both versions apart for the receipt's whole
 * lifetime ({@link AGENT_USAGE_BATCH_RECEIPT_DAYS}, with exports stopped across the switch) or change what
 * a receipt records, such as one receipt a bucket (ADR 0149).
 */
const usageBucketsPerTransaction = 98

/**
 * Sort key of the row in a member's usage partition that holds the member's late usage sequence
 * (ADR 0149). `#` sorts before every digit, so the key falls before every bucket start and outside every
 * range the usage queries read, which start at a bucket start.
 */
const lateUsageSequenceRecordKey = '#late-usage-sequence'

/** Entity type of the late usage sequence row. */
const lateUsageSequenceEntityType = 'agent-usage-late-sequence'

/** Days a session cursor is kept; a session idle for longer starts without a previous event. */
export const AGENT_SESSION_CURSOR_DAYS = 8

/** Keys one BatchGetItem call reads; DynamoDB allows 100. */
const cursorsPerBatchGet = 100

/** Batch reads of one cursor chunk before the export fails for the exporter to resend. */
const cursorReadAttempts = 3

/** First wait before reading unprocessed cursor keys again; it doubles on each attempt. */
const cursorReadBackoffMs = 50

/** Minimal DynamoDB command boundary used by the usage store. */
export type AgentRunUsageDocumentClient = {
  /**
   * Sends one query, transaction, read, batch read, or update. The options carry the caller's
   * `abortSignal` to the SDK, which gives up on a request in flight once it fires.
   */
  send(command: QueryCommand | TransactWriteCommand | GetCommand | BatchGetCommand | UpdateCommand | PutCommand, options?: {
    /** Stops the request, in flight included, once it is aborted. */
    abortSignal?: AbortSignal
  }): Promise<{
    /** Item a single read found. */
    Item?: Record<string, unknown>
    /** Query page. */
    Items?: Record<string, unknown>[]
    /** Key of the last evaluated item when more items remain. */
    LastEvaluatedKey?: Record<string, unknown>
    /** Batch read items by table name. */
    Responses?: Record<string, Record<string, unknown>[]>
    /** Batch read keys DynamoDB did not process. */
    UnprocessedKeys?: Record<string, unknown>
  }>
}

/** One export's activity as the store saves it. */
export type AgentActivityWrite = {
  /** Tool row slots in key order; an empty slot adds nothing. */
  toolSlots: readonly (AgentActivityRow | undefined)[]
  /** Wait row slots in key order, at most {@link AGENT_ACTIVITY_MAX_WAIT_ITEMS} with the claims. */
  waitSlots: readonly (AgentActivityRow | undefined)[]
  /** Cursor moves saved with the wait rows, each from the value the waits were measured from. */
  claims: readonly AgentSessionCursorClaim[]
}

/** Days a started run stays on the daily analytics export (ADR 0118). */
export const AGENT_ANALYTICS_WATCH_DAYS = 30

/** A run the daily analytics export reads. */
export type AgentAnalyticsWatch = {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
  /** Run ID. */
  runId: string
}

/** One page of runs to export. */
export type AgentAnalyticsWatchPage = {
  /** Runs in key order. */
  watches: AgentAnalyticsWatch[]
  /** Cursor of the next page; undefined on the last page. */
  nextCursor?: string
}

/**
 * Builds the partition of the runs that started on one UTC day. It is the only partition of the
 * table that does not start with a Workspace ID, because the daily job reads every Workspace's
 * runs; its rows hold IDs only and expire on their own.
 *
 * @param day - UTC day as `YYYY-MM-DD`.
 * @returns Partition key value.
 */
export function agentAnalyticsWatchPartition(day: string): string {
  return `agent-analytics-watch#${day}`
}

/** Activity rows read for one member and time range. */
export type AgentActivityRowPage = {
  /** Rows in key order. */
  rows: AgentActivityRow[]
  /** Whether more rows existed in the range than the limit allowed. */
  hasMore: boolean
}

/** Buckets read for one member and time range. */
export type AgentUsageBucketPage = {
  /** Buckets in start order. */
  buckets: AgentUsageBucket[]
  /** Whether more buckets existed in the range than the limit allowed. */
  hasMore: boolean
}

/** Estimated cost of one stored page of a member's usage range, for one agent instance. */
export type AgentUsageCostPage = {
  /** Estimated cost in millionths of US dollars of the page's buckets of the instance. */
  costMicroUsd: number
  /**
   * Where a later read of the same range can start, set when DynamoDB returned a `LastEvaluatedKey`,
   * which it may do even when no row of the range follows; absent on the last page. Reading on sends
   * one more query.
   */
  resumeFrom?: {
    /**
     * Start of the bucket of the page's last row, of any instance. Rows are read in key order, which
     * begins with the bucket start, so every row of the range in an earlier bucket was on this page or
     * an earlier one, while rows of this bucket may follow on the next page. A later read passed this
     * bucket start as `from` reads those rows again and nothing before them. Rows of the member's
     * other instances end pages too, so a page without a row of the instance still moves it on.
     */
    bucketStart: string
    /** Part of the page's `costMicroUsd` in the buckets before `bucketStart`. */
    costBeforeMicroUsd: number
    /**
     * Sort key of the page's last row, of any instance. Every row of the range up to and including it
     * was on this page or an earlier one, so a later read passed this key as `afterRecordKey` reads
     * none of them again and the caller keeps the page's whole `costMicroUsd`.
     */
    recordKey: string
  }
}

/** Persistence of agent telemetry usage, attributed to runs when it is read. */
export interface AgentRunUsageStore {
  /**
   * Adds one export's buckets to the member's totals. A retried export with the same batch ID adds
   * nothing. Each transaction that stores a bucket that ended at least
   * `WORK_ITEM_AGENT_COST_CHECKPOINT_MARGIN_MINUTES` before `now` plus the request slack
   * `WORK_ITEM_AGENT_COST_LATE_USAGE_SLACK_MS` (see `isLateForWorkItemAgentCostCheckpoints`), a bucket
   * that a Work Item AI cost checkpoint taken while the export was in flight may already have passed,
   * also raises the member's late usage sequence (ADR 0149).
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that sent the export.
   * @param batchId - Stable ID of the export.
   * @param buckets - Usage grouped by bucket, instance, and model.
   * @param now - Receive time.
   * @returns Whether the export was added or was already added.
   */
  recordBatch(directoryId: string, memberKey: string, batchId: string, buckets: readonly (AgentUsageBucket | undefined)[], now: Date): Promise<'recorded' | 'duplicate'>
  /**
   * Reads a member's late usage sequence strongly (ADR 0149): it rises with every export transaction
   * that stored usage into a bucket a Work Item AI cost checkpoint may already have passed, so a check
   * that reads it before its pages knows whether checkpoints saved under another value are still whole.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member whose sequence is read.
   * @param signal - Deadline of the caller; the read is given up, in flight included, once it fires.
   * @returns The sequence; 0 while no late usage was stored.
   * @throws The signal's reason once it stopped the read, so a caller that set a deadline can tell a
   * stopped read from a failure.
   * @throws AgentRunError `temporarily_unavailable` when the read failed for a reason that may pass on retry.
   */
  readLateUsageSequence(directoryId: string, memberKey: string, signal?: AbortSignal): Promise<number>
  /**
   * Reads a member's buckets of one agent instance that start in a range. The member's other
   * instances share the partition, so at most {@link AGENT_USAGE_MAX_SCANNED_BUCKETS_FACTOR} times
   * `limit` rows are read; `hasMore` is set when that bound or `limit` stopped the read.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member whose usage is read.
   * @param instanceIdHash - Agent instance whose buckets are returned.
   * @param from - First bucket start, inclusive.
   * @param until - Bucket start where the range ends, exclusive; open when undefined.
   * @param limit - Largest number of buckets to return.
   * @returns Buckets in start order.
   */
  listMemberBuckets(directoryId: string, memberKey: string, instanceIdHash: string, from: string, until: string | undefined, limit: number): Promise<AgentUsageBucketPage>
  /**
   * Reads the estimated cost of a member's buckets of one agent instance that start in a range,
   * one stored page at a time, oldest first. The member's other instances share the partition, so
   * their rows fill pages too. Unlike {@link listMemberBuckets} the store sets no bound: each page
   * is queried only when the caller asks for it, so the caller decides how far to read, and where an
   * earlier read stopped, as the Work Item AI cost limit does (ADR 0149). Each page is read strongly,
   * so it holds every row stored before the read. An empty range yields no page.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member whose usage is read.
   * @param instanceIdHash - Agent instance whose buckets count.
   * @param from - First bucket start, inclusive. To read on where an earlier read of the range stopped,
   * the `resumeFrom.bucketStart` of one of its pages.
   * @param until - Bucket start where the range ends, exclusive; open when undefined.
   * @param afterRecordKey - Sort key the read starts after, within the range, so the rows up to and
   * including it are not read again: the `resumeFrom.recordKey` of one of the range's pages. Without it
   * the read starts at the first row of `from`.
   * @param signal - Deadline of the caller; no further page is asked for and the query in flight is
   * given up once it fires.
   * @returns The pages in key order.
   * @throws The signal's reason once it stopped a page, so a caller that set a deadline can tell a
   * stopped read from a failure and keep the pages it already counted.
   * @throws AgentRunError `temporarily_unavailable` when a read failed for a reason that may pass on retry.
   */
  readMemberCostPages(directoryId: string, memberKey: string, instanceIdHash: string, from: string, until: string | undefined, afterRecordKey?: string, signal?: AbortSignal): AsyncIterable<AgentUsageCostPage>
  /**
   * Adds one export's activity rows to the member's totals (ADR 0117). A retried export with the same
   * batch ID adds nothing. Tool rows go first, in chunks with their own receipts. The wait rows and the
   * session cursor moves then go in one last transaction that holds only while every cursor still has
   * the value the waits were measured from, so a crash before it leaves the cursors as they were and
   * an overlapping export of the same session cannot count the same wait twice.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that sent the export.
   * @param batchId - Stable ID of the export's activity.
   * @param activity - Tool and wait row slots, and the cursor moves of the wait rows.
   * @param now - Receive time.
   * @returns Whether the activity was added or was already added, or `cursor-moved` when another
   * export moved a cursor first and the waits must be measured again.
   */
  recordActivityBatch(directoryId: string, memberKey: string, batchId: string, activity: AgentActivityWrite, now: Date): Promise<'recorded' | 'duplicate' | 'cursor-moved'>
  /**
   * Reads a member's activity rows of one agent instance whose bucket starts in a range, with the
   * same bounds as {@link listMemberBuckets}.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member whose activity is read.
   * @param instanceIdHash - Agent instance whose rows are returned.
   * @param from - First bucket start, inclusive.
   * @param until - Bucket start where the range ends, exclusive; open when undefined.
   * @param limit - Largest number of rows to return.
   * @returns Rows in key order.
   */
  listMemberActivity(directoryId: string, memberKey: string, instanceIdHash: string, from: string, until: string | undefined, limit: number): Promise<AgentActivityRowPage>
  /**
   * Reads the last event time of runtime sessions.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that owns the sessions.
   * @param sessionKeys - Session keys to read.
   * @returns Last event time per session key that has a cursor.
   */
  readSessionCursors(directoryId: string, memberKey: string, sessionKeys: readonly string[]): Promise<Map<string, number>>
  /**
   * Moves session cursors forward without saving waits, for an export too large to measure its waits.
   * A cursor that is already newer stays.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that owns the sessions.
   * @param cursors - New last event times.
   * @param now - Receive time.
   */
  advanceSessionCursors(directoryId: string, memberKey: string, cursors: readonly AgentSessionCursor[], now: Date): Promise<void>
  /**
   * Notes a started run for the daily analytics export (ADR 0118). The note holds IDs only and
   * expires after {@link AGENT_ANALYTICS_WATCH_DAYS} days.
   *
   * @param watch - Run to export.
   * @param startedAt - Start time; the note goes to the partition of that UTC day.
   */
  watchRunForAnalytics(watch: AgentAnalyticsWatch, startedAt: Date): Promise<void>
  /**
   * Reads one page of the runs that started on a UTC day.
   *
   * @param day - UTC day as `YYYY-MM-DD`.
   * @param cursor - Cursor of the previous page.
   * @param limit - Largest number of runs to return.
   * @returns Runs and the cursor of the next page.
   */
  listAnalyticsWatches(day: string, cursor: string | undefined, limit: number): Promise<AgentAnalyticsWatchPage>
}

/** Rows of other instances one usage read may pass over, as a multiple of its bucket limit. */
export const AGENT_USAGE_MAX_SCANNED_BUCKETS_FACTOR = 5

/**
 * Builds the partition of a member's usage buckets.
 *
 * @param directoryId - Workspace ID.
 * @param memberKey - Member key.
 * @returns Partition key value.
 */
export function agentUsagePartition(directoryId: string, memberKey: string): string {
  return `${directoryId}#agent-usage#member#${memberKey}`
}

/**
 * Reads the sort key, and the bucket start that begins it, of the last row of a usage cost page from
 * the page's `LastEvaluatedKey`.
 *
 * @param lastEvaluatedKey - Key DynamoDB returned with the page.
 * @param partition - Partition the query read.
 * @returns The row's sort key (`bucketStart#instanceIdHash#model`) and its bucket start.
 * @throws AgentRunError `temporarily_unavailable` when the key names another partition or no usage row,
 * or when its bucket start is not on a bucket boundary: a cost check would save that start as its
 * progress, and the reader of the progress row rejects it, which would leave every later check failing.
 */
function readLastRecordKey(lastEvaluatedKey: Record<string, unknown>, partition: string): { recordKey: string; bucketStart: string } {
  const { directoryTeamId, recordKey } = lastEvaluatedKey
  const separator = typeof recordKey === 'string' ? recordKey.indexOf('#') : -1
  if (directoryTeamId !== partition || typeof recordKey !== 'string' || separator < 1) throw createAgentRunIntegrityError()
  const bucketStart = recordKey.slice(0, separator)
  if (!isUsageBucketStart(bucketStart)) throw createAgentRunIntegrityError()
  return { recordKey, bucketStart }
}

/**
 * Builds the partition of a member's export receipts.
 *
 * @param directoryId - Workspace ID.
 * @param memberKey - Member key.
 * @returns Partition key value.
 */
function agentUsageBatchPartition(directoryId: string, memberKey: string): string {
  return `${directoryId}#agent-usage-batch#member#${memberKey}`
}

/**
 * Builds the partition of a member's activity rows (ADR 0117).
 *
 * @param directoryId - Workspace ID.
 * @param memberKey - Member key.
 * @returns Partition key value.
 */
export function agentActivityPartition(directoryId: string, memberKey: string): string {
  return `${directoryId}#agent-activity#member#${memberKey}`
}

/**
 * Builds the partition of a member's session cursors (ADR 0117).
 *
 * @param directoryId - Workspace ID.
 * @param memberKey - Member key.
 * @returns Partition key value.
 */
export function agentSessionCursorPartition(directoryId: string, memberKey: string): string {
  return `${directoryId}#agent-session#member#${memberKey}`
}

/**
 * Partition markers of the usage rows, export receipts, activity rows, and session cursors, between
 * the Workspace ID and the member key.
 */
const agentUsagePartitionMarkers = ['#agent-usage#member#', '#agent-usage-batch#member#', '#agent-activity#member#', '#agent-session#member#'] as const

/**
 * Checks whether a partition key holds usage rows or export receipts, so a scan of the Agent Runs
 * table can tell them from Team partitions.
 *
 * @param partition - Partition key.
 * @returns True for a usage or receipt partition with a Workspace ID and a member key.
 */
export function isAgentUsagePartition(partition: string): boolean {
  return agentUsagePartitionMarkers.some((marker) => {
    const at = partition.indexOf(marker)
    return at > 0 && partition.length > at + marker.length
  })
}

/**
 * Builds a bucket row key. Bucket starts have a fixed width, so keys sort by time.
 *
 * @param bucket - Bucket identity.
 * @returns Sort key value.
 */
export function agentUsageRecordKey(bucket: Pick<AgentUsageBucket, 'bucketStart' | 'instanceIdHash' | 'model'>): string {
  return `${bucket.bucketStart}#${bucket.instanceIdHash}#${bucket.model}`
}

/**
 * Compares two usage sort keys the way DynamoDB orders them: by their UTF-8 bytes. JavaScript compares
 * strings by UTF-16 code units instead, which puts a model name with a character outside the basic
 * multilingual plane, stored as a surrogate pair, before one with a character in the private use area,
 * while their UTF-8 bytes order them the other way. Readers that stand in for a query, such as the
 * in-memory store, must order and resume rows as DynamoDB does.
 *
 * @param left - First sort key.
 * @param right - Second sort key.
 * @returns A negative number when `left` sorts first, a positive one when `right` does, and zero when
 * the keys are equal.
 */
export function compareAgentUsageRecordKeys(left: string, right: string): number {
  if (left === right) return 0
  const leftBytes = usageKeyEncoder.encode(left)
  const rightBytes = usageKeyEncoder.encode(right)
  const shared = Math.min(leftBytes.length, rightBytes.length)
  for (let index = 0; index < shared; index += 1) {
    const difference = leftBytes[index] - rightBytes[index]
    if (difference !== 0) return difference
  }
  // One key is a prefix of the other, and the shorter prefix sorts first.
  return leftBytes.length - rightBytes.length
}

/** Encoder of {@link compareAgentUsageRecordKeys}, kept so a comparison allocates no encoder. */
const usageKeyEncoder = new TextEncoder()

/**
 * Converts a time to the TTL epoch seconds a number of days later.
 *
 * @param now - Start time.
 * @param days - Days to keep.
 * @returns Epoch seconds.
 */
function expiresAfterDays(now: Date, days: number): number {
  return Math.floor(now.getTime() / 1_000) + days * 86_400
}

/**
 * Reads the record keys DynamoDB left unprocessed in a cursor batch read.
 *
 * @param unprocessed - `UnprocessedKeys` of the response.
 * @param tableName - Agent Runs table name.
 * @returns Record keys to read again; empty when everything was read.
 * @throws When the keys are not in the shape the read sent.
 */
function readUnprocessedRecordKeys(unprocessed: Record<string, unknown> | undefined, tableName: string): string[] {
  const table = unprocessed?.[tableName]
  if (table === undefined) return []
  if (!isRecord(table) || !Array.isArray(table.Keys)) throw createAgentRunIntegrityError()
  return table.Keys.map((key: unknown) => {
    if (!isRecord(key) || typeof key.recordKey !== 'string') throw createAgentRunIntegrityError()
    return key.recordKey
  })
}

/**
 * Narrows a value to a plain object.
 *
 * @param value - Untrusted value.
 * @returns True for a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Checks whether a transaction failed only because its receipt already existed.
 *
 * @param error - Thrown value.
 * @returns True when the first item failed its condition.
 */
function isReceiptConflict(error: unknown): boolean {
  if (!isRecord(error) || error.name !== 'TransactionCanceledException') return false
  const reasons = error.CancellationReasons
  return Array.isArray(reasons) && isRecord(reasons[0]) && reasons[0].Code === 'ConditionalCheckFailed'
}

/**
 * Tells whether a transaction was cancelled because an item failed its condition.
 *
 * @param error - Thrown value.
 * @returns True when any item failed its condition.
 */
function isConditionCancellation(error: unknown): boolean {
  if (!isRecord(error) || error.name !== 'TransactionCanceledException') return false
  const reasons = error.CancellationReasons
  return Array.isArray(reasons) && reasons.some((reason) => isRecord(reason) && reason.Code === 'ConditionalCheckFailed')
}

/**
 * Reads a stored non-negative integer counter.
 *
 * @param item - Stored row.
 * @param field - Counter name.
 * @returns The counter.
 * @throws AgentRunError when the counter is malformed.
 */
function storedCounter(item: Record<string, unknown>, field: string): number {
  const value = item[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw createAgentRunIntegrityError()
  return value
}

/**
 * Reads a stored bucket row.
 *
 * @param item - Stored row.
 * @returns The bucket.
 * @throws AgentRunError when the row is malformed.
 */
export function parseAgentUsageBucket(item: Record<string, unknown>): AgentUsageBucket {
  const { bucketStart, instanceIdHash, model } = item
  if (typeof bucketStart !== 'string' || typeof instanceIdHash !== 'string' || typeof model !== 'string') {
    throw createAgentRunIntegrityError()
  }
  if (item.recordKey !== agentUsageRecordKey({ bucketStart, instanceIdHash, model })) throw createAgentRunIntegrityError()
  return {
    bucketStart,
    instanceIdHash,
    model,
    inputTokens: storedCounter(item, 'inputTokens'),
    outputTokens: storedCounter(item, 'outputTokens'),
    cacheReadTokens: storedCounter(item, 'cacheReadTokens'),
    cacheCreationTokens: storedCounter(item, 'cacheCreationTokens'),
    costMicroUsd: storedCounter(item, 'costMicroUsd'),
    requestCount: storedCounter(item, 'requestCount'),
    // Rows saved before ADR 0117 have no request duration.
    durationMs: item.durationMs === undefined ? 0 : storedCounter(item, 'durationMs'),
  }
}

/**
 * Reads a stored activity row.
 *
 * @param item - Stored row.
 * @returns The row.
 * @throws AgentRunError when the row is malformed.
 */
export function parseAgentActivityRow(item: Record<string, unknown>): AgentActivityRow {
  const { bucketStart, instanceIdHash, activityKind, name } = item
  if (
    typeof bucketStart !== 'string' || typeof instanceIdHash !== 'string' || typeof name !== 'string' ||
    (activityKind !== 'tool' && activityKind !== 'wait')
  ) {
    throw createAgentRunIntegrityError()
  }
  if (item.recordKey !== agentActivityRowKey({ bucketStart, instanceIdHash, kind: activityKind, name })) throw createAgentRunIntegrityError()
  return {
    bucketStart,
    instanceIdHash,
    kind: activityKind,
    name,
    count: storedCounter(item, 'count'),
    durationMs: storedCounter(item, 'durationMs'),
    failureCount: storedCounter(item, 'failureCount'),
  }
}

/** DynamoDB implementation that keeps usage rows in the Agent Runs table. */
export class DynamoDbAgentRunUsageStore implements AgentRunUsageStore {
  /** Document client for the Agent Runs table. */
  readonly #client: AgentRunUsageDocumentClient
  /** Agent Runs table name. */
  readonly #tableName: string

  /**
   * Creates the store.
   * @param client - DynamoDB document client.
   * @param tableName - Agent Runs table name.
   */
  constructor(client: AgentRunUsageDocumentClient, tableName: string) {
    this.#client = client
    this.#tableName = tableName
  }

  /** @inheritdoc */
  async recordBatch(directoryId: string, memberKey: string, batchId: string, buckets: readonly (AgentUsageBucket | undefined)[], now: Date): Promise<'recorded' | 'duplicate'> {
    let recorded = false
    // Each chunk has its own receipt, so a retry after a partial failure adds only the missing chunks.
    // Empty slots keep the chunk boundaries of the export; a chunk with nothing to add is skipped.
    for (let start = 0, chunk = 0; start < buckets.length; start += usageBucketsPerTransaction, chunk += 1) {
      const chunkBuckets = buckets.slice(start, start + usageBucketsPerTransaction)
        .filter((bucket): bucket is AgentUsageBucket => bucket !== undefined)
      if (chunkBuckets.length === 0) continue
      const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [
        {
          Put: {
            TableName: this.#tableName,
            Item: {
              directoryTeamId: agentUsageBatchPartition(directoryId, memberKey),
              recordKey: `${batchId}#${chunk}`,
              entityType: 'agent-usage-batch',
              workspaceId: directoryId,
              receivedAt: now.toISOString(),
              [AGENT_USAGE_TTL_ATTRIBUTE]: expiresAfterDays(now, AGENT_USAGE_BATCH_RECEIPT_DAYS),
            },
            ConditionExpression: 'attribute_not_exists(recordKey)',
          },
        },
        ...chunkBuckets.map((bucket) => ({
          Update: {
            TableName: this.#tableName,
            Key: { directoryTeamId: agentUsagePartition(directoryId, memberKey), recordKey: agentUsageRecordKey(bucket) },
            UpdateExpression: [
              'SET #entityType = :entityType, #workspaceId = :workspaceId, #memberKey = :memberKey,',
              '#bucketStart = :bucketStart, #instanceIdHash = :instanceIdHash, #model = :model, #ttl = :ttl',
              'ADD #inputTokens :inputTokens, #outputTokens :outputTokens, #cacheReadTokens :cacheReadTokens,',
              '#cacheCreationTokens :cacheCreationTokens, #costMicroUsd :costMicroUsd, #requestCount :requestCount,',
              '#durationMs :durationMs',
            ].join(' '),
            ExpressionAttributeNames: {
              '#entityType': 'entityType',
              '#workspaceId': 'workspaceId',
              '#memberKey': 'memberKey',
              '#bucketStart': 'bucketStart',
              '#instanceIdHash': 'instanceIdHash',
              '#model': 'model',
              '#ttl': AGENT_USAGE_TTL_ATTRIBUTE,
              '#inputTokens': 'inputTokens',
              '#outputTokens': 'outputTokens',
              '#cacheReadTokens': 'cacheReadTokens',
              '#cacheCreationTokens': 'cacheCreationTokens',
              '#costMicroUsd': 'costMicroUsd',
              '#requestCount': 'requestCount',
              '#durationMs': 'durationMs',
            },
            ExpressionAttributeValues: {
              ':entityType': 'agent-usage',
              ':workspaceId': directoryId,
              ':memberKey': memberKey,
              ':bucketStart': bucket.bucketStart,
              ':instanceIdHash': bucket.instanceIdHash,
              ':model': bucket.model,
              ':ttl': expiresAfterDays(now, AGENT_USAGE_RETENTION_DAYS),
              ':inputTokens': bucket.inputTokens,
              ':outputTokens': bucket.outputTokens,
              ':cacheReadTokens': bucket.cacheReadTokens,
              ':cacheCreationTokens': bucket.cacheCreationTokens,
              ':costMicroUsd': bucket.costMicroUsd,
              ':requestCount': bucket.requestCount,
              ':durationMs': bucket.durationMs,
            },
          },
        })),
      ]
      // A replayed chunk fails on its receipt, so the whole transaction, this update included, adds nothing.
      if (chunkBuckets.some((bucket) => isLateForWorkItemAgentCostCheckpoints(bucket.bucketStart, now))) items.push(this.#lateUsageSequenceUpdate(directoryId, memberKey))
      try {
        await this.#client.send(new TransactWriteCommand({ TransactItems: items }))
        recorded = true
      } catch (error) {
        if (isTransientDynamoDbFailure(error)) throw createAgentUsageUnavailableError()
        if (!isReceiptConflict(error)) throw error
      }
    }
    return recorded ? 'recorded' : 'duplicate'
  }

  /**
   * Builds the update that raises a member's late usage sequence by one. The row has no TTL: if it
   * expired, the sequence would start over and could come back to a value a saved checkpoint holds.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that sent the export.
   * @returns The transaction item.
   */
  #lateUsageSequenceUpdate(directoryId: string, memberKey: string) {
    return {
      Update: {
        TableName: this.#tableName,
        Key: { directoryTeamId: agentUsagePartition(directoryId, memberKey), recordKey: lateUsageSequenceRecordKey },
        UpdateExpression: 'SET #entityType = :entityType, #workspaceId = :workspaceId, #memberKey = :memberKey ADD #lateUsageSequence :one',
        ExpressionAttributeNames: {
          '#entityType': 'entityType',
          '#workspaceId': 'workspaceId',
          '#memberKey': 'memberKey',
          '#lateUsageSequence': 'lateUsageSequence',
        },
        ExpressionAttributeValues: {
          ':entityType': lateUsageSequenceEntityType,
          ':workspaceId': directoryId,
          ':memberKey': memberKey,
          ':one': 1,
        },
      },
    }
  }

  /** @inheritdoc */
  async readLateUsageSequence(directoryId: string, memberKey: string, signal?: AbortSignal): Promise<number> {
    let response: Awaited<ReturnType<AgentRunUsageDocumentClient['send']>>
    try {
      response = await this.#client.send(new GetCommand({
        TableName: this.#tableName,
        Key: { directoryTeamId: agentUsagePartition(directoryId, memberKey), recordKey: lateUsageSequenceRecordKey },
        // The sequence must count every late write that committed before the check reads its pages.
        ConsistentRead: true,
      }), signal === undefined ? undefined : { abortSignal: signal })
    } catch (error) {
      // The signal's reason goes first: the SDK's own abort error carries no deadline, and a timeout
      // reason would otherwise be read as a transient failure and hide that the caller stopped the read.
      signal?.throwIfAborted()
      if (isTransientDynamoDbFailure(error)) throw createAgentRunStorageUnavailableError()
      throw error
    }
    const item = response.Item
    if (item === undefined) return 0
    if (item.entityType !== lateUsageSequenceEntityType || item.workspaceId !== directoryId || item.memberKey !== memberKey) {
      throw createAgentRunIntegrityError()
    }
    return storedCounter(item, 'lateUsageSequence')
  }

  /** @inheritdoc */
  async listMemberBuckets(directoryId: string, memberKey: string, instanceIdHash: string, from: string, until: string | undefined, limit: number): Promise<AgentUsageBucketPage> {
    const buckets: AgentUsageBucket[] = []
    const maxScanned = limit * AGENT_USAGE_MAX_SCANNED_BUCKETS_FACTOR
    let scanned = 0
    let exclusiveStartKey: Record<string, unknown> | undefined
    // `<until>` sorts before every key of its own bucket, so BETWEEN stops before that bucket. An
    // open range ends after every possible bucket start.
    const upper = until ?? '~'
    if (upper <= from) return { buckets, hasMore: false }
    do {
      const page = await this.#client.send(new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: '#partition = :partition AND #recordKey BETWEEN :from AND :until',
        ExpressionAttributeNames: { '#partition': 'directoryTeamId', '#recordKey': 'recordKey' },
        ExpressionAttributeValues: { ':partition': agentUsagePartition(directoryId, memberKey), ':from': from, ':until': upper },
        Limit: Math.min(1_000, maxScanned + 1 - scanned),
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const item of page.Items ?? []) {
        if (scanned === maxScanned) return { buckets, hasMore: true }
        scanned += 1
        const bucket = parseAgentUsageBucket(item)
        if (until !== undefined && bucket.bucketStart >= until) continue
        if (bucket.instanceIdHash !== instanceIdHash) continue
        if (buckets.length === limit) return { buckets, hasMore: true }
        buckets.push(bucket)
      }
      exclusiveStartKey = page.LastEvaluatedKey
    } while (exclusiveStartKey)
    return { buckets, hasMore: false }
  }

  /** @inheritdoc */
  async *readMemberCostPages(directoryId: string, memberKey: string, instanceIdHash: string, from: string, until: string | undefined, afterRecordKey?: string, signal?: AbortSignal): AsyncGenerator<AgentUsageCostPage> {
    // The same key range as listMemberBuckets. The next query is sent only when the caller asks for
    // the next page.
    const upper = until ?? '~'
    if (upper <= from) return
    const partition = agentUsagePartition(directoryId, memberKey)
    // A read that continues inside a bucket starts after the key it stopped at; the range still begins
    // at that bucket, so the start key lies inside it.
    let exclusiveStartKey: Record<string, unknown> | undefined =
      afterRecordKey === undefined ? undefined : { directoryTeamId: partition, recordKey: afterRecordKey }
    do {
      let page: Awaited<ReturnType<AgentRunUsageDocumentClient['send']>>
      try {
        page = await this.#client.send(new QueryCommand({
          TableName: this.#tableName,
          KeyConditionExpression: '#partition = :partition AND #recordKey BETWEEN :from AND :until',
          ExpressionAttributeNames: { '#partition': 'directoryTeamId', '#recordKey': 'recordKey' },
          ExpressionAttributeValues: { ':partition': partition, ':from': from, ':until': upper },
          // A check keeps the buckets before a page's last one as read and never reads them again, so
          // the page must hold every row stored before the read, including amounts just added to a bucket.
          ConsistentRead: true,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }), signal === undefined ? undefined : { abortSignal: signal })
      } catch (error) {
        // The caller's deadline comes before the transient mapping, so a stopped page is never mistaken
        // for a failure the caller could retry within the same request.
        signal?.throwIfAborted()
        if (isTransientDynamoDbFailure(error)) throw createAgentRunStorageUnavailableError()
        throw error
      }
      exclusiveStartKey = page.LastEvaluatedKey
      const last = exclusiveStartKey === undefined ? undefined : readLastRecordKey(exclusiveStartKey, partition)
      let costMicroUsd = 0
      let costBeforeMicroUsd = 0
      for (const item of page.Items ?? []) {
        const bucket = parseAgentUsageBucket(item)
        if (until !== undefined && bucket.bucketStart >= until) continue
        if (bucket.instanceIdHash !== instanceIdHash) continue
        // A row that is counted may also be the one a checkpoint resumes from or stops before, and the
        // saved progress holds bucket starts on a bucket boundary alone, so a row on any other start
        // fails the read instead of being counted or passed over.
        if (!isUsageBucketStart(bucket.bucketStart)) throw createAgentRunIntegrityError()
        costMicroUsd += bucket.costMicroUsd
        if (last !== undefined && bucket.bucketStart < last.bucketStart) costBeforeMicroUsd += bucket.costMicroUsd
      }
      if (last === undefined) {
        yield { costMicroUsd }
        return
      }
      yield { costMicroUsd, resumeFrom: { bucketStart: last.bucketStart, costBeforeMicroUsd, recordKey: last.recordKey } }
    } while (exclusiveStartKey)
  }

  /** @inheritdoc */
  async recordActivityBatch(directoryId: string, memberKey: string, batchId: string, activity: AgentActivityWrite, now: Date): Promise<'recorded' | 'duplicate' | 'cursor-moved'> {
    let recorded = false
    for (let start = 0, chunk = 0; start < activity.toolSlots.length; start += bucketsPerTransaction, chunk += 1) {
      const chunkRows = activity.toolSlots.slice(start, start + bucketsPerTransaction)
        .filter((row): row is AgentActivityRow => row !== undefined)
      if (chunkRows.length === 0) continue
      const items = [this.#activityReceipt(directoryId, memberKey, `activity#${batchId}#${chunk}`, now), ...chunkRows.map((row) => this.#activityUpdate(directoryId, memberKey, row, now))]
      try {
        await this.#client.send(new TransactWriteCommand({ TransactItems: items }))
        recorded = true
      } catch (error) {
        if (isTransientDynamoDbFailure(error)) throw createAgentUsageUnavailableError()
        if (!isReceiptConflict(error)) throw error
      }
    }
    const waitRows = activity.waitSlots.filter((row): row is AgentActivityRow => row !== undefined)
    if (waitRows.length + activity.claims.length > AGENT_ACTIVITY_MAX_WAIT_ITEMS) throw createAgentRunIntegrityError()
    if (waitRows.length === 0 && activity.claims.length === 0) return recorded ? 'recorded' : 'duplicate'
    const items = [
      this.#activityReceipt(directoryId, memberKey, `activity#${batchId}#wait`, now),
      ...waitRows.map((row) => this.#activityUpdate(directoryId, memberKey, row, now)),
      ...activity.claims.map((claim) => this.#cursorClaim(directoryId, memberKey, claim, now)),
    ]
    try {
      await this.#client.send(new TransactWriteCommand({ TransactItems: items }))
      return 'recorded'
    } catch (error) {
      if (isTransientDynamoDbFailure(error)) throw createAgentUsageUnavailableError()
      // The receipt is checked first: a resent export that already saved its waits is a duplicate,
      // whatever the cursors say now.
      if (isReceiptConflict(error)) return recorded ? 'recorded' : 'duplicate'
      if (isConditionCancellation(error)) return 'cursor-moved'
      throw error
    }
  }

  /**
   * Builds the conditional receipt of one activity transaction.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that sent the export.
   * @param recordKey - Receipt key.
   * @param now - Receive time.
   * @returns Transaction item.
   */
  #activityReceipt(directoryId: string, memberKey: string, recordKey: string, now: Date) {
    return {
      Put: {
        TableName: this.#tableName,
        Item: {
          directoryTeamId: agentUsageBatchPartition(directoryId, memberKey),
          // The activity receipts share the usage receipt partition under their own prefix.
          recordKey,
          entityType: 'agent-usage-batch',
          workspaceId: directoryId,
          receivedAt: now.toISOString(),
          [AGENT_USAGE_TTL_ATTRIBUTE]: expiresAfterDays(now, AGENT_USAGE_BATCH_RECEIPT_DAYS),
        },
        ConditionExpression: 'attribute_not_exists(recordKey)',
      },
    }
  }

  /**
   * Builds the update that adds one activity row.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that sent the export.
   * @param row - Row to add.
   * @param now - Receive time.
   * @returns Transaction item.
   */
  #activityUpdate(directoryId: string, memberKey: string, row: AgentActivityRow, now: Date) {
    return {
      Update: {
        TableName: this.#tableName,
        Key: { directoryTeamId: agentActivityPartition(directoryId, memberKey), recordKey: agentActivityRowKey(row) },
        UpdateExpression: [
          'SET #entityType = :entityType, #workspaceId = :workspaceId, #memberKey = :memberKey,',
          '#bucketStart = :bucketStart, #instanceIdHash = :instanceIdHash, #activityKind = :activityKind, #name = :name, #ttl = :ttl',
          'ADD #count :count, #durationMs :durationMs, #failureCount :failureCount',
        ].join(' '),
        ExpressionAttributeNames: {
          '#entityType': 'entityType',
          '#workspaceId': 'workspaceId',
          '#memberKey': 'memberKey',
          '#bucketStart': 'bucketStart',
          '#instanceIdHash': 'instanceIdHash',
          '#activityKind': 'activityKind',
          '#name': 'name',
          '#ttl': AGENT_USAGE_TTL_ATTRIBUTE,
          '#count': 'count',
          '#durationMs': 'durationMs',
          '#failureCount': 'failureCount',
        },
        ExpressionAttributeValues: {
          ':entityType': 'agent-activity',
          ':workspaceId': directoryId,
          ':memberKey': memberKey,
          ':bucketStart': row.bucketStart,
          ':instanceIdHash': row.instanceIdHash,
          ':activityKind': row.kind,
          ':name': row.name,
          ':ttl': expiresAfterDays(now, AGENT_USAGE_RETENTION_DAYS),
          ':count': row.count,
          ':durationMs': row.durationMs,
          ':failureCount': row.failureCount,
        },
      },
    }
  }

  /**
   * Builds the cursor move that holds only while the cursor has the value the waits were measured from.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member that owns the session.
   * @param claim - Cursor move.
   * @param now - Receive time.
   * @returns Transaction item.
   */
  #cursorClaim(directoryId: string, memberKey: string, claim: AgentSessionCursorClaim, now: Date) {
    const previous = claim.previousLastEventAtMs
    return {
      Update: {
        TableName: this.#tableName,
        Key: { directoryTeamId: agentSessionCursorPartition(directoryId, memberKey), recordKey: claim.sessionKey },
        UpdateExpression: 'SET #entityType = :entityType, #workspaceId = :workspaceId, #lastEventAtMs = :lastEventAtMs, #ttl = :ttl',
        ConditionExpression: previous === undefined ? 'attribute_not_exists(#lastEventAtMs)' : '#lastEventAtMs = :previous',
        ExpressionAttributeNames: {
          '#entityType': 'entityType',
          '#workspaceId': 'workspaceId',
          '#lastEventAtMs': 'lastEventAtMs',
          '#ttl': AGENT_USAGE_TTL_ATTRIBUTE,
        },
        ExpressionAttributeValues: {
          ':entityType': 'agent-session',
          ':workspaceId': directoryId,
          ':lastEventAtMs': claim.lastEventAtMs,
          ':ttl': expiresAfterDays(now, AGENT_SESSION_CURSOR_DAYS),
          ...(previous === undefined ? {} : { ':previous': previous }),
        },
      },
    }
  }

  /** @inheritdoc */
  async listMemberActivity(directoryId: string, memberKey: string, instanceIdHash: string, from: string, until: string | undefined, limit: number): Promise<AgentActivityRowPage> {
    const rows: AgentActivityRow[] = []
    const maxScanned = limit * AGENT_USAGE_MAX_SCANNED_BUCKETS_FACTOR
    let scanned = 0
    let exclusiveStartKey: Record<string, unknown> | undefined
    const upper = until ?? '~'
    if (upper <= from) return { rows, hasMore: false }
    do {
      const page = await this.#client.send(new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: '#partition = :partition AND #recordKey BETWEEN :from AND :until',
        ExpressionAttributeNames: { '#partition': 'directoryTeamId', '#recordKey': 'recordKey' },
        ExpressionAttributeValues: { ':partition': agentActivityPartition(directoryId, memberKey), ':from': from, ':until': upper },
        Limit: Math.min(1_000, maxScanned + 1 - scanned),
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const item of page.Items ?? []) {
        if (scanned === maxScanned) return { rows, hasMore: true }
        scanned += 1
        const row = parseAgentActivityRow(item)
        if (until !== undefined && row.bucketStart >= until) continue
        if (row.instanceIdHash !== instanceIdHash) continue
        if (rows.length === limit) return { rows, hasMore: true }
        rows.push(row)
      }
      exclusiveStartKey = page.LastEvaluatedKey
    } while (exclusiveStartKey)
    return { rows, hasMore: false }
  }

  /** @inheritdoc */
  async readSessionCursors(directoryId: string, memberKey: string, sessionKeys: readonly string[]): Promise<Map<string, number>> {
    const cursors = new Map<string, number>()
    const partition = agentSessionCursorPartition(directoryId, memberKey)
    const unique = [...new Set(sessionKeys)]
    for (let start = 0; start < unique.length; start += cursorsPerBatchGet) {
      let pending = unique.slice(start, start + cursorsPerBatchGet)
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        // A session left unread would lose its cross-export wait, so a partial read fails the export for a retry.
        if (attempt >= cursorReadAttempts) throw createAgentUsageUnavailableError()
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, cursorReadBackoffMs * 2 ** (attempt - 1)))
        const keys = pending.map((recordKey) => ({ directoryTeamId: partition, recordKey }))
        try {
          const result = await this.#client.send(new BatchGetCommand({ RequestItems: { [this.#tableName]: { Keys: keys } } }))
          for (const item of result.Responses?.[this.#tableName] ?? []) {
            const { recordKey, lastEventAtMs } = item
            if (typeof recordKey !== 'string' || typeof lastEventAtMs !== 'number' || !Number.isSafeInteger(lastEventAtMs)) {
              throw createAgentRunIntegrityError()
            }
            cursors.set(recordKey, lastEventAtMs)
          }
          pending = readUnprocessedRecordKeys(result.UnprocessedKeys, this.#tableName)
        } catch (error) {
          if (isTransientDynamoDbFailure(error)) throw createAgentUsageUnavailableError()
          throw error
        }
      }
    }
    return cursors
  }

  /** @inheritdoc */
  async advanceSessionCursors(directoryId: string, memberKey: string, cursors: readonly AgentSessionCursor[], now: Date): Promise<void> {
    for (const cursor of cursors) {
      try {
        await this.#client.send(new UpdateCommand({
          TableName: this.#tableName,
          Key: { directoryTeamId: agentSessionCursorPartition(directoryId, memberKey), recordKey: cursor.sessionKey },
          UpdateExpression: 'SET #entityType = :entityType, #workspaceId = :workspaceId, #lastEventAtMs = :lastEventAtMs, #ttl = :ttl',
          ConditionExpression: 'attribute_not_exists(#lastEventAtMs) OR #lastEventAtMs < :lastEventAtMs',
          ExpressionAttributeNames: {
            '#entityType': 'entityType',
            '#workspaceId': 'workspaceId',
            '#lastEventAtMs': 'lastEventAtMs',
            '#ttl': AGENT_USAGE_TTL_ATTRIBUTE,
          },
          ExpressionAttributeValues: {
            ':entityType': 'agent-session',
            ':workspaceId': directoryId,
            ':lastEventAtMs': cursor.lastEventAtMs,
            ':ttl': expiresAfterDays(now, AGENT_SESSION_CURSOR_DAYS),
          },
        }))
      } catch (error) {
        // A newer cursor already saved stays.
        if (isRecord(error) && error.name === 'ConditionalCheckFailedException') continue
        if (isTransientDynamoDbFailure(error)) throw createAgentUsageUnavailableError()
        throw error
      }
    }
  }

  /** @inheritdoc */
  async watchRunForAnalytics(watch: AgentAnalyticsWatch, startedAt: Date): Promise<void> {
    try {
      await this.#client.send(new PutCommand({
        TableName: this.#tableName,
        Item: {
          directoryTeamId: agentAnalyticsWatchPartition(startedAt.toISOString().slice(0, 10)),
          recordKey: `${watch.directoryId}#${watch.teamId}#${watch.runId}`,
          entityType: 'agent-analytics-watch',
          workspaceId: watch.directoryId,
          teamId: watch.teamId,
          runId: watch.runId,
          [AGENT_USAGE_TTL_ATTRIBUTE]: expiresAfterDays(startedAt, AGENT_ANALYTICS_WATCH_DAYS + 2),
        },
      }))
    } catch (error) {
      if (isTransientDynamoDbFailure(error)) throw createAgentUsageUnavailableError()
      throw error
    }
  }

  /** @inheritdoc */
  async listAnalyticsWatches(day: string, cursor: string | undefined, limit: number): Promise<AgentAnalyticsWatchPage> {
    const partition = agentAnalyticsWatchPartition(day)
    const page = await this.#client.send(new QueryCommand({
      TableName: this.#tableName,
      KeyConditionExpression: '#partition = :partition',
      ExpressionAttributeNames: { '#partition': 'directoryTeamId' },
      ExpressionAttributeValues: { ':partition': partition },
      Limit: limit,
      ...(cursor === undefined ? {} : { ExclusiveStartKey: { directoryTeamId: partition, recordKey: cursor } }),
    }))
    const watches = (page.Items ?? []).map((item) => {
      const { workspaceId, teamId, runId, recordKey } = item
      if (
        typeof workspaceId !== 'string' || typeof teamId !== 'string' || typeof runId !== 'string' ||
        recordKey !== `${workspaceId}#${teamId}#${runId}`
      ) {
        throw createAgentRunIntegrityError()
      }
      return { directoryId: workspaceId, teamId, runId }
    })
    const last = page.LastEvaluatedKey?.recordKey
    return { watches, ...(typeof last === 'string' ? { nextCursor: last } : {}) }
  }

}
