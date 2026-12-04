import { randomUUID } from 'node:crypto'
import {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  GITHUB_ACTIVITY_ITEM_ID_PATTERN,
  GITHUB_ACTIVITY_ITEM_TYPES,
  GITHUB_ACTIVITY_KINDS,
  GITHUB_REPOSITORY_ID_PATTERN,
  type GitHubActivityKind,
} from '@mukuroji/contracts'
import type {
  GitHubActivityItemIdentity,
  GitHubActivityStore,
  GitHubComparisonListing,
  GitHubIngestCursor,
  GitHubIntegrationStore,
  GitHubListingPosition,
  GitHubPullRequestResume,
  GitHubRecheckPosition,
  GitHubStoredActivity,
  GitHubStoredDocumentVersion,
  GitHubStoredDocumentSummary,
} from '../../application/ports'
import { GITHUB_PULL_REQUEST_ACTIVITY_KIND_MAX } from '../../application/ports'
import {
  githubActivityItemKey,
  type GitHubActivityItemType,
  type GitHubActivityRecord,
  type GitHubIssueReference,
} from '../../domain/activity'
import { GitHubIntegrationError } from '../../domain/github-integration-error'
import { createGitHubRepositoryLinkRecordKey, GITHUB_REPOSITORY_LINK_ENTRY_TYPE } from '../../domain/notification-scope'

/** Answers in a row that return no rows before a batch read of copies gives up. */
const BATCH_GET_IDLE_ATTEMPTS = 5

/** First wait after a batch read that returned no rows; it doubles with each such answer. */
const BATCH_GET_BACKOFF_MILLISECONDS = 50

/** Entry type of a stored copy; a fence on it fails once the copy becomes a tombstone. */
export const GITHUB_ACTIVITY_ENTRY_TYPE = 'github-activity'

/** Entry type of a stored copy. */
const ACTIVITY_TYPE = GITHUB_ACTIVITY_ENTRY_TYPE

/** Entry type of the tombstone of a deleted item. */
const TOMBSTONE_TYPE = 'github-activity-tombstone'

/** Entry type of a Work Item key index row. */
const KEY_INDEX_TYPE = 'github-activity-key'

/** Entry type of an issue reference index row. */
const REFERENCE_INDEX_TYPE = 'github-activity-reference'

/** Entry type of a comparison cursor. */
const CURSOR_TYPE = 'github-ingest-cursor'

/** Schema version of the rows this store writes. */
const SCHEMA_VERSION = 1

/** Prefix of stored copies and tombstones. */
const ITEM_PREFIX = 'GITHUB_ITEM#'

/** Prefix of Work Item key index rows. */
const KEY_PREFIX = 'GITHUB_KEY#'

/** Prefix of issue reference index rows. */
const REFERENCE_PREFIX = 'GITHUB_REF#'

/** Prefix of comparison cursors. */
const CURSOR_PREFIX = 'GITHUB_INGEST#'

/** Stored item types. */
const ITEM_TYPES: readonly GitHubActivityItemType[] = GITHUB_ACTIVITY_ITEM_TYPES

/** Item IDs: decimal numbers, or lowercase hexadecimal SHAs and path hashes. */
const ITEM_ID_PATTERN = GITHUB_ACTIVITY_ITEM_ID_PATTERN

/** Attempts a write makes when a concurrent write of the same item wins a race. */
const WRITE_ATTEMPTS = 3

/** Transaction item of a DynamoDB write. */
type TransactItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/**
 * Builds the record key of a stored item.
 *
 * @param identity - Item.
 * @returns The record key.
 */
export function githubActivityRecordKey(identity: GitHubActivityItemIdentity): string {
  return `${ITEM_PREFIX}${identity.repositoryId}#${githubActivityItemKey(identity.itemType, identity.itemId)}`
}

/**
 * Builds the record keys of the index rows of a copy.
 *
 * @param record - Copy.
 * @returns Key index and reference index record keys.
 */
export function githubActivityIndexKeys(record: GitHubActivityRecord): string[] {
  const suffix = `${record.updatedAt}#${record.repositoryId}#${githubActivityItemKey(record.itemType, record.itemId)}`
  return [
    ...record.workItemKeys.map((key) => `${KEY_PREFIX}${key}#${suffix}`),
    ...record.references.map((reference) => `${referencePrefix(reference.repositoryId, reference.number)}${suffix}`),
  ]
}

/**
 * Builds the query prefix of the items that refer to an issue.
 *
 * @param repositoryId - Repository of the issue.
 * @param number - Issue number.
 * @returns The prefix.
 */
function referencePrefix(repositoryId: string, number: number): string {
  return `${REFERENCE_PREFIX}${repositoryId}#${String(number).padStart(10, '0')}#`
}

/**
 * Stores the ingested GitHub copies, their Work Item key and issue reference indexes, and the
 * comparison cursors in the Workspace partition of the Planning table (ADR 0112).
 */
export class DynamoDbGitHubActivityStore implements GitHubActivityStore {
  /** Planning table. */
  private readonly tableName: string

  /** Document client. */
  private readonly client: DynamoDBDocumentClient

  /** Builds the check that the tenant is not closing, added to every copy and tombstone write. */
  private readonly activeTenantCheck: ((workspaceId: string) => TransactItem) | undefined

  /**
   * Creates the store.
   *
   * @param tableName - Planning table.
   * @param client - Document client.
   * @param activeTenantCheck - Builds the tenant lifecycle check of a write, so a job that read
   *   GitHub before a closure began writes nothing after it; absent where no tenant lifecycle runs.
   */
  constructor(tableName: string, client: DynamoDBDocumentClient, activeTenantCheck?: (workspaceId: string) => TransactItem) {
    this.tableName = tableName
    this.client = client
    this.activeTenantCheck = activeTenantCheck
  }

  /**
   * Builds the tenant lifecycle check of a write, when this deployment has one.
   *
   * @param workspaceId - Workspace.
   * @returns The check, or nothing.
   */
  private tenantChecks(workspaceId: string): TransactItem[] {
    return this.activeTenantCheck ? [this.activeTenantCheck(workspaceId)] : []
  }

  /**
   * Reads one item with a consistent read.
   *
   * @param workspaceId - Workspace.
   * @param identity - Item.
   * @returns The copy or tombstone, or `null`.
   */
  async getActivity(workspaceId: string, identity: GitHubActivityItemIdentity): Promise<GitHubStoredActivity | null> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: githubActivityRecordKey(identity) },
      ConsistentRead: true,
    })).catch((error: unknown) => storageFailure(error))
    return result.Item ? parseStoredRow(result.Item, workspaceId) : null
  }

  /**
   * Writes a copy and its index rows unless a later read is stored, while the link is unchanged.
   *
   * @param workspaceId - Workspace.
   * @param record - Copy.
   * @param linkRevision - Revision of the link the job read.
   * @returns `written`, or `stale`.
   */
  async putActivity(workspaceId: string, record: GitHubActivityRecord, linkRevision: number): Promise<'written' | 'stale'> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const current = await this.getActivity(workspaceId, record)
      if (current && currentSyncedAt(current) >= record.syncedAt) return 'stale'
      const oldKeys = current?.kind === 'record' ? githubActivityIndexKeys(current.record) : []
      const newKeys = githubActivityIndexKeys(record)
      const items: TransactItem[] = [
        {
          Put: {
            TableName: this.tableName,
            Item: { workspaceId, recordKey: githubActivityRecordKey(record), entryType: ACTIVITY_TYPE, schemaVersion: SCHEMA_VERSION, ...record },
            ...expectCurrent(current),
          },
        },
        this.linkCheck(workspaceId, record.repositoryId, linkRevision),
        ...this.tenantChecks(workspaceId),
        ...oldKeys.filter((key) => !newKeys.includes(key)).map((key) => ({
          Delete: { TableName: this.tableName, Key: { workspaceId, recordKey: key } },
        })),
        ...newKeys.filter((key) => !oldKeys.includes(key)).map((key) => ({
          Put: { TableName: this.tableName, Item: indexRow(workspaceId, key, record) },
        })),
        this.cursorMark(workspaceId, record.repositoryId),
      ]
      const outcome = await this.transact(items)
      if (outcome === 'written') return 'written'
      // The link changed: the job read a link that no longer stands, so nothing is written.
      if (outcome[1] === 'ConditionalCheckFailed') return 'stale'
      // The tenant began closing after the job started: nothing more is written for it.
      if (this.activeTenantCheck && outcome[2] === 'ConditionalCheckFailed') return 'stale'
    }
    // Each race was won by another write; the loop's next read shows whether this one is obsolete.
    throw writeContended()
  }

  /**
   * Replaces an item with a tombstone and removes its index rows, unless a later read is stored.
   *
   * @param workspaceId - Workspace.
   * @param identity - Item.
   * @param syncedAt - Read time that found the item gone.
   * @param linkRevision - Link revision the job read.
   * @param options - Tombstone details.
   * @param options.blobSha - Blob of a document that could not be ingested.
   * @returns `deleted`, or `stale` when a later read is stored or the link changed.
   */
  async deleteActivity(
    workspaceId: string,
    identity: GitHubActivityItemIdentity,
    syncedAt: string,
    linkRevision: number,
    options: { blobSha?: string } = {},
  ): Promise<'deleted' | 'stale'> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const current = await this.getActivity(workspaceId, identity)
      if (current && supersedesDeletion(current, syncedAt)) return 'stale'
      const items: TransactItem[] = [
        {
          Put: {
            TableName: this.tableName,
            Item: {
              workspaceId,
              recordKey: githubActivityRecordKey(identity),
              entryType: TOMBSTONE_TYPE,
              schemaVersion: SCHEMA_VERSION,
              repositoryId: identity.repositoryId,
              itemType: identity.itemType,
              itemId: identity.itemId,
              syncedAt,
              ...(options.blobSha === undefined ? {} : { blobSha: options.blobSha }),
            },
            ...expectCurrent(current),
          },
        },
        this.linkCheck(workspaceId, identity.repositoryId, linkRevision),
        ...this.tenantChecks(workspaceId),
        this.cursorMark(workspaceId, identity.repositoryId),
        ...(current?.kind === 'record' ? githubActivityIndexKeys(current.record) : []).map((key) => ({
          Delete: { TableName: this.tableName, Key: { workspaceId, recordKey: key } },
        })),
      ]
      const outcome = await this.transact(items)
      if (outcome === 'written') return 'deleted'
      // The link changed: a tombstone from a job that read the old link is not written.
      if (outcome[1] === 'ConditionalCheckFailed') return 'stale'
      // The tenant began closing after the job started: nothing more is written for it.
      if (this.activeTenantCheck && outcome[2] === 'ConditionalCheckFailed') return 'stale'
    }
    throw writeContended()
  }

  /**
   * Builds the transaction check that the repository's link still has the revision a job read.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @param linkRevision - Link revision the job read.
   * @returns The condition check, always the second item of a write transaction.
   */
  private linkCheck(workspaceId: string, repositoryId: string, linkRevision: number): TransactItem {
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { workspaceId, recordKey: createGitHubRepositoryLinkRecordKey(repositoryId) },
        ConditionExpression: 'entryType = :linkType AND #revision = :revision',
        ExpressionAttributeNames: { '#revision': 'revision' },
        ExpressionAttributeValues: { ':linkType': GITHUB_REPOSITORY_LINK_ENTRY_TYPE, ':revision': linkRevision },
      },
    }
  }

  /**
   * Builds the update that marks a repository as holding copies or tombstones, so the reconcile
   * finds them after an unlink, and counts the write so a purge that listed the cursor before it
   * keeps the cursor.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The cursor update.
   */
  private cursorMark(workspaceId: string, repositoryId: string): TransactItem {
    return {
      Update: {
        TableName: this.tableName,
        Key: { workspaceId, recordKey: `${CURSOR_PREFIX}${repositoryId}` },
        // A cursor made anew gets a new generation, so a count that restarts after a purge never
        // matches one an older purge listed.
        UpdateExpression: 'SET entryType = :cursorType, schemaVersion = :schemaVersion, repositoryId = :repositoryId, generation = if_not_exists(generation, :generation) ADD marks :one',
        ExpressionAttributeValues: {
          ':cursorType': CURSOR_TYPE, ':schemaVersion': SCHEMA_VERSION, ':repositoryId': repositoryId, ':generation': randomUUID(), ':one': 1,
        },
      },
    }
  }

  /**
   * Lists the items that mention a Work Item key.
   *
   * @param workspaceId - Workspace.
   * @param workItemKey - Canonical key.
   * @param limit - Most index rows read.
   * @returns Identities, newest first.
   */
  async listActivityByKey(workspaceId: string, workItemKey: string, limit: number): Promise<{ items: GitHubActivityItemIdentity[], truncated: boolean }> {
    return this.listIndex(workspaceId, `${KEY_PREFIX}${workItemKey}#`, KEY_INDEX_TYPE, limit)
  }

  /**
   * Lists the items that refer to an issue or pull request.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository of the issue.
   * @param number - Number.
   * @param limit - Most index rows read.
   * @returns Identities, newest first.
   */
  async listActivityByReference(
    workspaceId: string,
    repositoryId: string,
    number: number,
    limit: number,
  ): Promise<{ items: GitHubActivityItemIdentity[], truncated: boolean }> {
    return this.listIndex(workspaceId, referencePrefix(repositoryId, number), REFERENCE_INDEX_TYPE, limit)
  }

  /**
   * Reads stored copies, leaving out tombstones and missing items.
   *
   * @param workspaceId - Workspace.
   * @param identities - At most 100 items.
   * @returns The copies.
   */
  async getActivities(workspaceId: string, identities: readonly GitHubActivityItemIdentity[]): Promise<GitHubActivityRecord[]> {
    if (identities.length === 0) return []
    let keys: Record<string, unknown>[] = [...new Set(identities.map(githubActivityRecordKey))]
      .map((recordKey) => ({ workspaceId, recordKey }))
    const records: GitHubActivityRecord[] = []
    // A response that reached its size limit returns some rows and the rest as unprocessed, so it
    // is read on as long as rows come back; only answers that return none (throttling) count
    // toward the attempts, with a growing wait between them.
    for (let idle = 0; keys.length > 0 && idle < BATCH_GET_IDLE_ATTEMPTS;) {
      // Consistent reads, so the key check of an index hit sees every update committed before it.
      const result = await this.client.send(new BatchGetCommand({ RequestItems: { [this.tableName]: { Keys: keys, ConsistentRead: true } } }))
        .catch((error: unknown) => storageFailure(error))
      const rows = result.Responses?.[this.tableName] ?? []
      for (const row of rows) {
        const stored = parseStoredRow(row, workspaceId)
        if (stored.kind === 'record') records.push(stored.record)
      }
      keys = result.UnprocessedKeys?.[this.tableName]?.Keys ?? []
      if (rows.length > 0) {
        idle = 0
      } else if (keys.length > 0) {
        idle += 1
        if (idle < BATCH_GET_IDLE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, BATCH_GET_BACKOFF_MILLISECONDS * 2 ** (idle - 1)))
      }
    }
    if (keys.length > 0) {
      throw new GitHubIntegrationError('unavailable', 'GitHubIntegrationStorageFailure', 'GitHub activity reads were throttled.')
    }
    return records
  }

  /**
   * Lists stored items of a repository.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @param options - Type filter, start, and bound.
   * @param options.itemType - Only this type.
   * @param options.afterItemId - With `itemType`, the item ID to start after.
   * @param options.limit - Most items read.
   * @returns Items, and whether more exist.
   */
  async listRepositoryActivity(
    workspaceId: string,
    repositoryId: string,
    options: { itemType?: GitHubActivityItemType, afterItemId?: string, limit: number },
  ): Promise<{ items: GitHubStoredActivity[], truncated: boolean }> {
    const prefix = `${ITEM_PREFIX}${repositoryId}#${options.itemType === undefined ? '' : `${options.itemType}#`}`
    const after = options.itemType === undefined || options.afterItemId === undefined
      ? undefined
      : { workspaceId, recordKey: githubActivityRecordKey({ repositoryId, itemType: options.itemType, itemId: options.afterItemId }) }
    const rows = await this.query(workspaceId, prefix, options.limit + 1, true, after)
    return {
      items: rows.slice(0, options.limit).map((row) => parseStoredRow(row, workspaceId)),
      truncated: rows.length > options.limit,
    }
  }

  /**
   * Lists the stored document copies of a repository without their text, with a projected query.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The summaries; tombstones are left out.
   */
  async listRepositoryDocumentSummaries(workspaceId: string, repositoryId: string): Promise<GitHubStoredDocumentSummary[]> {
    const summaries: GitHubStoredDocumentSummary[] = []
    let startKey: Record<string, unknown> | undefined
    do {
      const result = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': `${ITEM_PREFIX}${repositoryId}#document#` },
        ExpressionAttributeNames: { '#path': 'path', '#repository': 'repository', '#url': 'url' },
        ProjectionExpression: 'entryType, schemaVersion, itemId, #path, #repository, title, #url, authorLogin, updatedAt',
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      })).catch((error: unknown) => storageFailure(error))
      for (const row of result.Items ?? []) {
        const summary = parseDocumentSummary(row)
        if (summary) summaries.push(summary)
      }
      startKey = result.LastEvaluatedKey
    } while (startKey)
    return summaries
  }

  /**
   * Lists every stored document of a repository with a strongly consistent, projected query.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The versions.
   */
  async listRepositoryDocumentVersions(workspaceId: string, repositoryId: string): Promise<GitHubStoredDocumentVersion[]> {
    const versions: GitHubStoredDocumentVersion[] = []
    let startKey: Record<string, unknown> | undefined
    do {
      const result = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': `${ITEM_PREFIX}${repositoryId}#document#` },
        ExpressionAttributeNames: { '#path': 'path' },
        ProjectionExpression: 'entryType, schemaVersion, itemId, #path, blobSha, branch',
        ConsistentRead: true,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      })).catch((error: unknown) => storageFailure(error))
      for (const row of result.Items ?? []) versions.push(parseDocumentVersion(row))
      startKey = result.LastEvaluatedKey
    } while (startKey)
    return versions
  }

  /**
   * Removes an item and its index rows without a tombstone, unless it changed since it was listed
   * or its repository was linked again.
   *
   * @param workspaceId - Workspace.
   * @param stored - Item as listed.
   * @returns `purged`, or `skipped`.
   */
  async purgeActivity(workspaceId: string, stored: GitHubStoredActivity): Promise<'purged' | 'skipped'> {
    const identity = stored.kind === 'record' ? stored.record : stored.identity
    const outcome = await this.transact([
      this.unlinkedCheck(workspaceId, identity.repositoryId),
      {
        Delete: {
          TableName: this.tableName,
          Key: { workspaceId, recordKey: githubActivityRecordKey(identity) },
          ...expectCurrent(stored),
        },
      },
      ...(stored.kind === 'record' ? githubActivityIndexKeys(stored.record) : []).map((key) => ({
        Delete: { TableName: this.tableName, Key: { workspaceId, recordKey: key } },
      })),
    ])
    return outcome === 'written' ? 'purged' : 'skipped'
  }

  /**
   * Lists the comparison cursors.
   *
   * @param workspaceId - Workspace.
   * @returns The cursors.
   */
  async listIngestCursors(workspaceId: string): Promise<GitHubIngestCursor[]> {
    const rows = await this.query(workspaceId, CURSOR_PREFIX, Number.POSITIVE_INFINITY, true)
    return rows.map((row) => parseCursorRow(row, workspaceId))
  }

  /**
   * Saves a comparison cursor in a transaction with the link and tenant checks, so a comparison
   * that ran into an unlink, a new link, or a tenant closure records no progress.
   *
   * @param workspaceId - Workspace.
   * @param cursor - Cursor.
   * @param expected - Cursor the comparison started from.
   * @returns `written`; `stale` when the tenant began closing or the link changed; `conflict`
   *   when another comparison saved or recreated the cursor first.
   */
  async putIngestCursor(workspaceId: string, cursor: GitHubIngestCursor, expected?: GitHubIngestCursor): Promise<'written' | 'stale' | 'conflict'> {
    const expectedProgress = expected?.progress
    const expectedGeneration = expected?.generation
    const set = [
      'entryType = :cursorType', 'schemaVersion = :schemaVersion', 'repositoryId = :repositoryId',
      'generation = if_not_exists(generation, :generation)', '#progress = :nextProgress',
    ]
    const remove: string[] = []
    const values: Record<string, unknown> = {
      ':cursorType': CURSOR_TYPE,
      ':schemaVersion': SCHEMA_VERSION,
      ':repositoryId': cursor.repositoryId,
      ':generation': randomUUID(),
      ':one': 1,
      ':nextProgress': (expectedProgress ?? 0) + 1,
      ...(expectedProgress === undefined ? {} : { ':progress': expectedProgress }),
      ...(expectedGeneration === undefined ? {} : { ':expectedGeneration': expectedGeneration }),
    }
    const linkChecks = cursor.linkRevision === undefined ? [] : [this.linkCheck(workspaceId, cursor.repositoryId, cursor.linkRevision)]
    for (const field of ['reconciledAt', 'linkRevision', 'listings', 'recheckAfter', 'pullRequestRetries', 'pullRequestResume', 'documentsAfter', 'unfinished'] as const) {
      const value = cursor[field]
      if (value === undefined) {
        remove.push(field)
      } else {
        set.push(`${field} = :${field}`)
        values[`:${field}`] = value
      }
    }
    // An update keeps the count of writes, which a purge compares, and adds this one.
    const outcome = await this.transact([
      {
        Update: {
          TableName: this.tableName,
          Key: { workspaceId, recordKey: `${CURSOR_PREFIX}${cursor.repositoryId}` },
          UpdateExpression: `SET ${set.join(', ')}${remove.length > 0 ? ` REMOVE ${remove.join(', ')}` : ''} ADD marks :one`,
          // Another comparison that saved since this one read the cursor keeps its progress, and a
          // cursor removed and made anew after an unlink has another generation.
          ConditionExpression: [
            expectedProgress === undefined ? 'attribute_not_exists(#progress)' : '#progress = :progress',
            ...(expectedGeneration === undefined ? [] : ['generation = :expectedGeneration']),
          ].join(' AND '),
          ExpressionAttributeNames: { '#progress': 'progress' },
          ExpressionAttributeValues: values,
        },
      },
      ...linkChecks,
      ...this.tenantChecks(workspaceId),
    ])
    if (outcome === 'written') return 'written'
    if (outcome.slice(1).includes('ConditionalCheckFailed')) return 'stale'
    if (outcome[0] === 'ConditionalCheckFailed') return 'conflict'
    throw new GitHubIntegrationError('unavailable', 'GitHubIntegrationStorageFailure', 'The GitHub comparison cursor could not be saved.')
  }

  /**
   * Removes a comparison cursor while its repository is unlinked and nothing touched it since it
   * was listed.
   *
   * @param workspaceId - Workspace.
   * @param cursor - Cursor as listed.
   */
  async deleteIngestCursor(workspaceId: string, cursor: GitHubIngestCursor): Promise<void> {
    await this.transact([
      this.unlinkedCheck(workspaceId, cursor.repositoryId),
      {
        Delete: {
          TableName: this.tableName,
          Key: { workspaceId, recordKey: `${CURSOR_PREFIX}${cursor.repositoryId}` },
          ...(cursor.marks === undefined || cursor.generation === undefined
            ? { ConditionExpression: 'attribute_not_exists(marks)' }
            : {
                ConditionExpression: 'marks = :marks AND generation = :generation',
                ExpressionAttributeValues: { ':marks': cursor.marks, ':generation': cursor.generation },
              }),
        },
      },
    ])
  }

  /**
   * Builds the transaction check that a repository has no link, so a purge that read the links
   * before an administrator linked it again leaves the new copies alone.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The condition check.
   */
  private unlinkedCheck(workspaceId: string, repositoryId: string): TransactItem {
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { workspaceId, recordKey: createGitHubRepositoryLinkRecordKey(repositoryId) },
        ConditionExpression: 'attribute_not_exists(recordKey)',
      },
    }
  }

  /**
   * Reads index rows under a prefix, newest first.
   *
   * @param workspaceId - Workspace.
   * @param prefix - Index prefix.
   * @param entryType - Expected entry type.
   * @param limit - Most rows read.
   * @returns Identities and whether more exist.
   */
  private async listIndex(
    workspaceId: string,
    prefix: string,
    entryType: string,
    limit: number,
  ): Promise<{ items: GitHubActivityItemIdentity[], truncated: boolean }> {
    const rows = await this.query(workspaceId, prefix, limit + 1, false)
    const items = rows.slice(0, limit).map((row) => {
      const identity = readIdentity(row)
      if (row.entryType !== entryType || row.schemaVersion !== SCHEMA_VERSION || !identity) throw corrupt()
      return identity
    })
    return { items, truncated: rows.length > limit }
  }

  /**
   * Queries rows under a prefix of the Workspace partition.
   *
   * @param workspaceId - Workspace.
   * @param prefix - Record key prefix.
   * @param limit - Most rows read.
   * @param forward - Whether to read in ascending key order.
   * @param after - Key to start after.
   * @returns The rows.
   */
  private async query(
    workspaceId: string,
    prefix: string,
    limit: number,
    forward: boolean,
    after?: Record<string, unknown>,
  ): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = []
    let startKey: Record<string, unknown> | undefined = after
    do {
      const result = await this.client.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':prefix': prefix },
        ScanIndexForward: forward,
        // A purge decides from these rows that nothing is left, so it must see recent writes.
        ConsistentRead: true,
        ...(Number.isFinite(limit) ? { Limit: limit - rows.length } : {}),
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      })).catch((error: unknown) => storageFailure(error))
      rows.push(...(result.Items ?? []))
      startKey = result.LastEvaluatedKey
    } while (startKey && rows.length < limit)
    return rows
  }

  /**
   * Runs a transaction.
   *
   * @param items - Transaction items.
   * @returns `written`, or the cancellation reason codes when a condition failed.
   */
  private async transact(items: TransactItem[]): Promise<'written' | (string | undefined)[]> {
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: items }))
      return 'written'
    } catch (error) {
      const codes = readCancellationCodes(error)
      if (codes?.includes('ConditionalCheckFailed') && codes.every((code) => code === 'None' || code === 'ConditionalCheckFailed')) {
        return codes
      }
      return storageFailure(error)
    }
  }
}

/**
 * Keeps the same rows in memory, for tests and local runs.
 */
export class InMemoryGitHubActivityStore implements GitHubActivityStore {
  /** Copies and tombstones by Workspace and record key. */
  readonly items = new Map<string, GitHubStoredActivity>()

  /** Index rows by Workspace and record key. */
  readonly indexes = new Map<string, GitHubActivityItemIdentity>()

  /** Cursors by Workspace and repository. */
  readonly cursors = new Map<string, GitHubIngestCursor>()

  /** Reads the current link revision; a write fails while it differs. */
  private readonly linkRevision: (workspaceId: string, repositoryId: string) => Promise<number | null>

  /**
   * Creates the store.
   *
   * @param linkRevision - Current link revision lookup, which mirrors the DynamoDB link check.
   */
  constructor(linkRevision: (workspaceId: string, repositoryId: string) => Promise<number | null>) {
    this.linkRevision = linkRevision
  }

  /**
   * Creates a store whose link check reads the links of another store.
   *
   * @param links - Store holding the repository links.
   * @returns The store.
   */
  static forLinks(links: Pick<GitHubIntegrationStore, 'getRepositoryLink'>): InMemoryGitHubActivityStore {
    return new InMemoryGitHubActivityStore(async (workspaceId, repositoryId) => (await links.getRepositoryLink(workspaceId, repositoryId))?.revision ?? null)
  }

  /**
   * Reads one item.
   *
   * @param workspaceId - Workspace.
   * @param identity - Item.
   * @returns The stored item, or `null`.
   */
  async getActivity(workspaceId: string, identity: GitHubActivityItemIdentity): Promise<GitHubStoredActivity | null> {
    return structuredClone(this.items.get(`${workspaceId}\0${githubActivityRecordKey(identity)}`) ?? null)
  }

  /**
   * Writes a copy.
   *
   * @param workspaceId - Workspace.
   * @param record - Copy.
   * @param linkRevision - Link revision the job read.
   * @returns `written`, or `stale`.
   */
  async putActivity(workspaceId: string, record: GitHubActivityRecord, linkRevision: number): Promise<'written' | 'stale'> {
    if (await this.linkRevision(workspaceId, record.repositoryId) !== linkRevision) return 'stale'
    // From here to the write nothing awaits, so the compare and the index update act on one state,
    // as the DynamoDB transaction does.
    const current = this.items.get(`${workspaceId}\0${githubActivityRecordKey(record)}`)
    if (current && currentSyncedAt(current) >= record.syncedAt) return 'stale'
    if (current?.kind === 'record') this.removeIndexes(workspaceId, current.record)
    this.items.set(`${workspaceId}\0${githubActivityRecordKey(record)}`, { kind: 'record', record: structuredClone(record) })
    for (const key of githubActivityIndexKeys(record)) {
      this.indexes.set(`${workspaceId}\0${key}`, { repositoryId: record.repositoryId, itemType: record.itemType, itemId: record.itemId })
    }
    this.markCursor(workspaceId, record.repositoryId)
    return 'written'
  }

  /**
   * Replaces an item with a tombstone.
   *
   * @param workspaceId - Workspace.
   * @param identity - Item.
   * @param syncedAt - Read time.
   * @param linkRevision - Link revision the job read.
   * @param options - Tombstone details.
   * @param options.blobSha - Blob of a document that could not be ingested.
   * @returns `deleted`, or `stale`.
   */
  async deleteActivity(
    workspaceId: string,
    identity: GitHubActivityItemIdentity,
    syncedAt: string,
    linkRevision: number,
    options: { blobSha?: string } = {},
  ): Promise<'deleted' | 'stale'> {
    if (await this.linkRevision(workspaceId, identity.repositoryId) !== linkRevision) return 'stale'
    // From here to the write nothing awaits, as in putActivity.
    const current = this.items.get(`${workspaceId}\0${githubActivityRecordKey(identity)}`)
    if (current && supersedesDeletion(current, syncedAt)) return 'stale'
    this.markCursor(workspaceId, identity.repositoryId)
    if (current?.kind === 'record') this.removeIndexes(workspaceId, current.record)
    const { repositoryId, itemType, itemId } = identity
    this.items.set(`${workspaceId}\0${githubActivityRecordKey(identity)}`, {
      kind: 'tombstone',
      identity: { repositoryId, itemType, itemId },
      syncedAt,
      ...(options.blobSha === undefined ? {} : { blobSha: options.blobSha }),
    })
    return 'deleted'
  }

  /**
   * Lists items by Work Item key.
   *
   * @param workspaceId - Workspace.
   * @param workItemKey - Key.
   * @param limit - Bound.
   * @returns Identities, newest first.
   */
  async listActivityByKey(workspaceId: string, workItemKey: string, limit: number): Promise<{ items: GitHubActivityItemIdentity[], truncated: boolean }> {
    return this.listIndex(workspaceId, `${KEY_PREFIX}${workItemKey}#`, limit)
  }

  /**
   * Lists items by issue reference.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @param number - Number.
   * @param limit - Bound.
   * @returns Identities, newest first.
   */
  async listActivityByReference(
    workspaceId: string,
    repositoryId: string,
    number: number,
    limit: number,
  ): Promise<{ items: GitHubActivityItemIdentity[], truncated: boolean }> {
    return this.listIndex(workspaceId, referencePrefix(repositoryId, number), limit)
  }

  /**
   * Reads copies.
   *
   * @param workspaceId - Workspace.
   * @param identities - Items.
   * @returns The copies.
   */
  async getActivities(workspaceId: string, identities: readonly GitHubActivityItemIdentity[]): Promise<GitHubActivityRecord[]> {
    const records: GitHubActivityRecord[] = []
    for (const key of new Set(identities.map(githubActivityRecordKey))) {
      const stored = this.items.get(`${workspaceId}\0${key}`)
      if (stored?.kind === 'record') records.push(structuredClone(stored.record))
    }
    return records
  }

  /**
   * Lists a repository's items.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @param options - Filter, start, and bound.
   * @param options.itemType - Only this type.
   * @param options.afterItemId - With `itemType`, the item ID to start after.
   * @param options.limit - Bound.
   * @returns Items.
   */
  async listRepositoryActivity(
    workspaceId: string,
    repositoryId: string,
    options: { itemType?: GitHubActivityItemType, afterItemId?: string, limit: number },
  ): Promise<{ items: GitHubStoredActivity[], truncated: boolean }> {
    const prefix = `${workspaceId}\0${ITEM_PREFIX}${repositoryId}#${options.itemType === undefined ? '' : `${options.itemType}#`}`
    const after = options.itemType === undefined || options.afterItemId === undefined
      ? undefined
      : `${workspaceId}\0${githubActivityRecordKey({ repositoryId, itemType: options.itemType, itemId: options.afterItemId })}`
    // Keys compare by UTF-16 code units, as DynamoDB orders the ASCII record keys.
    const items = [...this.items]
      .filter(([key]) => key.startsWith(prefix) && (after === undefined || key > after))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, item]) => structuredClone(item))
    return { items: items.slice(0, options.limit), truncated: items.length > options.limit }
  }

  /**
   * Lists the stored document copies of a repository without their text.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The summaries.
   */
  async listRepositoryDocumentSummaries(workspaceId: string, repositoryId: string): Promise<GitHubStoredDocumentSummary[]> {
    const summaries: GitHubStoredDocumentSummary[] = []
    for (const [key, stored] of this.items) {
      if (!key.startsWith(`${workspaceId}\0`) || stored.kind !== 'record') continue
      const { record } = stored
      if (record.repositoryId !== repositoryId || record.itemType !== 'document' || record.path === undefined) continue
      summaries.push({
        itemId: record.itemId,
        repository: record.repository,
        path: record.path,
        title: record.title,
        url: record.url,
        ...(record.authorLogin === undefined ? {} : { authorLogin: record.authorLogin }),
        updatedAt: record.updatedAt,
      })
    }
    return summaries
  }

  /**
   * Lists every stored document of a repository.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   * @returns The versions.
   */
  async listRepositoryDocumentVersions(workspaceId: string, repositoryId: string): Promise<GitHubStoredDocumentVersion[]> {
    const versions: GitHubStoredDocumentVersion[] = []
    for (const [key, stored] of this.items) {
      if (!key.startsWith(`${workspaceId}\0`)) continue
      if (stored.kind === 'record') {
        const { record } = stored
        if (record.repositoryId !== repositoryId || record.itemType !== 'document') continue
        versions.push({
          itemId: record.itemId,
          tombstone: false,
          ...(record.path === undefined ? {} : { path: record.path }),
          ...(record.blobSha === undefined ? {} : { blobSha: record.blobSha }),
          ...(record.branch === undefined ? {} : { branch: record.branch }),
        })
      } else if (stored.identity.repositoryId === repositoryId && stored.identity.itemType === 'document') {
        versions.push({ itemId: stored.identity.itemId, tombstone: true, ...(stored.blobSha === undefined ? {} : { blobSha: stored.blobSha }) })
      }
    }
    return versions
  }

  /**
   * Removes an item without a tombstone, unless its repository was linked again.
   *
   * @param workspaceId - Workspace.
   * @param stored - Item as listed.
   * @returns `purged`, or `skipped`.
   */
  async purgeActivity(workspaceId: string, stored: GitHubStoredActivity): Promise<'purged' | 'skipped'> {
    const identity = stored.kind === 'record' ? stored.record : stored.identity
    if (await this.linkRevision(workspaceId, identity.repositoryId) !== null) return 'skipped'
    const current = await this.getActivity(workspaceId, identity)
    if (!current || currentSyncedAt(current) !== currentSyncedAt(stored)) return 'skipped'
    if (current.kind === 'record') this.removeIndexes(workspaceId, current.record)
    this.items.delete(`${workspaceId}\0${githubActivityRecordKey(identity)}`)
    return 'purged'
  }

  /**
   * Lists cursors.
   *
   * @param workspaceId - Workspace.
   * @returns Cursors.
   */
  async listIngestCursors(workspaceId: string): Promise<GitHubIngestCursor[]> {
    return [...this.cursors].filter(([key]) => key.startsWith(`${workspaceId}\0`)).map(([, cursor]) => ({ ...cursor }))
  }

  /**
   * Saves a cursor.
   *
   * @param workspaceId - Workspace.
   * @param cursor - Cursor.
   * @param expected - Cursor the comparison started from.
   * @returns `written`; `stale` when the link changed; or `conflict` when another comparison saved
   *   or recreated the cursor first.
   */
  async putIngestCursor(workspaceId: string, cursor: GitHubIngestCursor, expected?: GitHubIngestCursor): Promise<'written' | 'stale' | 'conflict'> {
    const key = `${workspaceId}\0${cursor.repositoryId}`
    const { marks: _marks, generation: _generation, progress: _progress, ...fields } = cursor
    if (cursor.linkRevision !== undefined && await this.linkRevision(workspaceId, cursor.repositoryId) !== cursor.linkRevision) return 'stale'
    const current = this.cursors.get(key)
    if (current?.progress !== expected?.progress) return 'conflict'
    if (expected?.generation !== undefined && current?.generation !== expected.generation) return 'conflict'
    this.cursors.set(key, {
      ...structuredClone(fields),
      generation: current?.generation ?? randomUUID(),
      marks: (current?.marks ?? 0) + 1,
      progress: (expected?.progress ?? 0) + 1,
    })
    return 'written'
  }

  /**
   * Marks a repository as holding copies, counting the write as the store's update does.
   *
   * @param workspaceId - Workspace.
   * @param repositoryId - Repository.
   */
  private markCursor(workspaceId: string, repositoryId: string): void {
    const key = `${workspaceId}\0${repositoryId}`
    const current = this.cursors.get(key) ?? { repositoryId }
    this.cursors.set(key, { ...current, generation: current.generation ?? randomUUID(), marks: (current.marks ?? 0) + 1 })
  }

  /**
   * Removes a cursor while its repository is not linked and nothing touched it since it was listed.
   *
   * @param workspaceId - Workspace.
   * @param cursor - Cursor as listed.
   */
  async deleteIngestCursor(workspaceId: string, cursor: GitHubIngestCursor): Promise<void> {
    if (await this.linkRevision(workspaceId, cursor.repositoryId) !== null) return
    const key = `${workspaceId}\0${cursor.repositoryId}`
    const current = this.cursors.get(key)
    if (current?.marks !== cursor.marks || current?.generation !== cursor.generation) return
    this.cursors.delete(key)
  }

  /**
   * Removes the index rows of a copy.
   *
   * @param workspaceId - Workspace.
   * @param record - Copy.
   */
  private removeIndexes(workspaceId: string, record: GitHubActivityRecord): void {
    for (const key of githubActivityIndexKeys(record)) this.indexes.delete(`${workspaceId}\0${key}`)
  }

  /**
   * Reads index rows under a prefix, newest first.
   *
   * @param workspaceId - Workspace.
   * @param prefix - Index prefix.
   * @param limit - Bound.
   * @returns Identities.
   */
  private listIndex(workspaceId: string, prefix: string, limit: number): { items: GitHubActivityItemIdentity[], truncated: boolean } {
    const full = `${workspaceId}\0${prefix}`
    const items = [...this.indexes].filter(([key]) => key.startsWith(full)).sort(([a], [b]) => b.localeCompare(a)).map(([, identity]) => ({ ...identity }))
    return { items: items.slice(0, limit), truncated: items.length > limit }
  }
}

/**
 * Reads the read time of a stored item.
 *
 * @param stored - Copy or tombstone.
 * @returns Its `syncedAt`.
 */
function currentSyncedAt(stored: GitHubStoredActivity): string {
  return stored.kind === 'record' ? stored.record.syncedAt : stored.syncedAt
}

/**
 * Decides whether a stored item stands against a read that found the item gone. A later read
 * stands, and so does a tombstone of the same time. A copy read in the same millisecond as the
 * deletion does not: GitHub never shows a deleted item again, so of two reads that cannot be
 * ordered, the one that found it gone is the later.
 *
 * @param current - Stored copy or tombstone.
 * @param syncedAt - Time of the read that found the item gone.
 * @returns Whether the deletion is not written.
 */
function supersedesDeletion(current: GitHubStoredActivity, syncedAt: string): boolean {
  const stored = currentSyncedAt(current)
  return current.kind === 'record' ? stored > syncedAt : stored >= syncedAt
}

/**
 * Builds the write condition that the stored item is still the one read.
 *
 * @param current - Item read before the write.
 * @returns The condition.
 */
function expectCurrent(current: GitHubStoredActivity | null): Pick<NonNullable<TransactItem['Put']>, 'ConditionExpression' | 'ExpressionAttributeNames' | 'ExpressionAttributeValues'> {
  if (!current) return { ConditionExpression: 'attribute_not_exists(recordKey)' }
  // The kind is compared too: a tombstone may carry the same time as the copy it replaced, and a
  // write that read the copy must not pass over that tombstone.
  return {
    ConditionExpression: '#syncedAt = :currentSyncedAt AND entryType = :currentEntryType',
    ExpressionAttributeNames: { '#syncedAt': 'syncedAt' },
    ExpressionAttributeValues: { ':currentSyncedAt': currentSyncedAt(current), ':currentEntryType': current.kind === 'record' ? ACTIVITY_TYPE : TOMBSTONE_TYPE },
  }
}

/**
 * Builds an index row.
 *
 * @param workspaceId - Workspace.
 * @param recordKey - Index record key.
 * @param record - Copy it points to.
 * @returns The row.
 */
function indexRow(workspaceId: string, recordKey: string, record: GitHubActivityRecord): Record<string, unknown> {
  return {
    workspaceId,
    recordKey,
    entryType: recordKey.startsWith(KEY_PREFIX) ? KEY_INDEX_TYPE : REFERENCE_INDEX_TYPE,
    schemaVersion: SCHEMA_VERSION,
    repositoryId: record.repositoryId,
    itemType: record.itemType,
    itemId: record.itemId,
  }
}

/**
 * Parses a projected document row, leaving out tombstones.
 *
 * @param row - Projected row.
 * @returns The summary, or `undefined` for a tombstone.
 */
function parseDocumentSummary(row: Record<string, unknown>): GitHubStoredDocumentSummary | undefined {
  // A tombstone of another schema version is not trusted to mean the document was removed.
  if (row.schemaVersion !== SCHEMA_VERSION) throw corrupt()
  if (row.entryType === TOMBSTONE_TYPE) return undefined
  const { itemId, path, repository, title, url, authorLogin, updatedAt } = row
  if (
    row.entryType !== ACTIVITY_TYPE || row.schemaVersion !== SCHEMA_VERSION || typeof itemId !== 'string' ||
    typeof path !== 'string' || typeof repository !== 'string' || typeof title !== 'string' || typeof url !== 'string' ||
    !isUtcTime(updatedAt) || !optional(authorLogin, (value) => typeof value === 'string')
  ) {
    throw corrupt()
  }
  return { itemId, path, repository, title, url, updatedAt, ...(typeof authorLogin === 'string' ? { authorLogin } : {}) }
}

/**
 * Parses a projected document row.
 *
 * @param row - Row with `entryType`, `schemaVersion`, `itemId`, `path`, `blobSha`, and `branch`.
 * @returns The version.
 */
function parseDocumentVersion(row: Record<string, unknown>): GitHubStoredDocumentVersion {
  const { entryType, itemId, path, blobSha, branch } = row
  // A row of another schema version is not trusted to describe the file, even when its blob matches.
  if (
    (entryType !== ACTIVITY_TYPE && entryType !== TOMBSTONE_TYPE) || row.schemaVersion !== SCHEMA_VERSION || typeof itemId !== 'string' ||
    !optional(path, (value) => typeof value === 'string') || !optional(blobSha, (value) => typeof value === 'string') ||
    !optional(branch, (value) => typeof value === 'string')
  ) {
    throw corrupt()
  }
  return {
    itemId,
    tombstone: entryType === TOMBSTONE_TYPE,
    ...(typeof path === 'string' && entryType === ACTIVITY_TYPE ? { path } : {}),
    ...(typeof blobSha === 'string' ? { blobSha } : {}),
    ...(typeof branch === 'string' && entryType === ACTIVITY_TYPE ? { branch } : {}),
  }
}

/**
 * Builds the retryable error of a write that lost every race, so the job runs again instead of
 * being acknowledged without knowing whether its read was the newest.
 *
 * @returns The error.
 */
function writeContended(): GitHubIntegrationError {
  return new GitHubIntegrationError('unavailable', 'GitHubActivityWriteContended', 'Concurrent writes kept replacing a GitHub activity copy.')
}

/**
 * Parses a copy or tombstone row.
 *
 * @param row - Stored row.
 * @param workspaceId - Partition it was read from.
 * @returns The stored item.
 * @throws GitHubIntegrationError `GitHubIntegrationCorrupt` for a malformed row.
 */
function parseStoredRow(row: Record<string, unknown>, workspaceId: string): GitHubStoredActivity {
  const identity = readIdentity(row)
  const { syncedAt } = row
  if (
    row.workspaceId !== workspaceId || row.schemaVersion !== SCHEMA_VERSION ||
    // Writes compare read times as strings, which orders only canonical UTC times.
    !identity || !isUtcTime(syncedAt) || row.recordKey !== githubActivityRecordKey(identity)
  ) {
    throw corrupt()
  }
  if (row.entryType === TOMBSTONE_TYPE) {
    if (!optional(row.blobSha, (value) => typeof value === 'string')) throw corrupt()
    return { kind: 'tombstone', identity, syncedAt, ...(typeof row.blobSha === 'string' ? { blobSha: row.blobSha } : {}) }
  }
  if (row.entryType !== ACTIVITY_TYPE) throw corrupt()
  const { repository, kind, title, body, bodyTruncated, url, updatedAt, workItemKeys, references } = row
  if (
    typeof repository !== 'string' || !isActivityKind(kind) || typeof title !== 'string' || typeof body !== 'string' ||
    // The update time is part of the index keys the next write removes, so it must be the form they were written in.
    typeof bodyTruncated !== 'boolean' || typeof url !== 'string' || !isUtcTime(updatedAt) ||
    !Array.isArray(workItemKeys) || !workItemKeys.every((key) => typeof key === 'string') ||
    !Array.isArray(references) || !references.every(isReference) ||
    !optional(row.number, (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    !['authorLogin', 'state', 'branch', 'path', 'blobSha', 'createdAt'].every((field) => optional(row[field], (value) => typeof value === 'string'))
  ) {
    throw corrupt()
  }
  const record: GitHubActivityRecord = {
    ...identity,
    repository,
    kind,
    title,
    body,
    bodyTruncated,
    url,
    updatedAt,
    workItemKeys: workItemKeys.filter((key) => typeof key === 'string'),
    references: references.filter(isReference).map(({ repositoryId: id, number }) => ({ repositoryId: id, number })),
    syncedAt,
  }
  if (typeof row.number === 'number') record.number = row.number
  if (typeof row.authorLogin === 'string') record.authorLogin = row.authorLogin
  if (typeof row.state === 'string') record.state = row.state
  if (typeof row.branch === 'string') record.branch = row.branch
  if (typeof row.path === 'string') record.path = row.path
  if (typeof row.blobSha === 'string') record.blobSha = row.blobSha
  if (typeof row.createdAt === 'string') record.createdAt = row.createdAt
  return { kind: 'record', record }
}

/**
 * Parses a cursor row.
 *
 * @param row - Stored row.
 * @param workspaceId - Partition.
 * @returns The cursor.
 */
function parseCursorRow(row: Record<string, unknown>, workspaceId: string): GitHubIngestCursor {
  const { repositoryId } = row
  if (
    row.workspaceId !== workspaceId || row.entryType !== CURSOR_TYPE || row.schemaVersion !== SCHEMA_VERSION ||
    typeof repositoryId !== 'string' || !GITHUB_REPOSITORY_ID_PATTERN.test(repositoryId) ||
    row.recordKey !== `${CURSOR_PREFIX}${repositoryId}` ||
    !optional(row.reconciledAt, isUtcTime) ||
    !optional(row.linkRevision, (value) => typeof value === 'number' && Number.isSafeInteger(value)) ||
    !optional(row.listings, isListingPositions) ||
    !optional(row.marks, (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    !optional(row.generation, (value) => typeof value === 'string' && value.length > 0) ||
    !optional(row.recheckAfter, isRecheckPosition) ||
    !optional(row.pullRequestRetries, isPullRequestRetries) ||
    !optional(row.pullRequestResume, isPullRequestResumes) ||
    !optional(row.progress, (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    !optional(row.documentsAfter, isDocumentPath) ||
    !optional(row.unfinished, (value) => value === true)
  ) {
    throw corrupt()
  }
  return {
    repositoryId,
    ...(typeof row.reconciledAt === 'string' ? { reconciledAt: row.reconciledAt } : {}),
    ...(typeof row.linkRevision === 'number' ? { linkRevision: row.linkRevision } : {}),
    ...(isListingPositions(row.listings) ? { listings: readListingPositions(row.listings) } : {}),
    ...(typeof row.marks === 'number' ? { marks: row.marks } : {}),
    ...(typeof row.generation === 'string' ? { generation: row.generation } : {}),
    ...(isRecheckPosition(row.recheckAfter)
      ? { recheckAfter: { itemType: row.recheckAfter.itemType, ...(row.recheckAfter.itemId === undefined ? {} : { itemId: row.recheckAfter.itemId }) } }
      : {}),
    ...(isPullRequestRetries(row.pullRequestRetries) ? { pullRequestRetries: [...row.pullRequestRetries] } : {}),
    ...(isPullRequestResumes(row.pullRequestResume)
      ? { pullRequestResume: row.pullRequestResume.map(({ number, from, head }) => ({ number, from, head })) }
      : {}),
    ...(typeof row.progress === 'number' ? { progress: row.progress } : {}),
    ...(typeof row.documentsAfter === 'string' ? { documentsAfter: row.documentsAfter } : {}),
    ...(row.unfinished === true ? { unfinished: true } : {}),
  }
}

/**
 * Reports whether a stored value is a repository file path where document reads continue: any
 * non-empty string. Git sets no length on a path, and the document copies keep theirs unbounded
 * too, so any path a comparison saves is read back rather than failing every later comparison.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isDocumentPath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Reports whether a stored value lists pull requests to read again: 1 to 50 pull request numbers.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isPullRequestRetries(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 50 &&
    value.every((number: unknown) => typeof number === 'number' && Number.isSafeInteger(number) && number > 0)
}

/**
 * Reports whether a stored value is where writing a pull request's reviews continues: a pull
 * request number, a positive count of items written, and the head commit they were listed for.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isPullRequestResume(value: unknown): value is GitHubPullRequestResume {
  return typeof value === 'object' && value !== null && 'number' in value && 'from' in value && 'head' in value &&
    typeof value.number === 'number' && Number.isSafeInteger(value.number) && value.number > 0 &&
    typeof value.from === 'number' && Number.isSafeInteger(value.from) && value.from > 0 &&
    // A position at or past every item the gateway lists would skip them all.
    value.from < GITHUB_PULL_REQUEST_ACTIVITY_KIND_MAX * 2 &&
    typeof value.head === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value.head)
}

/**
 * Reports whether a stored value lists where writing pull requests' reviews continues: 1 to 50
 * positions, one per pull request.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isPullRequestResumes(value: unknown): value is GitHubPullRequestResume[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 50 && value.every(isPullRequestResume) &&
    new Set(value.map((entry: GitHubPullRequestResume) => entry.number)).size === value.length
}

/**
 * Reports whether a stored value is a time in the UTC form the store writes, so a broken time
 * fails the read instead of turning the due check or the next window into `NaN`.
 *
 * @param value - Stored value.
 * @returns Whether it is a `toISOString()` time.
 */
function isUtcTime(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

/** Listings a cursor keeps positions for. */
const COMPARISON_LISTING_NAMES: readonly GitHubComparisonListing[] = ['issue', 'comment', 'review-comment']

/**
 * Reports whether a stored value holds listing positions: a map whose keys are listing names and
 * whose values have a read time and, optionally, a continuation time, a page past the first and the
 * item a read continues after.
 *
 * @param value - Stored value.
 * @returns Whether it is valid.
 */
function isListingPositions(value: unknown): value is Record<string, Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.entries(value).every(([name, position]: [string, unknown]) =>
    COMPARISON_LISTING_NAMES.some((listing) => listing === name) &&
    typeof position === 'object' && position !== null && !Array.isArray(position) &&
    'readAt' in position && isUtcTime(position.readAt) &&
    (!('continueFrom' in position) || isUtcTime(position.continueFrom)) &&
    (!('startFrom' in position) || isUtcTime(position.startFrom)) &&
    (!('continuePage' in position) || (typeof position.continuePage === 'number' && Number.isSafeInteger(position.continuePage) && position.continuePage >= 1)) &&
    (!('continueAfter' in position) || (
      typeof position.continueAfter === 'string' && position.continueAfter.startsWith(`${name}#`) &&
      /^[a-z-]+#[1-9][0-9]{0,19}$/u.test(position.continueAfter) &&
      // An item to continue after belongs to a continuation inside one second, which names the page.
      'continueFrom' in position && 'continuePage' in position
    )))
}

/**
 * Copies validated listing positions into their typed shape.
 *
 * @param value - Positions that passed {@link isListingPositions}.
 * @returns The positions.
 */
function readListingPositions(value: Record<string, Record<string, unknown>>): Partial<Record<GitHubComparisonListing, GitHubListingPosition>> {
  const positions: Partial<Record<GitHubComparisonListing, GitHubListingPosition>> = {}
  for (const listing of COMPARISON_LISTING_NAMES) {
    const position = value[listing]
    if (position === undefined || typeof position.readAt !== 'string') continue
    positions[listing] = {
      readAt: position.readAt,
      ...(typeof position.continueFrom === 'string' ? { continueFrom: position.continueFrom } : {}),
      ...(typeof position.continuePage === 'number' ? { continuePage: position.continuePage } : {}),
      ...(typeof position.continueAfter === 'string' ? { continueAfter: position.continueAfter } : {}),
      ...(typeof position.startFrom === 'string' ? { startFrom: position.startFrom } : {}),
    }
  }
  return positions
}

/**
 * Reports whether a stored value is where a recheck of issues and comments continues.
 *
 * @param value - Stored value.
 * @returns Whether it names a rechecked type and, when it has one, a numeric item ID.
 */
function isRecheckPosition(value: unknown): value is GitHubRecheckPosition {
  return typeof value === 'object' && value !== null && 'itemType' in value &&
    (value.itemType === 'issue' || value.itemType === 'comment' || value.itemType === 'review-comment' || value.itemType === 'check-suite') &&
    (!('itemId' in value) || (typeof value.itemId === 'string' && /^[1-9][0-9]{0,19}$/u.test(value.itemId)))
}

/**
 * Reads the identity fields of a row.
 *
 * @param row - Stored row.
 * @returns The identity, or `undefined` when a field is malformed.
 */
function readIdentity(row: Record<string, unknown>): GitHubActivityItemIdentity | undefined {
  const { repositoryId, itemType, itemId } = row
  const type = ITEM_TYPES.find((candidate) => candidate === itemType)
  if (
    typeof repositoryId !== 'string' || !GITHUB_REPOSITORY_ID_PATTERN.test(repositoryId) ||
    type === undefined || typeof itemId !== 'string' || !ITEM_ID_PATTERN.test(itemId)
  ) {
    return undefined
  }
  return { repositoryId, itemType: type, itemId }
}

/**
 * Checks a stored activity kind.
 *
 * @param value - Candidate.
 * @returns Whether it is a kind.
 */
function isActivityKind(value: unknown): value is GitHubActivityKind {
  return GITHUB_ACTIVITY_KINDS.some((kind) => kind === value)
}

/**
 * Checks a stored issue reference.
 *
 * @param value - Candidate.
 * @returns Whether it is a reference.
 */
function isReference(value: unknown): value is GitHubIssueReference {
  return typeof value === 'object' && value !== null && 'repositoryId' in value && 'number' in value &&
    typeof value.repositoryId === 'string' && GITHUB_REPOSITORY_ID_PATTERN.test(value.repositoryId) &&
    typeof value.number === 'number' && Number.isSafeInteger(value.number) && value.number > 0
}

/**
 * Checks an optional field.
 *
 * @param value - Field value.
 * @param check - Check of a present value.
 * @returns True when absent or valid.
 */
function optional(value: unknown, check: (value: unknown) => boolean): boolean {
  return value === undefined || check(value)
}

/**
 * Reads the cancellation reason codes of a cancelled transaction.
 *
 * @param error - Thrown error.
 * @returns The codes, or `undefined` for another error.
 */
function readCancellationCodes(error: unknown): (string | undefined)[] | undefined {
  if (
    typeof error !== 'object' || error === null ||
    !('name' in error) || error.name !== 'TransactionCanceledException' ||
    !('CancellationReasons' in error) || !Array.isArray(error.CancellationReasons)
  ) {
    return undefined
  }
  return error.CancellationReasons.map((reason: unknown) =>
    typeof reason === 'object' && reason !== null && 'Code' in reason && typeof reason.Code === 'string' ? reason.Code : undefined)
}

/**
 * Builds the error of a malformed stored row.
 *
 * @returns The error.
 */
function corrupt(): GitHubIntegrationError {
  return new GitHubIntegrationError('unavailable', 'GitHubIntegrationCorrupt', 'GitHub integration data is unavailable.', { retryable: false })
}

/**
 * Maps a storage failure to an `unavailable` error.
 *
 * @param error - Thrown error.
 * @returns Never.
 */
function storageFailure(error: unknown): never {
  if (error instanceof GitHubIntegrationError) throw error
  throw new GitHubIntegrationError('unavailable', 'GitHubIntegrationStorageFailure', 'GitHub integration storage request failed.', { cause: error })
}
