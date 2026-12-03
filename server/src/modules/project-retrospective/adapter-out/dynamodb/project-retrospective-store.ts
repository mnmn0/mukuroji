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
import {
  findProjectRetrospectiveSaveReceipt,
  type ProjectRetrospectiveRecord,
  type ProjectRetrospectiveSaveReceipt,
  type ProjectRetrospectiveScope,
  type ProjectRetrospectiveStore as RetrospectiveStore,
  type SaveProjectRetrospectiveStoreInput,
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
    return (await this.getRecord(scope))?.retrospective ?? null
  }

  /**
   * Reads one Project's retrospective and its save receipts with a strongly consistent read.
   *
   * @param scope - Team and Project.
   * @returns The validated record, or `null`.
   */
  async getRecord(scope: ProjectRetrospectiveScope): Promise<ProjectRetrospectiveRecord | null> {
    const response = await this.client.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId: scope.workspaceId, recordKey: recordKey(scope) },
      ConsistentRead: true,
    })).catch(readFailure)
    return response.Item
      ? { retrospective: parseStoredRow(response.Item, scope), saveReceipts: parseSaveReceipts(response.Item) }
      : null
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
      })).catch(readFailure)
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
    const transactionSize = 1 + input.callerAuthorization.length + (audit ? 1 : 0)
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
                saveReceipts: input.saveReceipts,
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
      const codes = readCancellationCodes(error)
      // Only a failed row condition with every caller fence confirmed may turn into an earlier
      // success: a concurrent attempt of this same request may have taken the revision first.
      // That attempt also wrote the audit event of the same request, so its condition may fail too.
      const fences = codes?.slice(1, audit ? -1 : undefined)
      const auditCode = audit ? codes?.at(-1) : 'None'
      if (
        codes?.length === transactionSize &&
        codes[0] === 'ConditionalCheckFailed' &&
        fences?.every((code) => code === 'None') &&
        (auditCode === 'None' || auditCode === 'ConditionalCheckFailed')
      ) {
        // A failed read is reported as it is, so a throttled read never turns into a false 409.
        const current = await this.getRecord(input)
        if (current && findProjectRetrospectiveSaveReceipt(current.saveReceipts, input.saveKey, input.saveReceipt) === 'applied') {
          return current.retrospective
        }
      }
      storageFailure(error, transactionSize)
    }
    return input.next
  }
}

/** Keeps retrospectives in memory for tests and local runs without DynamoDB. */
export class InMemoryProjectRetrospectiveStore implements ProjectRetrospectiveStore {
  /** Stored records by Workspace and record key. */
  private readonly rows = new Map<string, ProjectRetrospectiveRecord>()

  /**
   * Reads one Project's retrospective.
   *
   * @param scope - Team and Project.
   * @returns The retrospective, or `null`.
   */
  async get(scope: ProjectRetrospectiveScope): Promise<ProjectRetrospective | null> {
    return this.rows.get(memoryKey(scope))?.retrospective ?? null
  }

  /**
   * Reads one Project's retrospective with its save receipts.
   *
   * @param scope - Team and Project.
   * @returns The record, or `null`.
   */
  async getRecord(scope: ProjectRetrospectiveScope): Promise<ProjectRetrospectiveRecord | null> {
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
    return [...this.rows.entries()].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value.retrospective)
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
    if ((current?.retrospective.revision ?? 0) !== (input.previous?.revision ?? 0)) {
      if (current && findProjectRetrospectiveSaveReceipt(current.saveReceipts, input.saveKey, input.saveReceipt) === 'applied') {
        return current.retrospective
      }
      throw new ProjectDataError(409, 'ProjectRetrospectiveConflict', 'The retrospective changed. Reload and try again.')
    }
    this.rows.set(memoryKey(input), { retrospective: input.next, saveReceipts: [...input.saveReceipts] })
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
 * Reads the save receipts kept with a stored row.
 *
 * @param row - Stored row.
 * @returns The receipts, oldest first.
 * @throws ProjectDataError 502 when they are missing or broken.
 */
function parseSaveReceipts(row: Record<string, unknown>): ProjectRetrospectiveSaveReceipt[] {
  const value = row.saveReceipts
  if (!Array.isArray(value)) throw corruptRetrospective()
  return value.map((item: unknown) => {
    if (
      typeof item !== 'object' || item === null ||
      !('saveKey' in item) || typeof item.saveKey !== 'string' ||
      !('receipt' in item) || typeof item.receipt !== 'string'
    ) {
      throw corruptRetrospective()
    }
    return { saveKey: item.saveKey, receipt: item.receipt }
  })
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

/** DynamoDB cancellation codes that mean the request may succeed if retried. */
const TRANSIENT_CANCELLATION_CODES = ['TransactionConflict', 'ProvisionedThroughputExceeded', 'ThrottlingError']

/** SDK error names that mean the request may succeed if retried. */
const TRANSIENT_ERROR_NAMES = [
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
  'InternalServerError',
  'TransactionInProgressException',
  'TimeoutError',
]

/**
 * Reads the cancellation reason codes of a cancelled transaction.
 *
 * @param error - Thrown SDK error.
 * @returns The codes in transaction order, or `undefined` for any other error.
 */
function readCancellationCodes(error: unknown): (string | undefined)[] | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('name' in error) ||
    error.name !== 'TransactionCanceledException' ||
    !('CancellationReasons' in error) ||
    !Array.isArray(error.CancellationReasons)
  ) {
    return undefined
  }
  return error.CancellationReasons.map((reason: unknown) =>
    typeof reason === 'object' && reason !== null && 'Code' in reason ? String(reason.Code) : undefined)
}

/**
 * Maps a failed save to a Project data error. A transaction cancelled only by failed conditions
 * (the revision or a caller fence) is a conflict; one cancelled by throttling or a competing
 * transaction is retryable; anything else is a storage failure.
 *
 * @param error - Thrown SDK error.
 * @param transactionSize - Number of items in the transaction.
 * @returns Never; always throws.
 */
function storageFailure(error: unknown, transactionSize: number): never {
  const codes = readCancellationCodes(error)
  if (codes && codes.length === transactionSize) {
    /**
     * Tells whether a transact item failed its condition or was not the cause.
     *
     * @param code - Cancellation code of one transact item.
     * @returns Whether the code is `None` or `ConditionalCheckFailed`.
     */
    const isConditionOrNone = (code: string | undefined) => code === 'None' || code === 'ConditionalCheckFailed'
    /**
     * Tells whether a transact item was cancelled for a reason a retry can clear.
     *
     * @param code - Cancellation code of one transact item.
     * @returns Whether the code is one of the transient cancellation codes.
     */
    const isTransient = (code: string | undefined) => code !== undefined && TRANSIENT_CANCELLATION_CODES.includes(code)
    if (codes.includes('ConditionalCheckFailed') && codes.every(isConditionOrNone)) {
      throw new ProjectDataError(409, 'ProjectRetrospectiveConflict', 'The retrospective or your permissions changed. Reload and try again.')
    }
    if (codes.some(isTransient) && codes.every((code) => isConditionOrNone(code) || isTransient(code))) {
      throw retryableFailure()
    }
  }
  const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined
  if (typeof name === 'string' && TRANSIENT_ERROR_NAMES.includes(name)) throw retryableFailure()
  throw new ProjectDataError(502, 'ProjectRetrospectiveStorageFailure', 'Retrospective storage request failed.')
}

/**
 * Classifies a failed read the way {@link storageFailure} classifies a failed write.
 *
 * @param error - Error thrown by the DynamoDB client.
 * @returns Never; always throws a {@link ProjectDataError}.
 */
function readFailure(error: unknown): never {
  if (error instanceof ProjectDataError) throw error
  const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined
  if (typeof name === 'string' && TRANSIENT_ERROR_NAMES.includes(name)) throw retryableFailure()
  throw new ProjectDataError(502, 'ProjectRetrospectiveStorageFailure', 'Retrospective storage request failed.')
}

/**
 * Creates the error for a storage failure that may succeed when retried.
 *
 * @returns The error.
 */
function retryableFailure() {
  return new ProjectDataError(503, 'ProjectRetrospectiveRetryable', 'Retrospective storage is temporarily unavailable.')
}

/**
 * Builds the error for a stored retrospective that does not parse.
 *
 * @returns The error.
 */
function corruptRetrospective() {
  return new ProjectDataError(502, 'ProjectRetrospectiveStorageFailure', 'A stored retrospective is broken.')
}
