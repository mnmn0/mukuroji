import { GetCommand, PutCommand, TransactWriteCommand, type DynamoDBDocumentClient, type TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'
import { CapacityPlanningError } from '../../capacity-planning'
import { calendarTimeOffRevisionConflict, memberTimeOffPut } from '../../member-time-off'
import {
  googleCalendarConnectionForbidden,
  googleCalendarRevisionConflict,
  googleCalendarTransactionConflict,
  type GoogleCalendarCredentialSaveOptions,
  type GoogleCalendarCredential,
  type GoogleCalendarCredentialRecord,
  type GoogleCalendarCredentialRepository,
  type PendingGoogleCalendarConnection,
} from '../../google-calendar-connection'

/** A condition check item of a DynamoDB transaction. */
type ConditionCheckItem = {
  /** The check itself. */
  ConditionCheck: NonNullable<NonNullable<TransactWriteCommandInput['TransactItems']>[number]['ConditionCheck']>
}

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
   * or a time-off write is given, only while the condition holds and together with the time-off
   * record, in one transaction.
   *
   * @param record - Next record; its `revision` is the revision stored with it, normally one more
   *   than `expectedRevision`.
   * @param expectedRevision - Revision of the stored record this write is based on; zero means no
   *   record is stored yet.
   * @param options - Condition that the member is still active, whose check must be a DynamoDB
   *   condition check item, and the time-off record, saved in the same table and transaction.
   * @throws CapacityPlanningError 409 when the stored revision differs; 409
   * `CalendarTimeOffRevisionConflict` when the time-off record changed; 403 when the member
   * condition no longer holds; 409 `GoogleCalendarTransactionConflict` when another transaction was
   * writing the same items.
   * @throws Error when the member condition is not a DynamoDB condition check.
   */
  async save(record: GoogleCalendarCredentialRecord, expectedRevision: number, options: GoogleCalendarCredentialSaveOptions = {}): Promise<void> {
    const { memberCondition, timeOff } = options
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
    if (!memberCondition && !timeOff) {
      try {
        await this.documentClient.send(new PutCommand(put))
      } catch (error) {
        if (isRecord(error) && error.name === 'ConditionalCheckFailedException') throw googleCalendarRevisionConflict()
        // The item was part of another transaction still being written; nothing was written.
        if (isRecord(error) && error.name === 'TransactionConflictException') throw googleCalendarTransactionConflict()
        throw error
      }
      return
    }
    const check = memberCondition?.check
    if (memberCondition && !isConditionCheckItem(check)) throw new Error('The member condition is not a DynamoDB condition check.')
    const items: NonNullable<TransactWriteCommandInput['TransactItems']> = [{ Put: put }]
    if (timeOff) items.push({ Put: memberTimeOffPut(this.tableName, timeOff) })
    const memberIndex = items.length
    if (isConditionCheckItem(check)) items.push({ ConditionCheck: check.ConditionCheck })
    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: items }))
    } catch (error) {
      const codes = readCancellationCodes(error)
      // A lost revision race is reported first: the other checks then decide nothing.
      if (codes[0] === 'ConditionalCheckFailed') throw googleCalendarRevisionConflict()
      if (timeOff && codes[1] === 'ConditionalCheckFailed') throw calendarTimeOffRevisionConflict()
      if (memberCondition && codes[memberIndex] === 'ConditionalCheckFailed') throw googleCalendarConnectionForbidden()
      // Another transaction was writing the same items; nothing was written, and the write can be
      // built again from the records and retried.
      if (codes.includes('TransactionConflict')) throw googleCalendarTransactionConflict()
      throw error
    }
  }
}

/**
 * Checks that a member condition is a DynamoDB condition check item.
 *
 * @param value - Store-specific check of the member condition.
 * @returns Whether it names a table, a key, and a condition expression.
 */
function isConditionCheckItem(value: unknown): value is ConditionCheckItem {
  if (!isRecord(value) || !isRecord(value.ConditionCheck)) return false
  const check = value.ConditionCheck
  return typeof check.TableName === 'string' && isRecord(check.Key) && typeof check.ConditionExpression === 'string'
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
  const { revision, pending, credential, disconnected } = item
  if (
    item.workspaceId !== workspaceId || item.memberId !== memberId ||
    typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
    (pending !== undefined && !isPending(pending)) ||
    (disconnected !== undefined && (disconnected !== true || credential !== undefined || pending !== undefined)) ||
    (credential !== undefined && !isCredential(credential, revision))
  ) {
    throw new CapacityPlanningError(500, 'GoogleCalendarConnectionCorrupt', 'The stored Google Calendar connection is malformed.')
  }
  return {
    workspaceId,
    memberId,
    ...(pending === undefined ? {} : { pending }),
    ...(credential === undefined ? {} : { credential }),
    ...(disconnected === true ? { disconnected } : {}),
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
