import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { CapacityPlanningError } from '../../capacity-planning'
import {
  googleCalendarRevisionConflict,
  type GoogleCalendarCredential,
  type GoogleCalendarCredentialRecord,
  type GoogleCalendarCredentialRepository,
  type PendingGoogleCalendarConnection,
} from '../../google-calendar-connection'

/** Sort key prefix of a member's Google Calendar connection in the capacity planning table. */
const RECORD_PREFIX = 'GOOGLE_CALENDAR#MEMBER#'

/** Members' Google Calendar connections in the capacity planning table, one item per member. */
export class DynamoDbGoogleCalendarCredentialRepository implements GoogleCalendarCredentialRepository {
  /** Capacity planning table name. */
  private readonly tableName: string
  /** Configured DocumentClient. */
  private readonly documentClient: DynamoDBDocumentClient

  /**
   * Creates the store.
   *
   * @param tableName - Capacity planning table.
   * @param documentClient - Configured DocumentClient.
   */
  constructor(tableName: string, documentClient: DynamoDBDocumentClient) {
    this.tableName = tableName
    this.documentClient = documentClient
  }

  /**
   * Reads one member's record with a strongly consistent read.
   *
   * @param workspaceId - Owning Workspace.
   * @param memberId - Workspace member.
   * @returns The stored record, or an empty record at revision zero when none is stored.
   * @throws CapacityPlanningError 500 when the stored item is malformed.
   */
  async get(workspaceId: string, memberId: string): Promise<GoogleCalendarCredentialRecord> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: `${RECORD_PREFIX}${memberId}` },
      ConsistentRead: true,
    }))
    return response.Item ? readRecord(response.Item, workspaceId, memberId) : { workspaceId, memberId, revision: 0 }
  }

  /**
   * Saves a record when the stored one is still at `expectedRevision`.
   *
   * @param record - Next record; its `revision` is the revision stored with it, normally one more
   *   than `expectedRevision`.
   * @param expectedRevision - Revision of the stored record this write is based on; zero means no
   *   record is stored yet.
   * @throws CapacityPlanningError 409 when the stored revision differs.
   */
  async save(record: GoogleCalendarCredentialRecord, expectedRevision: number): Promise<void> {
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: { ...record, recordKey: `${RECORD_PREFIX}${record.memberId}` },
        ...(expectedRevision === 0
          ? { ConditionExpression: 'attribute_not_exists(recordKey)' }
          : {
              ConditionExpression: 'revision = :expectedRevision',
              ExpressionAttributeValues: { ':expectedRevision': expectedRevision },
            }),
      }))
    } catch (error) {
      if (isRecord(error) && error.name === 'ConditionalCheckFailedException') throw googleCalendarRevisionConflict()
      throw error
    }
  }
}

/**
 * Validates a stored item.
 *
 * @param item - Stored item.
 * @param workspaceId - Workspace the key names.
 * @param memberId - Member the key names.
 * @returns The record.
 * @throws CapacityPlanningError 500 when a field is malformed.
 */
function readRecord(item: Record<string, unknown>, workspaceId: string, memberId: string): GoogleCalendarCredentialRecord {
  const { revision, pending, credential } = item
  if (
    item.workspaceId !== workspaceId || item.memberId !== memberId ||
    typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
    (pending !== undefined && !isPending(pending)) ||
    (credential !== undefined && !isCredential(credential, revision))
  ) {
    throw new CapacityPlanningError(500, 'GoogleCalendarConnectionCorrupt', 'The stored Google Calendar connection is malformed.')
  }
  return {
    workspaceId,
    memberId,
    ...(pending === undefined ? {} : { pending }),
    ...(credential === undefined ? {} : { credential }),
    revision,
  }
}

/**
 * Checks a stored started connection.
 *
 * @param value - Stored value.
 * @returns Whether it holds a state digest, an encrypted verifier, and a valid expiry.
 */
function isPending(value: unknown): value is PendingGoogleCalendarConnection {
  return isRecord(value) &&
    typeof value.stateDigest === 'string' && /^[0-9a-f]{64}$/u.test(value.stateDigest) &&
    typeof value.codeVerifier === 'string' && value.codeVerifier !== '' &&
    typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt))
}

/**
 * Checks a stored connected account.
 *
 * @param value - Stored value.
 * @param revision - Revision of the record; the account was saved at it or before.
 * @returns Whether it holds an encrypted token, an account name, a valid connection time, and a
 *   generation no newer than the record.
 */
function isCredential(value: unknown, revision: number): value is GoogleCalendarCredential {
  return isRecord(value) &&
    typeof value.refreshToken === 'string' && value.refreshToken !== '' &&
    typeof value.accountName === 'string' && value.accountName !== '' &&
    typeof value.connectedAt === 'string' && Number.isFinite(Date.parse(value.connectedAt)) &&
    typeof value.generation === 'number' && Number.isSafeInteger(value.generation) &&
    value.generation >= 1 && value.generation <= revision
}

/**
 * Checks for a plain object.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
