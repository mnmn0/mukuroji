import { GetCommand, PutCommand, TransactWriteCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { CapacityPlanningError } from '../../capacity-planning'
import {
  googleCalendarConnectionForbidden,
  googleCalendarRevisionConflict,
  type GoogleCalendarMemberCondition,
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
   * Saves a record when the stored one is still at `expectedRevision`, and, when a member condition
   * is given, only while it holds, in one transaction.
   *
   * @param record - Next record; its `revision` is the revision stored with it, normally one more
   *   than `expectedRevision`.
   * @param expectedRevision - Revision of the stored record this write is based on; zero means no
   *   record is stored yet.
   * @param memberCondition - Condition that the member is still active, checked in the same write.
   * @throws CapacityPlanningError 409 when the stored revision differs; 403 when the member
   * condition no longer holds.
   */
  async save(record: GoogleCalendarCredentialRecord, expectedRevision: number, memberCondition?: GoogleCalendarMemberCondition): Promise<void> {
    const put = {
      TableName: this.tableName,
      Item: { ...record, recordKey: `${RECORD_PREFIX}${record.memberId}` },
      ...(expectedRevision === 0
        ? { ConditionExpression: 'attribute_not_exists(recordKey)' }
        : {
            ConditionExpression: 'revision = :expectedRevision',
            ExpressionAttributeValues: { ':expectedRevision': expectedRevision },
          }),
    }
    if (!memberCondition) {
      try {
        await this.documentClient.send(new PutCommand(put))
      } catch (error) {
        if (isRecord(error) && error.name === 'ConditionalCheckFailedException') throw googleCalendarRevisionConflict()
        throw error
      }
      return
    }
    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: [{ Put: put }, memberCondition] }))
    } catch (error) {
      const codes = readCancellationCodes(error)
      // A lost revision race is reported first: the member check then decides nothing.
      if (codes[0] === 'ConditionalCheckFailed') throw googleCalendarRevisionConflict()
      if (codes[1] === 'ConditionalCheckFailed') throw googleCalendarConnectionForbidden()
      throw error
    }
  }
}

/**
 * Reads the reason codes of a cancelled transaction, by item.
 *
 * @param error - Error thrown by the transaction.
 * @returns The code of each item, `undefined` where none is given; empty for any other error.
 */
function readCancellationCodes(error: unknown): Array<string | undefined> {
  if (!isRecord(error) || error.name !== 'TransactionCanceledException' || !Array.isArray(error.CancellationReasons)) return []
  return error.CancellationReasons.map((reason) => isRecord(reason) && typeof reason.Code === 'string' ? reason.Code : undefined)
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
