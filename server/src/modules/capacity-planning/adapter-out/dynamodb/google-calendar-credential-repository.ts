import { DeleteCommand, GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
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
   * Reads one member's record, or an empty record.
   *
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

  /** Saves a record with a revision condition. */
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

  /** Deletes a member's record. */
  async delete(workspaceId: string, memberId: string): Promise<void> {
    await this.documentClient.send(new DeleteCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: `${RECORD_PREFIX}${memberId}` },
    }))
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
    (credential !== undefined && !isCredential(credential))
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

/** Checks a stored started connection. */
function isPending(value: unknown): value is PendingGoogleCalendarConnection {
  return isRecord(value) &&
    typeof value.stateDigest === 'string' && /^[0-9a-f]{64}$/u.test(value.stateDigest) &&
    typeof value.codeVerifier === 'string' && value.codeVerifier !== '' &&
    typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt))
}

/** Checks a stored connected account. */
function isCredential(value: unknown): value is GoogleCalendarCredential {
  return isRecord(value) &&
    typeof value.refreshToken === 'string' && value.refreshToken !== '' &&
    typeof value.accountName === 'string' && value.accountName !== '' &&
    typeof value.connectedAt === 'string' && Number.isFinite(Date.parse(value.connectedAt))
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
