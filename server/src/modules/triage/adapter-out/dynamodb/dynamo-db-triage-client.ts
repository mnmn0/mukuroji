import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  type DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import {
  TRIAGE_BULK_ACTION_LIMIT,
  TRIAGE_CONFIGURATION_SCHEMA_VERSION,
  TRIAGE_ENTRY_SCHEMA_VERSION,
  DEFAULT_WORK_ITEM_TYPE_ID,
  type CreateManualTriageEntryInput,
  type CreateWebhookTriageEntryInput,
  type TriageActionInput,
  type TriageBulkActionInput,
  type TriageBulkActionResult,
  type TriageBulkOperation,
  type TriageBulkTarget,
  type TriageConfiguration,
  type TriageEntry,
  type TriageEntryEvent,
  type TriageEntryListInput,
  type TriageEntryPage,
  type TriageMutationReceipt,
  type TriageQueueSlaFilter,
  type TriageOwnerRotation,
  type TriageOwnerStrategy,
  type TriagePermission,
  type TriageRoutingRule,
  type TriageSlaPolicy,
  type TriageSourceKind,
  type TriageWorkItemReference,
  type TriageWorkItemSourcePage,
  type UpdateTriageCustomerAssociationInput,
  type UpdateTriageConfigurationInput,
} from '@mukuroji/contracts'
import {
  getConfiguredAuditRetentionDays,
  getConfiguredAuditTableName,
  getConfiguredDynamoDbEndpoint,
  type MutationAuditContext,
} from '../../../audit'
import {
  createTriageCapabilities,
  evaluateTriageAdmission,
  projectTriageEntryForResponse,
  redactExpiredTriageEntry,
  TriageError,
  type TriageSourceActivity,
} from '../../domain/triage-entry'
import {
  createTriageBulkTargetIdempotencyKey,
  createTriageInputFingerprint,
  type TriageCustomerAssociationOperation,
} from '../../triage'
import type {
  CreateAgentRunTriageEntryInput,
  ResolveTriageWorkItemAction,
  TriageActor,
  TriageWebhookEndpointReference,
  TriageWebhookAdmissionOptions,
  TriageAuditContextFactory,
  TriageAuthorizationConditionChecks,
  TriageCustomerAssociationAuthorizationFactory,
  TriageClient,
  TriageIdempotency,
} from '../../triage'
import {
  createTriageAcceptanceTransactionItems,
  createTriageActionTransactionItems,
  createTriageCustomerAssociationTransactionItems,
  createTriageConfigurationRevisionConditionCheck,
  createTriageEntryKey,
  createTriageEntryTransactionItems,
  createTriageOperationReceiptTransactionPut,
  createTriageReceiptKey,
  createTriageSourceActivityTransactionItems,
  createTriageSourceClaimKey,
  createTriageWorkItemSourcePrefix,
  createWorkspaceScopeKey,
  decodeTriageEntryRow,
  DEFAULT_TRIAGE_WAKE_SHARD_COUNT,
  type TriageTransactionContribution,
  type TriageTransactionItem,
  type TriageTransactionItems,
} from './triage-transactions'
import type { TriageAuditOutboxConfiguration } from './triage-audit-events'
import { loadServerConfig } from '../../../../infrastructure/config/server-config'
import { createDynamoDbSdkClient, wrapDynamoDbDocumentClient } from '../../../../infrastructure/aws/dynamodb-client'

/** Default Team queue GSI name. */
export const TRIAGE_TEAM_QUEUE_INDEX_NAME = 'triage-team-queue-index'

/** Default owner queue GSI name. */
export const TRIAGE_OWNER_QUEUE_INDEX_NAME = 'triage-owner-queue-index'

/** Maximum number of GSI pages inspected to fill one filtered queue page. */
const TRIAGE_QUEUE_QUERY_PAGE_LIMIT = 20

/** Maximum number of canonical queue rows read concurrently per GSI page. */
const TRIAGE_CANONICAL_READ_CONCURRENCY = 16

/** Reads the current canonical fields used by Triage queue projections. */
export type TriageCanonicalWorkItemReader = (
  workspaceId: string,
  teamId: string,
  workItemId: string,
) => Promise<Pick<TriageWorkItemReference, 'projectId' | 'workItemTypeId'> | undefined>

/** DynamoDB adapter construction options. */
export type DynamoDbTriageClientOptions = {
  /** Request Intake table name. */
  tableName?: string
  /** Required Team queue GSI name. */
  teamIndexName?: string
  /** Required owner queue GSI name. */
  ownerIndexName?: string
  /** Immutable audit event outbox table name. */
  auditTableName?: string
  /** Number of days Triage audit events remain queryable. */
  auditRetentionDays?: number
  /** Caller-owned DocumentClient. */
  documentClient?: DynamoDBDocumentClient
  /** Low-level client used when no DocumentClient is supplied. */
  dynamoDbClient?: DynamoDBClient
  /** Customer table whose operation marker fences Customer associations. */
  customerTableName?: string
  /** Number of deterministic sparse wake partitions. */
  wakeShardCount?: number
  /** Secret authenticating scope-bound pagination cursors. */
  cursorSecret?: string
  /** Work Item orchestration callback for accept and duplicate actions. */
  resolveWorkItemAction?: ResolveTriageWorkItemAction
  /** Canonical Work Item reader used to refresh accepted and duplicate projections. */
  readCanonicalWorkItem?: TriageCanonicalWorkItemReader
  /** Live Project/member validation applied to every admission evaluation attempt. */
  validateAdmission?: TriageAdmissionValidator
  /** Commit-time guards for every persisted Team configuration reference. */
  validateConfigurationReferences?: TriageConfigurationReferenceValidator
  /** Commit-time guards for every assigned Project and Workspace owner reference. */
  validateActionReferences?: TriageActionReferenceValidator
  /** Test-replaceable clock. */
  now?: () => Date
  /** Test-replaceable entry ID generator. */
  id?: () => string
}

/** Admission contribution composed into a source-owned transaction. */
export type TriageAdmissionTransactionContribution = {
  /** Entry after current Team routing and service configuration is applied. */
  entry: TriageEntry
  /** Configuration revision used for the admission evaluation, when available. */
  configurationRevision?: number
  /** Configuration guard or reservation followed by validated live-reference conditions. */
  transactItems: TriageTransactionItems
  /** Relative item indexes whose conditional races require fresh live validation. */
  retryableConflictItemIndexes?: number[]
}

/** Live-reference guards contributed by one admission validation snapshot. */
export type TriageAdmissionValidationContribution = {
  /** Directory and membership conditions joined to the source-owned transaction. */
  transactItems: TriageTransactionItems
}

/** Validates the final entry references derived from one current configuration snapshot.
 *
 * @param entry Entry after routing, ownership, SLA, and retention evaluation.
 * @param configuration Configuration snapshot used for that evaluation.
 * @returns Transaction guards binding every validated live reference to commit time.
 */
export type TriageAdmissionValidator = (
  entry: TriageEntry,
  configuration: TriageConfiguration,
) => Promise<TriageAdmissionValidationContribution>

/** Builds commit-time guards for references selected by a Team configuration update.
 *
 * @param workspaceId Owning Workspace identifier.
 * @param teamId Configured Team identifier.
 * @param input Strictly validated replacement configuration.
 * @returns Directory and membership conditions joined to the configuration transaction.
 */
export type TriageConfigurationReferenceValidator = (
  workspaceId: string,
  teamId: string,
  input: UpdateTriageConfigurationInput,
) => Promise<TriageAdmissionValidationContribution>

/** Builds commit-time guards for references selected by a non-Work-Item action.
 *
 * @param workspaceId Owning Workspace identifier.
 * @param teamId Target Team identifier.
 * @param entry Strongly read current entry.
 * @param action Validated non-Work-Item transition.
 * @param actorId Authenticated actor whose direct Project access may authorize the action.
 * @returns Directory and membership conditions joined to the action transaction.
 */
export type TriageActionReferenceValidator = (
  workspaceId: string,
  teamId: string,
  entry: TriageEntry,
  action: Exclude<TriageActionInput, { action: 'accept' | 'duplicate' }>,
  actorId?: string,
) => Promise<TriageAdmissionValidationContribution>

/** A source claim returned after a uniqueness conflict. */
type StoredTriageSourceClaim = {
  /** Owning Workspace ID. */
  workspaceId: string
  /** Existing canonical entry ID. */
  entryId: string
  /** Fingerprint of the immutable initial payload. */
  inputFingerprint: string
}

/** A decoded replay receipt. */
type StoredTriageReceipt = {
  /** Workspace owning the original operation. */
  workspaceId: string
  /** Fingerprint of the original semantic input. */
  inputFingerprint: string
  /** Canonical entry affected by the original operation. */
  entryId: string
  /** Entry revision committed by the original operation. */
  resultRevision: number
}

/** A decoded replay receipt for one Team configuration replacement. */
type StoredTriageConfigurationReceipt = {
  /** Workspace owning the original settings mutation. */
  workspaceId: string
  /** Team whose settings were replaced. */
  teamId: string
  /** Fingerprint of the original semantic settings input. */
  inputFingerprint: string
  /** Exact configuration snapshot committed with the receipt. */
  configuration: TriageConfiguration
}

/** Encrypted pagination payload. */
type TriageCursorPayload = {
  /** Scope fingerprint binding Workspace, Team, filters, and index. */
  scope: string
  /** Index or primary-query identity. */
  index: string
  /** DynamoDB ExclusiveStartKey. */
  key: Record<string, unknown>
}

/** Queue query execution result. */
type QueueQueryResult = {
  /** Strongly read and filtered entries. */
  entries: TriageEntry[]
  /** Last evaluated DynamoDB key. */
  lastEvaluatedKey?: Record<string, unknown>
}

/** DynamoDB-backed triage application client using the Request Intake table. */
export class DynamoDbTriageClient implements TriageClient {
  /** Request Intake table name. */
  private readonly tableName: string

  /** Required Team queue GSI name. */
  private readonly teamIndexName: string

  /** Required owner queue GSI name. */
  private readonly ownerIndexName: string

  /** Immutable assignment audit outbox configuration. */
  private readonly audit: TriageAuditOutboxConfiguration

  /** Request Intake DocumentClient. */
  private readonly documentClient: DynamoDBDocumentClient

  /** Optional Customer table used for cross-store operation conditions. */
  private readonly customerTableName?: string

  /** Number of deterministic sparse wake partitions. */
  private readonly wakeShardCount: number

  /** AES key derived from the secret used for scope-bound pagination cursors. */
  private readonly cursorKey: Buffer

  /** Optional Work Item action resolver supplied by composition. */
  private readonly resolveWorkItemAction?: ResolveTriageWorkItemAction

  /** Optional canonical Work Item reader used to refresh Triage projections. */
  private readonly readCanonicalWorkItem?: TriageCanonicalWorkItemReader

  /** Optional live reference validator invoked for every admission attempt. */
  private readonly validateAdmission?: TriageAdmissionValidator

  /** Optional commit-time validator for persisted configuration references. */
  private readonly validateConfigurationReferences?: TriageConfigurationReferenceValidator

  /** Optional commit-time validator for assignment references. */
  private readonly validateActionReferences?: TriageActionReferenceValidator

  /** Test-replaceable clock. */
  private readonly now: () => Date

  /** Test-replaceable ID generator. */
  private readonly id: () => string

  /** Creates a DynamoDB triage client.
   *
   * @param options Persistence, orchestration, and deterministic test options.
   */
  constructor(options: DynamoDbTriageClientOptions = {}) {
    const environment = loadServerConfig().environment
    const endpoint = getConfiguredDynamoDbEndpoint()
    // An injected DocumentClient needs no low-level client, so none is built for it.
    this.documentClient = options.documentClient ?? wrapDynamoDbDocumentClient(
      options.dynamoDbClient ?? createDynamoDbSdkClient({
        region: environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION ?? 'us-east-1',
        ...(endpoint
          ? {
              endpoint,
              credentials: {
                accessKeyId: environment.AWS_ACCESS_KEY_ID ?? 'test',
                secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? 'test',
              },
            }
          : {}),
      }),
      { marshallOptions: { removeUndefinedValues: true } },
    )
    const configuredCustomerTableName = options.customerTableName?.trim() ?? readEnvironment('CUSTOMERS_TABLE_NAME')
    this.customerTableName = configuredCustomerTableName
      ? requireText(configuredCustomerTableName, 'Customer table name', 1_000)
      : undefined
    this.tableName = requireText(
      options.tableName ?? readEnvironment('REQUEST_INTAKE_TABLE_NAME') ?? 'mukuroji-request-intake-local',
      'Request Intake table name',
      1_000,
    )
    this.teamIndexName = requireText(
      options.teamIndexName ?? readEnvironment('TRIAGE_TEAM_QUEUE_INDEX_NAME') ??
        TRIAGE_TEAM_QUEUE_INDEX_NAME,
      'Triage Team index name',
      255,
    )
    this.ownerIndexName = requireText(
      options.ownerIndexName ?? readEnvironment('TRIAGE_OWNER_QUEUE_INDEX_NAME') ??
        TRIAGE_OWNER_QUEUE_INDEX_NAME,
      'Triage owner index name',
      255,
    )
    this.audit = {
      tableName: requireText(
        options.auditTableName ?? getConfiguredAuditTableName() ?? 'mukuroji-audit-events',
        'Audit event table name',
        1_000,
      ),
      retentionDays: requirePositiveInteger(
        options.auditRetentionDays ?? getConfiguredAuditRetentionDays(),
        'Audit retention days',
        36_500,
      ),
    }
    this.wakeShardCount = requirePositiveInteger(
      options.wakeShardCount ?? Number(readEnvironment('TRIAGE_WAKE_SHARD_COUNT') ??
        DEFAULT_TRIAGE_WAKE_SHARD_COUNT),
      'Triage wake shard count',
      128,
    )
    const cursorSecret = requireText(
      options.cursorSecret ?? readEnvironment('TRIAGE_CURSOR_SECRET') ??
        readEnvironment('REQUEST_TOKEN_HASH_SECRET') ?? 'local-triage-cursor-secret',
      'Triage cursor secret',
      4_096,
    )
    this.cursorKey = createHash('sha256').update(cursorSecret).digest()
    this.resolveWorkItemAction = options.resolveWorkItemAction
    this.readCanonicalWorkItem = options.readCanonicalWorkItem
    this.validateAdmission = options.validateAdmission
    this.validateConfigurationReferences = options.validateConfigurationReferences
    this.validateActionReferences = options.validateActionReferences
    this.now = options.now ?? (() => new Date())
    this.id = options.id ?? (() => `triage_${randomUUID().replaceAll('-', '')}`)
  }

  /** Lists a Team queue through sparse deadline-ordered queue indexes.
   *
   * Owner-filtered queues read the owner queue index and all other queues read the Team
   * queue index. Cursors are authenticated against that index and the filter scope before
   * DynamoDB is read.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The Team queue ID.
   * @param input Validated filters, limit, and opaque cursor.
   * @returns A permission-projectable page and the current safe bulk-action policy.
   */
  async listEntries(
    workspaceId: string,
    teamId: string,
    input: TriageEntryListInput = {},
  ): Promise<TriageEntryPage> {
    requireWorkspaceId(workspaceId)
    requireIdentifier(teamId, 'Team ID')
    const limit = requirePositiveInteger(input.limit ?? 50, 'Triage queue limit', 100)
    const owner = input.ownerUserId === 'unowned'
      ? 'UNOWNED'
      : input.ownerUserId?.trim().toLowerCase()
    const indexKind = owner === undefined ? 'team' : 'owner'
    const indexName = indexKind === 'owner' ? this.ownerIndexName : this.teamIndexName
    const cursorScope = createQueueCursorScope(workspaceId, teamId, input, indexKind)
    const startKey = input.cursor === undefined
      ? undefined
      : this.decodeCursor(input.cursor, cursorScope, indexName).key
    const configuration = await this.getConfiguration(workspaceId, teamId)
    const result = await this.queryQueue(
      workspaceId,
      teamId,
      input,
      limit,
      indexKind,
      owner,
      startKey,
    )
    return {
      allowedBulkActions: [...configuration.allowedBulkActions],
      entries: result.entries,
      ...(result.lastEvaluatedKey
        ? { nextCursor: this.encodeCursor(cursorScope, indexName, result.lastEvaluatedKey) }
        : {}),
    }
  }

  /** Strongly reads one Team entry.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The expected Team ID.
   * @param entryId The entry ID.
   * @returns The permission-safe canonical entry projection.
   */
  async getEntry(workspaceId: string, teamId: string, entryId: string): Promise<TriageEntry> {
    return projectTriageEntryForResponse(
      await this.getEntryForMutation(workspaceId, teamId, entryId),
      this.now().toISOString(),
    )
  }

  /** Strongly reads the canonical stored entry for trusted application composition.
   *
   * This method must never be returned directly from an HTTP adapter; callers must apply
   * `projectTriageEntryForResponse` before exposing the result.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The expected Team ID.
   * @param entryId The entry ID.
   * @returns The canonical stored entry used to build conditional transactions.
   */
  async getEntryForMutation(
    workspaceId: string,
    teamId: string,
    entryId: string,
  ): Promise<TriageEntry> {
    const storedEntry = await this.readStoredEntry(workspaceId, entryId)
    if (storedEntry.teamId !== teamId) {
      throw new TriageError(404, 'TriageEntryNotFound', 'The triage entry was not found.')
    }
    const entry = await this.refreshCanonicalWorkItem(storedEntry)
    return redactExpiredTriageEntry(entry, this.now().toISOString())
  }

  /** Refreshes the canonical Work Item fields copied into an accepted Triage entry. */
  private async refreshCanonicalWorkItem(entry: TriageEntry): Promise<TriageEntry> {
    if (!entry.canonicalWorkItem || !this.readCanonicalWorkItem) return entry
    const current = await this.readCanonicalWorkItem(
      entry.workspaceId,
      entry.canonicalWorkItem.teamId,
      entry.canonicalWorkItem.workItemId,
    )
    if (!current) {
      const withoutCanonicalWorkItem = { ...entry }
      delete withoutCanonicalWorkItem.canonicalWorkItem
      return withoutCanonicalWorkItem
    }
    return mergeCanonicalWorkItemProjection(entry, current)
  }

  /** Looks up an existing fingerprint-bound action receipt.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The Team route scope that must own the receipt entry.
   * @param entryId The entry whose action may have committed.
   * @param idempotency The original key and semantic fingerprint.
   * @returns The current permission-safe result, or undefined before the first commit.
   */
  async getActionReceipt(
    workspaceId: string,
    teamId: string,
    entryId: string,
    idempotency: TriageIdempotency,
  ): Promise<TriageMutationReceipt | undefined> {
    return await this.readReceipt(workspaceId, entryId, 'action', idempotency, teamId)
  }

  /** Associates a Triage Entry with a Customer graph under an optimistic revision fence.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The expected Team ID.
   * @param entryId The target Triage Entry identifier.
   * @param actor The authenticated mutation actor.
   * @param input The customer association and expected revision.
   * @param authorizationConditionChecks Live Team, Project, and actor fences joined to the transaction.
   * @param customerOperation Durable Customer operation that owns a cleanup or repoint mutation.
   * @returns The updated permission-safe Triage Entry.
   */
  async associateCustomer(
    workspaceId: string,
    teamId: string,
    entryId: string,
    actor: TriageActor,
    input: UpdateTriageCustomerAssociationInput,
    authorizationConditionChecks?: TriageAuthorizationConditionChecks,
    customerOperation?: TriageCustomerAssociationOperation,
  ): Promise<TriageEntry> {
    requireUserId(actor.id, 'Triage actor ID')
    const current = await this.getEntryForMutation(workspaceId, teamId, entryId)
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new TriageError(400, 'InvalidTriageInput', 'Triage revision is invalid.')
    }
    if (current.revision !== input.expectedRevision) {
      throw new TriageError(409, 'TriageRevisionConflict', 'The triage entry changed.')
    }
    const now = this.now().toISOString()
    const nextCustomerId = input.customerId === null
      ? undefined
      : input.customerId ?? current.customerId
    const customerChanged = nextCustomerId !== current.customerId
    const nextContactId = input.contactId === null
      ? undefined
      : input.contactId ?? (customerChanged ? undefined : current.contactId)
    const nextCustomerRequestId = input.customerRequestId === null
      ? undefined
      : input.customerRequestId ?? (customerChanged ? undefined : current.customerRequestId)
    if (
      nextCustomerId === current.customerId &&
      nextContactId === current.contactId &&
      nextCustomerRequestId === current.customerRequestId
    ) return projectTriageEntryForResponse(current, now)
    const associationEvent: TriageEntryEvent = {
      id: this.id(),
      type: 'customer-associated',
      actorId: actor.id,
      summary: 'Customer association updated.',
      createdAt: now,
    }
    const next: TriageEntry = {
      ...current,
      ...(nextCustomerId === undefined ? { customerId: undefined } : { customerId: nextCustomerId }),
      ...(nextContactId === undefined ? { contactId: undefined } : { contactId: nextContactId }),
      ...(nextCustomerRequestId === undefined ? { customerRequestId: undefined } : { customerRequestId: nextCustomerRequestId }),
      events: [...current.events, associationEvent].slice(-50),
      revision: current.revision + 1,
      updatedAt: now,
    }
    validateTriageCustomerAssociation(next)
    const customerOperationConditionCheck = this.createCustomerOperationConditionCheck(
      workspaceId,
      nextCustomerId,
      customerOperation,
    )
    const customerAssociationConditionChecks = this.createCustomerAssociationConditionChecks(
      workspaceId,
      customerOperation === undefined ? next : current,
      customerOperation,
    )
    const combinedAuthorizationConditionChecks = [
      ...(authorizationConditionChecks ?? []),
      ...customerAssociationConditionChecks,
    ]
    const transactItems = createTriageCustomerAssociationTransactionItems({
      tableName: this.tableName,
      current,
      next,
      event: associationEvent,
      authorizationConditionChecks: combinedAuthorizationConditionChecks,
      customerOperationConditionCheck,
    })
    if (transactItems.length > 100) {
      throw new TriageError(409, 'TriageTransactionTooLarge', 'The Customer association is too large.')
    }
    const customerOperationIndex = customerOperationConditionCheck
      ? combinedAuthorizationConditionChecks.length
      : undefined
    const triageEntryRevisionIndex = findTriageEntryRevisionConditionIndex(
      transactItems,
      this.tableName,
      workspaceId,
      entryId,
    )
    if (triageEntryRevisionIndex === undefined) {
      throw new TriageError(
        500,
        'TriageAssociationTransactionInvalid',
        'The Triage association transaction is missing its revision fence.',
      )
    }
    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactItems }))
    } catch (error) {
      const conditionalFailureIndexes = readConditionalFailureIndexes(error)
      if (conditionalFailureIndexes === undefined) throw error
      const knownFailureCategories = new Set(
        conditionalFailureIndexes.map((itemIndex) =>
          classifyTriageAssociationConditionFailure(
            itemIndex,
            authorizationConditionChecks?.length ?? 0,
            customerAssociationConditionChecks.length,
            customerOperationIndex,
            triageEntryRevisionIndex,
          )
        ),
      )
      knownFailureCategories.delete(undefined)
      const hasUnknownFailure = conditionalFailureIndexes.some((itemIndex) =>
        classifyTriageAssociationConditionFailure(
          itemIndex,
          authorizationConditionChecks?.length ?? 0,
          customerAssociationConditionChecks.length,
          customerOperationIndex,
          triageEntryRevisionIndex,
        ) === undefined
      )
      if (!hasUnknownFailure && knownFailureCategories.size === 1 && knownFailureCategories.has('revision')) {
        throw new TriageError(409, 'TriageRevisionConflict', 'The triage entry changed.', {
          cause: error,
        })
      }
      if (!hasUnknownFailure && knownFailureCategories.size === 1 && knownFailureCategories.has('authorization')) {
        throw new TriageError(
          409,
          'TriageAuthorizationChanged',
          'Triage authorization changed during the association.',
          { cause: error },
        )
      }
      if (!hasUnknownFailure && knownFailureCategories.size === 1 && knownFailureCategories.has('customer-operation')) {
        throw new TriageError(
          409,
          'TriageCustomerOperationConflict',
          'The Customer operation changed during the association.',
          { cause: error },
        )
      }
      if (!hasUnknownFailure && knownFailureCategories.size === 1 && knownFailureCategories.has('customer-graph')) {
        throw new TriageError(
          409,
          'TriageCustomerAssociationConflict',
          'The Customer association changed during the mutation.',
          { cause: error },
        )
      }
      if (isConditionalConflict(error)) {
        throw new TriageError(
          409,
          'TriageAssociationConflict',
          'The Customer association transaction could not be applied safely.',
          { cause: error },
        )
      }
      throw error
    }
    return projectTriageEntryForResponse(next, now)
  }

  /** Lists every Triage Entry currently associated with a Customer.
   *
   * @param workspaceId The owning Workspace ID.
   * @param customerId The Customer whose reverse links should be listed.
   * @returns The currently associated Triage Entries.
   */
  async listCustomerAssociations(workspaceId: string, customerId: string): Promise<TriageEntry[]> {
    requireWorkspaceId(workspaceId)
    requireIdentifier(customerId, 'Customer ID')
    const entries: TriageEntry[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'scopeKey = :scopeKey AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: {
          ':scopeKey': createWorkspaceScopeKey(workspaceId),
          ':prefix': 'TRIAGE#',
        },
        ConsistentRead: true,
        Limit: 100,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const item of response.Items ?? []) {
        const key = readPrimaryKey(item)
        if (!key) {
          throw new TriageError(
            503,
            'TriagePersistenceCorrupt',
            'A Triage Entry row has an invalid primary key.',
          )
        }
        const entry = decodeTriageEntryRow(item, key)
        if (!entry) {
          throw new TriageError(
            503,
            'TriagePersistenceCorrupt',
            'A Triage Entry row is malformed.',
          )
        }
        if (entry.customerId === customerId) entries.push(entry)
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey !== undefined)
    return entries
  }

  /** Clears reverse Customer links before a Customer graph is deleted.
   *
   * The Customer deletion route supplies the already-authorized Workspace
   * operation. Every matching entry is nevertheless reread and updated through
   * the normal revision-fenced association path so concurrent Triage changes
   * cannot be silently overwritten.
   *
   * @param workspaceId The owning Workspace ID.
   * @param customerId The Customer whose links must be cleared.
   * @param actorId The authenticated actor performing the cleanup.
   * @returns A promise that resolves after all matching links are cleared.
   */
  async clearCustomerAssociations(
    workspaceId: string,
    customerId: string,
    actorId: string,
    createAuthorizationConditionChecks?: TriageCustomerAssociationAuthorizationFactory,
  ): Promise<void> {
    requireUserId(actorId, 'Triage actor ID')
    const entries = await this.listCustomerAssociations(workspaceId, customerId)

    for (const entry of entries) {
      const authorizationConditionChecks = createAuthorizationConditionChecks
        ? await createAuthorizationConditionChecks(entry)
        : undefined
      await this.associateCustomer(
        workspaceId,
        entry.teamId,
        entry.id,
        { id: actorId },
        {
          expectedRevision: entry.revision,
          customerId: null,
          contactId: null,
          customerRequestId: null,
        },
        authorizationConditionChecks,
        { kind: 'deletion', customerId },
      )
    }
  }

  /** Builds the Customer META condition shared by association and deletion flows.
   *
   * @param workspaceId Workspace containing the Customer metadata row.
   * @param customerId Customer assigned by the resulting association, when any.
   * @param operation Cross-store operation that owns the mutation, when any.
   * @returns A transaction condition or undefined when the Customer table is not configured.
   */
  private createCustomerOperationConditionCheck(
    workspaceId: string,
    customerId: string | undefined,
    operation: TriageCustomerAssociationOperation | undefined,
  ): TriageTransactionItem | undefined {
    if (!this.customerTableName) return undefined
    const names: Record<string, string> = {
      '#workspaceId': 'workspaceId',
      '#recordKey': 'recordKey',
    }
    const values: Record<string, unknown> = {}
    let conditionExpression = 'attribute_exists(#workspaceId) AND attribute_exists(#recordKey)'
    if (operation?.kind === 'deletion') {
      if (customerId !== undefined && customerId !== operation.customerId) {
        throw new TriageError(400, 'InvalidTriageInput', 'The deletion operation does not own this Customer association.')
      }
      conditionExpression += ' AND #deletion.#customerId = :customerId AND #deletion.#phase = :triagePhase AND attribute_not_exists(#contactOperation) AND attribute_not_exists(#requestOperation)'
      names['#deletion'] = 'deletion'
      names['#contactOperation'] = 'contactOperation'
      names['#requestOperation'] = 'requestOperation'
      names['#customerId'] = 'customerId'
      names['#phase'] = 'phase'
      values[':customerId'] = operation.customerId
      values[':triagePhase'] = 'triage'
    } else if (operation?.kind === 'merge') {
      if (customerId !== operation.targetCustomerId) {
        throw new TriageError(400, 'InvalidTriageInput', 'The merge operation does not target this Customer association.')
      }
      conditionExpression += ' AND #merge.#mergeSource = :mergeSource AND #merge.#mergeTarget = :mergeTarget AND attribute_not_exists(#contactOperation) AND attribute_not_exists(#requestOperation)'
      names['#merge'] = 'merge'
      names['#contactOperation'] = 'contactOperation'
      names['#requestOperation'] = 'requestOperation'
      names['#mergeSource'] = 'sourceCustomerId'
      names['#mergeTarget'] = 'targetCustomerId'
      values[':mergeSource'] = operation.sourceCustomerId
      values[':mergeTarget'] = operation.targetCustomerId
    } else if (customerId !== undefined) {
      conditionExpression += ' AND attribute_not_exists(#deletion) AND attribute_not_exists(#merge) AND attribute_not_exists(#contactOperation) AND attribute_not_exists(#requestOperation)'
      names['#deletion'] = 'deletion'
      names['#merge'] = 'merge'
      names['#contactOperation'] = 'contactOperation'
      names['#requestOperation'] = 'requestOperation'
    } else {
      return undefined
    }
    return {
      ConditionCheck: {
        TableName: this.customerTableName,
        Key: { workspaceId, recordKey: 'META' },
        ConditionExpression: conditionExpression,
        ExpressionAttributeNames: names,
        ...(Object.keys(values).length > 0 ? { ExpressionAttributeValues: values } : {}),
      },
    }
  }

  /** Builds live Customer graph row conditions for an association.
   *
   * @param workspaceId Workspace containing the Customer graph.
   * @param entry Triage Entry whose next association must remain valid.
   * @param operation Cross-store Customer operation that owns the mutation, when any. A merge
   *   also accepts source-owned Contact and Request rows, and any operation skips the active
   *   Contact status requirement.
   * @returns Customer row conditions, or an empty list when Customer storage is not configured.
   */
  private createCustomerAssociationConditionChecks(
    workspaceId: string,
    entry: TriageEntry,
    operation?: TriageCustomerAssociationOperation,
  ): TriageAuthorizationConditionChecks {
    if (!this.customerTableName || entry.customerId === undefined) return []
    const checks: TriageAuthorizationConditionChecks = []
    if (operation?.kind === 'deletion' && entry.customerId !== operation.customerId) {
      throw new TriageError(
        400,
        'InvalidTriageInput',
        'The deletion operation does not own this Customer association.',
      )
    }
    if (operation?.kind === 'merge' && entry.customerId !== operation.sourceCustomerId) {
      throw new TriageError(
        400,
        'InvalidTriageInput',
        'The merge operation does not own this Customer association.',
      )
    }
    const associationCustomerId = operation?.kind === 'merge'
      ? operation.sourceCustomerId
      : entry.customerId
    const customerRootIds = operation?.kind === 'merge'
      ? [...new Set([operation.sourceCustomerId, operation.targetCustomerId])]
      : [associationCustomerId]
    for (const customerId of customerRootIds) {
      checks.push({
        ConditionCheck: {
          TableName: this.customerTableName,
          Key: { workspaceId, recordKey: 'CUSTOMER#' + customerId },
          ConditionExpression: 'attribute_exists(#customer) AND #customer.#id = :customerId',
          ExpressionAttributeNames: {
            '#customer': 'customer',
            '#id': 'id',
          },
          ExpressionAttributeValues: {
            ':customerId': customerId,
          },
        },
      })
    }
    const sourceCustomerId = operation?.kind === 'merge'
      ? operation.sourceCustomerId
      : undefined
    const contactCustomerIdExpression = sourceCustomerId === undefined
      ? '#contact.#customerId = :customerId'
      : '(#contact.#customerId = :customerId OR #contact.#customerId = :sourceCustomerId)'
    const requestCustomerIdExpression = sourceCustomerId === undefined
      ? '#request.#customerId = :customerId'
      : '(#request.#customerId = :customerId OR #request.#customerId = :sourceCustomerId)'
    const customerIdValues = sourceCustomerId === undefined
      ? { ':customerId': associationCustomerId }
      : { ':customerId': associationCustomerId, ':sourceCustomerId': sourceCustomerId }
    const contactStatusCondition = operation === undefined
      ? ' AND #contact.#status = :activeStatus'
      : ''
    if (entry.contactId !== undefined) {
      checks.push({
        ConditionCheck: {
          TableName: this.customerTableName,
          Key: { workspaceId, recordKey: `CONTACT#${associationCustomerId}#${entry.contactId}` },
          ConditionExpression:
            `attribute_exists(#contact) AND ${contactCustomerIdExpression}${contactStatusCondition}`,
          ExpressionAttributeNames: {
            '#contact': 'contact',
            '#customerId': 'customerId',
            ...(operation === undefined ? { '#status': 'status' } : {}),
          },
          ExpressionAttributeValues: {
            ...customerIdValues,
            ...(operation === undefined ? { ':activeStatus': 'active' } : {}),
          },
        },
      })
    }
    if (entry.customerRequestId !== undefined) {
      checks.push({
        ConditionCheck: {
          TableName: this.customerTableName,
          Key: { workspaceId, recordKey: `REQUEST#${associationCustomerId}#${entry.customerRequestId}` },
          ConditionExpression:
            `attribute_exists(#request) AND ${requestCustomerIdExpression} AND #request.#triageEntryId = :entryId`,
          ExpressionAttributeNames: {
            '#request': 'request',
            '#customerId': 'customerId',
            '#triageEntryId': 'triageEntryId',
          },
          ExpressionAttributeValues: {
            ...customerIdValues,
            ':entryId': entry.id,
          },
        },
      })
    }
    return checks
  }

  /** Strongly reads one canonical stored entry without applying a response projection. */
  private async readStoredEntry(workspaceId: string, entryId: string): Promise<TriageEntry> {
    const key = createTriageEntryKey(workspaceId, entryId)
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: key,
      ConsistentRead: true,
    }))
    if (response.Item === undefined) {
      throw new TriageError(404, 'TriageEntryNotFound', 'The triage entry was not found.')
    }
    const entry = decodeTriageEntryRow(response.Item, key)
    if (!entry) {
      throw new TriageError(
        500,
        'InvalidTriageEntry',
        'The stored triage entry is invalid.',
      )
    }
    return entry
  }

  /** Applies one replay-safe action.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The expected Team ID.
   * @param entryId The target entry ID.
   * @param actor The authenticated actor.
   * @param action The validated revision-fenced transition.
   * @param idempotency Replay protection bound to the normalized action.
   * @param auditContext Immutable caller context for an assignment audit event.
   * @param configurationRevision Optional Team configuration revision to fence with the action.
   * @param authorizationConditionChecks Caller authorization conditions joined to the action transaction.
   * @returns The committed or replayed permission-safe receipt.
   */
  async applyAction(
    workspaceId: string,
    teamId: string,
    entryId: string,
    actor: TriageActor,
    action: TriageActionInput,
    idempotency: TriageIdempotency,
    auditContext: MutationAuditContext,
    configurationRevision?: number,
    authorizationConditionChecks?: TriageAuthorizationConditionChecks,
  ): Promise<TriageMutationReceipt> {
    const replay = await this.readReceipt(workspaceId, entryId, 'action', idempotency, teamId)
    if (replay) return replay
    const entry = await this.getEntryForMutation(workspaceId, teamId, entryId)
    const contribution = await this.createActionContribution(
      workspaceId,
      entry,
      actor,
      action,
      idempotency,
      auditContext,
    )
    const transactItems = dedupeTriageConditionChecks([
      ...(authorizationConditionChecks ?? []),
      ...(configurationRevision === undefined
        ? []
        : [createTriageConfigurationRevisionConditionCheck(
            this.tableName,
            workspaceId,
            teamId,
            configurationRevision,
          )]),
      ...contribution.transactItems,
    ])
    if (transactItems.length > 100) {
      throw new TriageError(409, 'TriageTransactionTooLarge', 'The triage action is too large.')
    }
    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: transactItems,
      }))
      return {
        entry: projectTriageEntryForResponse(contribution.entry, this.now().toISOString()),
        replayed: false,
      }
    } catch (error) {
      if (!isConditionalConflict(error)) throw error
      const concurrentReplay = await this.readReceipt(
        workspaceId,
        entryId,
        'action',
        idempotency,
        teamId,
      )
      if (concurrentReplay) return concurrentReplay
      throw new TriageError(409, 'TriageRevisionConflict', 'The triage entry changed.', {
        cause: error,
      })
    }
  }

  /** Applies a bounded bulk operation with independent conditional results.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The expected Team ID.
   * @param actor The authenticated actor.
   * @param input The targets, revisions, and allowed operation.
   * @param idempotencyKey The caller-selected key for the whole request.
   * @param createAuditContext Factory binding the immutable bulk request to each target key.
   * @returns One independently classified result for each target.
   */
  async applyBulkAction(
    workspaceId: string,
    teamId: string,
    actor: TriageActor,
    input: TriageBulkActionInput,
    idempotencyKey: string,
    createAuditContext: TriageAuditContextFactory,
  ): Promise<TriageBulkActionResult> {
    if (input.targets.length < 1 || input.targets.length > TRIAGE_BULK_ACTION_LIMIT) {
      throw new TriageError(400, 'InvalidTriageBulkAction', 'The bulk target count is invalid.')
    }
    const configuration = await this.getConfiguration(workspaceId, teamId)
    if (!configuration.allowedBulkActions.includes(input.operation.action)) {
      throw new TriageError(
        409,
        'TriageBulkActionDisabled',
        'This bulk action is disabled by the current Team Triage configuration.',
      )
    }
    const bulkIdempotencyKey = requireText(idempotencyKey, 'Bulk idempotency key', 160)
    const results: TriageBulkActionResult['results'] = []
    const preparedTargets = input.targets.map((target) => {
      const action = createBulkAction(target, input.operation)
      const idempotency = {
        key: createTriageBulkTargetIdempotencyKey(bulkIdempotencyKey, target.entryId),
        fingerprint: createTriageInputFingerprint({ target, operation: input.operation }),
      }
      const auditContext = createAuditContext(target.entryId, idempotency)
      return { action, auditContext, idempotency, target }
    })
    for (const { action, auditContext, idempotency, target } of preparedTargets) {
      try {
        const receipt = await this.applyAction(
          workspaceId,
          teamId,
          target.entryId,
          actor,
          action,
          idempotency,
          auditContext,
          configuration.revision,
        )
        results.push({ entryId: target.entryId, status: 'succeeded', entry: receipt.entry })
      } catch (error) {
        if (error instanceof TriageError && error.status === 409) {
          results.push({ entryId: target.entryId, status: 'conflict', errorCode: error.code })
        } else if (isAmbiguousTriageMutationError(error)) {
          const concurrentReplay = await this.readReceipt(
            workspaceId,
            target.entryId,
            'action',
            idempotency,
            teamId,
          )
          if (concurrentReplay) {
            results.push({
              entryId: target.entryId,
              status: 'succeeded',
              entry: concurrentReplay.entry,
            })
            continue
          }
          throw new TriageError(
            503,
            'TriageBulkActionResultUnavailable',
            'A bulk target mutation may have committed. Retry with the same Idempotency-Key.',
            { cause: error },
          )
        } else {
          results.push({
            entryId: target.entryId,
            status: 'failed',
            errorCode: error instanceof TriageError ? error.code : 'TriageBulkTargetFailed',
          })
        }
      }
    }
    return { results }
  }

  /** Reads Team settings or returns an explicit unpersisted revision-zero default.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The configured Team ID.
   * @returns Deeply validated stored settings or safe defaults for an absent row.
   */
  async getConfiguration(workspaceId: string, teamId: string): Promise<TriageConfiguration> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: createConfigurationKey(workspaceId, teamId),
      ConsistentRead: true,
    }))
    const stored = decodeTriageConfigurationRow(response.Item, workspaceId, teamId)
    return stored ?? createDefaultConfiguration(workspaceId, teamId, this.now().toISOString())
  }

  /** Applies current Team configuration before a source transaction creates an entry.
   *
   * @param entry The normalized source entry owned by the caller's transaction.
   * @returns The configured entry, configuration fence, and validated live-reference guards.
   */
  async prepareEntryAdmission(
    entry: TriageEntry,
  ): Promise<TriageAdmissionTransactionContribution> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: createConfigurationKey(entry.workspaceId, entry.teamId),
      ConsistentRead: true,
    }))
    const storedConfiguration = decodeTriageConfigurationRow(
      response.Item,
      entry.workspaceId,
      entry.teamId,
    )
    const configuration = storedConfiguration ??
      createDefaultConfiguration(entry.workspaceId, entry.teamId, entry.createdAt)
    const evaluation = evaluateTriageAdmission(configuration, entry, entry.createdAt)
    const validation = await this.validateAdmission?.(evaluation.entry, configuration) ?? {
      transactItems: [],
    }
    if (!evaluation.rotationReservation) {
      const transactItems = [
        createConfigurationSnapshotCondition(
          this.tableName,
          entry.workspaceId,
          entry.teamId,
          storedConfiguration,
        ),
        ...validation.transactItems,
      ]
      return {
        entry: evaluation.entry,
        configurationRevision: configuration.revision,
        transactItems,
        retryableConflictItemIndexes: transactItems.map((_, index) => index),
      }
    }
    const reservation = evaluation.rotationReservation
    const rotation = reservation.configuration.rotations[reservation.rotationIndex]
    if (!rotation) {
      throw new TriageError(
        500,
        'InvalidTriageConfiguration',
        'The evaluated Triage owner rotation is unavailable.',
      )
    }
    const expectedRotationCursors = Object.fromEntries(
      reservation.configuration.rotations.map((candidate, index) => [
        candidate.id,
        index === reservation.rotationIndex ? reservation.expectedNextIndex : candidate.nextIndex,
      ]),
    )
    const nextRotationCursors = {
      ...expectedRotationCursors,
      [rotation.id]: rotation.nextIndex,
    }
    const transactItems: TriageTransactionItems = [{
      Update: {
        TableName: this.tableName,
        Key: createConfigurationKey(entry.workspaceId, entry.teamId),
        UpdateExpression: 'SET #rotationCursors = :nextRotationCursors',
        ConditionExpression:
          '#revision = :expectedRevision AND ' +
          '(attribute_not_exists(#rotationCursors) OR #rotationCursors = :expectedRotationCursors)',
        ExpressionAttributeNames: {
          '#revision': 'revision',
          '#rotationCursors': 'rotationCursors',
        },
        ExpressionAttributeValues: {
          ':expectedRevision': reservation.expectedRevision,
          ':expectedRotationCursors': expectedRotationCursors,
          ':nextRotationCursors': nextRotationCursors,
        },
      },
    }, ...validation.transactItems]
    return {
      entry: evaluation.entry,
      configurationRevision: configuration.revision,
      transactItems,
      retryableConflictItemIndexes: transactItems.map((_, index) => index),
    }
  }

  /** Reads the exact settings snapshot committed for an idempotency key.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The configured Team ID.
   * @param idempotency Replay protection bound to the settings replacement.
   * @returns The committed snapshot, or undefined when the key has not been used.
   */
  async getConfigurationUpdateReceipt(
    workspaceId: string,
    teamId: string,
    idempotency: TriageIdempotency,
  ): Promise<TriageConfiguration | undefined> {
    validateConfigurationIdempotency(idempotency)
    return await this.readConfigurationReceipt(workspaceId, teamId, idempotency)
  }

  /** Replaces or replays Team settings with revision concurrency.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The configured Team ID.
   * @param actor The authenticated settings manager.
   * @param input The validated replacement configuration.
   * @param idempotency Replay protection bound to the settings replacement.
   * @param authorizationConditionChecks Caller authorization conditions joined to the settings transaction.
   * @returns The newly committed or exactly replayed configuration.
   */
  async updateConfiguration(
    workspaceId: string,
    teamId: string,
    actor: TriageActor,
    input: UpdateTriageConfigurationInput,
    idempotency: TriageIdempotency,
    authorizationConditionChecks?: TriageAuthorizationConditionChecks,
  ): Promise<TriageConfiguration> {
    const normalizedInput = normalizeTriageConfigurationInput(input)
    validateConfigurationInput(teamId, normalizedInput)
    validateConfigurationIdempotency(idempotency)
    const replay = await this.readConfigurationReceipt(
      workspaceId,
      teamId,
      idempotency,
    )
    if (replay) return replay
    const currentResponse = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: createConfigurationKey(workspaceId, teamId),
      ConsistentRead: true,
    }))
    const current = decodeTriageConfigurationRow(currentResponse.Item, workspaceId, teamId)
    const currentRevision = current?.revision ?? 0
    if (currentRevision !== normalizedInput.expectedRevision) {
      throw new TriageError(409, 'TriageConfigurationConflict', 'Triage settings changed.')
    }
    const now = this.now().toISOString()
    const rotationPolicyChanged = current === undefined ||
      current.rotations.length !== normalizedInput.rotations.length ||
      normalizedInput.rotations.some((rotation) => {
        const previous = current.rotations.find((candidate) => candidate.id === rotation.id)
        return previous === undefined ||
          previous.name !== rotation.name ||
          !sameTextArray(previous.memberUserIds, rotation.memberUserIds)
      })
    const nextRotations = normalizedInput.rotations.map((rotation) => {
      const previous = current?.rotations.find((candidate) => candidate.id === rotation.id)
      const preservesCursor = previous !== undefined &&
        previous.name === rotation.name &&
        sameTextArray(previous.memberUserIds, rotation.memberUserIds)
      return preservesCursor ? { ...rotation, nextIndex: previous.nextIndex } : rotation
    })
    const next: TriageConfiguration = {
      schemaVersion: TRIAGE_CONFIGURATION_SCHEMA_VERSION,
      workspaceId,
      teamId,
      rules: normalizedInput.rules,
      rotations: nextRotations,
      slaPolicies: normalizedInput.slaPolicies,
      allowedBulkActions: normalizedInput.allowedBulkActions,
      retentionDays: normalizedInput.retentionDays,
      revision: currentRevision + 1,
      updatedAt: now,
    }
    const referenceValidation = this.validateConfigurationReferences
      ? await this.validateConfigurationReferences(workspaceId, teamId, normalizedInput)
      : undefined
    const condition = current
      ? {
          expression: 'revision = :expectedRevision' +
            (rotationPolicyChanged
              ? ' AND (attribute_not_exists(#rotationCursors) OR ' +
                '#rotationCursors = :expectedRotationCursors)'
              : ''),
          values: {
            ':expectedRevision': currentRevision,
            ...(rotationPolicyChanged
              ? {
                  ':expectedRotationCursors': Object.fromEntries(current.rotations.map((rotation) => [
                    rotation.id,
                    rotation.nextIndex,
                  ])),
                }
              : {}),
          },
        }
      : {
          expression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
          values: undefined,
        }
    const transactItems = dedupeTriageConditionChecks([
      ...(authorizationConditionChecks ?? []),
      ...(referenceValidation?.transactItems ?? []),
      {
        Update: {
          TableName: this.tableName,
          Key: createConfigurationKey(workspaceId, teamId),
          UpdateExpression: 'SET #entryType = :entryType, ' +
            '#configuration = :configuration, #revision = :revision, ' +
            '#updatedBy = :updatedBy' +
            (rotationPolicyChanged ? ', #rotationCursors = :rotationCursors' : ''),
          ConditionExpression: condition.expression,
          ExpressionAttributeNames: {
            '#configuration': 'configuration',
            '#entryType': 'entryType',
            '#revision': 'revision',
            '#updatedBy': 'updatedBy',
            ...(rotationPolicyChanged ? { '#rotationCursors': 'rotationCursors' } : {}),
          },
          ExpressionAttributeValues: {
            ':configuration': next,
            ':entryType': 'triage-configuration',
            ':revision': next.revision,
            ':updatedBy': requireUserId(actor.id, 'Triage actor ID'),
            ...(condition.values ?? undefined),
            ...(rotationPolicyChanged
              ? {
                  ':rotationCursors': Object.fromEntries(nextRotations.map((rotation) => [
                    rotation.id,
                    rotation.nextIndex,
                  ])),
                }
              : {}),
          },
        },
      },
      {
        Put: {
          TableName: this.tableName,
          Item: {
            entryType: 'triage-configuration-receipt',
            ...createConfigurationReceiptKey(workspaceId, teamId, idempotency.key),
            workspaceId,
            teamId,
            inputFingerprint: idempotency.fingerprint,
            configuration: next,
            createdAt: now,
            expiresAt: Math.floor(Date.parse(addDays(now, 90)) / 1_000),
          },
          ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
        },
      },
    ])
    if (transactItems.length > 100) {
      throw new TriageError(
        409,
        'TriageTransactionTooLarge',
        'The triage settings transaction is too large.',
      )
    }
    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: transactItems,
      }))
      return next
    } catch (error) {
      if (isConditionalConflict(error)) {
        const concurrentReplay = await this.readConfigurationReceipt(
          workspaceId,
          teamId,
          idempotency,
        )
        if (concurrentReplay) return concurrentReplay
        throw new TriageError(409, 'TriageConfigurationConflict', 'Triage settings changed.', {
          cause: error,
        })
      }
      throw error
    }
  }

  /** Reads and validates one Team configuration update receipt.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The configured Team ID.
   * @param idempotency Replay protection bound to the settings replacement.
   * @returns The committed snapshot, or undefined when the receipt does not exist.
   */
  private async readConfigurationReceipt(
    workspaceId: string,
    teamId: string,
    idempotency: TriageIdempotency,
  ): Promise<TriageConfiguration | undefined> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: createConfigurationReceiptKey(workspaceId, teamId, idempotency.key),
      ConsistentRead: true,
    }))
    const stored = decodeConfigurationReceipt(response.Item)
    if (!stored) {
      if (response.Item !== undefined) {
        throw new TriageError(
          500,
          'InvalidTriageReceipt',
          'The Triage configuration receipt is invalid.',
        )
      }
      return undefined
    }
    if (stored.inputFingerprint !== idempotency.fingerprint) {
      throw new TriageError(
        409,
        'TriageIdempotencyConflict',
        'The idempotency key was already used with different input.',
      )
    }
    if (stored.workspaceId !== workspaceId || stored.teamId !== teamId) {
      throw new TriageError(
        500,
        'InvalidTriageReceipt',
        'The Triage configuration receipt scope is invalid.',
      )
    }
    return stored.configuration
  }

  /** Creates or replays a source-unique manual handoff.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The receiving Team ID.
   * @param actor The authenticated internal actor.
   * @param input The normalized handoff source and server-derived routing snapshot.
   * @param idempotency Replay protection bound to the original semantic handoff.
   * @param authorizationConditionChecks Caller authorization conditions joined to the handoff transaction.
   * @returns The newly committed or replayed permission-safe entry receipt.
   */
  async createManualHandoff(
    workspaceId: string,
    teamId: string,
    actor: TriageActor,
    input: CreateManualTriageEntryInput,
    idempotency: TriageIdempotency,
    authorizationConditionChecks?: TriageAuthorizationConditionChecks,
  ): Promise<TriageMutationReceipt> {
    if (
      input.preparedConfigurationRevision !== undefined &&
      (!Number.isSafeInteger(input.preparedConfigurationRevision) ||
        input.preparedConfigurationRevision < 0)
    ) {
      throw new TriageError(
        400,
        'InvalidTriageInput',
        'The prepared Triage configuration revision is invalid.',
      )
    }
    return this.admitSourceEntry({
      workspaceId,
      teamId,
      sourceKind: 'manual-handoff',
      sourceId: input.sourceId,
      createEntry: (entryId, now) => createManualEntry(workspaceId, teamId, actor, input, entryId, now),
      idempotency,
      operation: 'manual-handoff',
      ...(authorizationConditionChecks ? { authorizationConditionChecks } : {}),
      validateAdmission: (admission) => {
        if (
          input.preparedConfigurationRevision !== undefined &&
          admission.configurationRevision !== input.preparedConfigurationRevision
        ) {
          throw new TriageError(
            409,
            'TriageConfigurationConflict',
            'Triage settings changed while the handoff was prepared. Retry the request.',
          )
        }
        requireSamePreparedManualProject(input, admission.entry)
      },
    })
  }

  /**
   * Creates a replay-safe entry from a signed Triage-purpose inbound webhook.
   *
   * The source identity is the endpoint plus the sender's event ID, so redelivering the
   * same event replays the original entry and a different body for it is a conflict.
   *
   * @param workspaceId - Owning Workspace ID.
   * @param teamId - Team the endpoint routes to.
   * @param endpoint - Verified inbound webhook endpoint.
   * @param input - Validated webhook envelope.
   * @param idempotency - Replay protection bound to the envelope.
   * @param options - The time the delivery was first accepted.
   * @returns The created or replayed entry receipt.
   */
  async createWebhookEntry(
    workspaceId: string,
    teamId: string,
    endpoint: TriageWebhookEndpointReference,
    input: CreateWebhookTriageEntryInput,
    idempotency: TriageIdempotency,
    options: TriageWebhookAdmissionOptions = {},
  ): Promise<TriageMutationReceipt> {
    return this.admitSourceEntry({
      ...(options.receivedAt ? { receivedAt: options.receivedAt } : {}),
      workspaceId,
      teamId,
      sourceKind: 'webhook',
      sourceId: createWebhookTriageSourceId(endpoint.id, input.eventId),
      createEntry: (entryId, now) => createWebhookEntry(workspaceId, teamId, endpoint, input, entryId, now),
      idempotency,
      operation: 'webhook-ingest',
    })
  }

  /**
   * Creates a replay-safe entry for a failed or stalled coding-agent run.
   *
   * @param workspaceId - Owning Workspace ID.
   * @param teamId - Team of the run.
   * @param input - Validated entry content.
   * @param idempotency - Replay protection bound to the run.
   * @param authorizationConditionChecks - Checks committed with the entry, such as the Workspace still being active.
   * @returns The created or replayed entry receipt.
   */
  async createAgentRunEntry(
    workspaceId: string,
    teamId: string,
    input: CreateAgentRunTriageEntryInput,
    idempotency: TriageIdempotency,
    authorizationConditionChecks?: TriageAuthorizationConditionChecks,
  ): Promise<TriageMutationReceipt> {
    return this.admitSourceEntry({
      workspaceId,
      teamId,
      sourceKind: 'agent-run',
      sourceId: createAgentRunTriageSourceId(input),
      createEntry: (entryId, now) => createAgentRunEntry(workspaceId, teamId, input, entryId, now),
      idempotency,
      operation: 'agent-run-ingest',
      ...(authorizationConditionChecks ? { authorizationConditionChecks } : {}),
      validateAdmission: (admission) => requireAgentRunProject(input, admission.entry),
    })
  }

  /**
   * Admits a new source entry with Team routing, a source claim, and an operation receipt.
   *
   * @param request - Source identity, entry factory, replay protection, and optional checks.
   * @returns The created or replayed entry receipt.
   */
  private async admitSourceEntry(request: {
    workspaceId: string
    teamId: string
    sourceKind: TriageSourceKind
    sourceId: string
    createEntry: (entryId: string, now: string) => TriageEntry
    idempotency: TriageIdempotency
    operation: string
    authorizationConditionChecks?: TriageAuthorizationConditionChecks
    validateAdmission?: (admission: Awaited<ReturnType<DynamoDbTriageClient['prepareEntryAdmission']>>) => void
    receivedAt?: string
  }): Promise<TriageMutationReceipt> {
    const { workspaceId, teamId, sourceKind, sourceId, idempotency } = request
    const existing = await this.readSourceClaim(workspaceId, sourceKind, sourceId)
    if (existing) return this.replaySourceClaim(existing, idempotency.fingerprint, teamId)
    // A delivery accepted earlier keeps its original received time, SLA, and retention start.
    const processedAt = this.now().toISOString()
    const now = request.receivedAt ? requireIsoInstant(request.receivedAt, 'Webhook received time') : processedAt
    const baseEntry = request.createEntry(this.id(), now)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const admission = await this.prepareEntryAdmission(baseEntry)
      request.validateAdmission?.(admission)
      // A delivery admitted after its inherited retention ended is stored already redacted,
      // so content past its deadline is never newly written at rest.
      const entry = redactExpiredTriageEntry(admission.entry, this.now().toISOString())
      const admissionItems = admission.transactItems
      const transactItems = dedupeTriageConditionChecks([
        ...(request.authorizationConditionChecks ?? []),
        ...createTriageEntryTransactionItems({
          tableName: this.tableName,
          entry,
          inputFingerprint: idempotency.fingerprint,
          audit: this.audit,
          wakeShardCount: this.wakeShardCount,
        }),
        createTriageOperationReceiptTransactionPut({
          tableName: this.tableName,
          entry,
          operation: request.operation,
          idempotency,
          // The replay receipt lives from this admission, so an old delivery is not stored expired.
          expiresAt: addDays(processedAt, 90),
        }),
        ...admissionItems,
      ])
      const retryableConflictItemIndexes = (admission.retryableConflictItemIndexes ?? [])
        .flatMap((itemIndex) => {
          const admissionItem = admissionItems[itemIndex]
          if (!admissionItem) return []
          const directIndex = transactItems.indexOf(admissionItem)
          if (directIndex >= 0) return [directIndex]
          const key = triageConditionCheckKey(admissionItem)
          if (key === undefined) return []
          const deduplicatedIndex = transactItems.findIndex((item) =>
            triageConditionCheckKey(item) === key
          )
          return deduplicatedIndex >= 0 ? [deduplicatedIndex] : []
        })
      if (transactItems.length > 100) {
        throw new TriageError(
          409,
          'TriageTransactionTooLarge',
          'The Triage admission transaction is too large.',
        )
      }
      try {
        await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactItems }))
        return {
          entry: projectTriageEntryForResponse(entry, this.now().toISOString()),
          replayed: false,
        }
      } catch (error) {
        if (
          retryableConflictItemIndexes.length > 0 &&
          isOnlyConditionalConflictAtAny(error, retryableConflictItemIndexes)
        ) {
          if (attempt < 2) continue
          throw new TriageError(
            409,
            'TriageConfigurationConflict',
            'Triage settings changed while the entry was created.',
            { cause: error },
          )
        }
        if (!isConditionalConflict(error)) throw error
        const concurrent = await this.readSourceClaim(workspaceId, sourceKind, sourceId)
        if (concurrent) return this.replaySourceClaim(concurrent, idempotency.fingerprint, teamId)
        throw new TriageError(409, 'TriageSourceConflict', 'The triage source already exists.', {
          cause: error,
        })
      }
    }
    throw new TriageError(409, 'TriageConfigurationConflict', 'Triage settings changed.')
  }


  /** Lists reverse source associations under the Workspace partition.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The canonical Work Item Team ID.
   * @param workItemId The canonical Work Item ID.
   * @param limitValue Maximum number of associations to read.
   * @param cursor Opaque scope-bound continuation cursor.
   * @returns A bounded page of current permission-safe source entries.
   */
  async listWorkItemSources(
    workspaceId: string,
    teamId: string,
    workItemId: string,
    limitValue = 50,
    cursor?: string,
    visibleProjectIds?: readonly string[],
  ): Promise<TriageWorkItemSourcePage> {
    const limit = requirePositiveInteger(limitValue, 'Triage source page limit', 100)
    const prefix = createTriageWorkItemSourcePrefix(teamId, workItemId)
    const normalizedVisibleProjectIds = visibleProjectIds === undefined
      ? undefined
      : [...new Set(visibleProjectIds)].sort()
    const scope = createTriageInputFingerprint({
      workspaceId,
      teamId,
      workItemId,
      type: 'sources',
      visibleProjectIds: normalizedVisibleProjectIds,
    })
    const exclusiveStartKey = cursor
      ? this.decodeCursor(cursor, scope, 'primary').key
      : undefined
    let nextKey = exclusiveStartKey
    const entries: TriageEntry[] = []
    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'scopeKey = :scopeKey AND begins_with(recordKey, :prefix)',
        ExpressionAttributeValues: {
          ':scopeKey': createWorkspaceScopeKey(workspaceId),
          ':prefix': prefix,
        },
        Limit: Math.max(1, limit - entries.length),
        ConsistentRead: true,
        ...(nextKey ? { ExclusiveStartKey: nextKey } : {}),
      }))
      nextKey = response.LastEvaluatedKey
      for (const item of response.Items ?? []) {
        const entryId = readAssociationEntryId(item)
        if (!entryId) {
          throw new TriageError(
            503,
            'TriagePersistenceCorrupt',
            'A reverse source association is malformed.',
          )
        }
        const entry = await this.getEntry(workspaceId, teamId, entryId)
        if (
          normalizedVisibleProjectIds !== undefined &&
          (entry.projectId === undefined || !normalizedVisibleProjectIds.includes(entry.projectId))
        ) continue
        entries.push(entry)
      }
    } while (entries.length < limit && nextKey !== undefined)
    return {
      entries,
      ...(nextKey
        ? { nextCursor: this.encodeCursor(scope, 'primary', nextKey) }
        : {}),
    }
  }

  /** Records source activity through a replay-safe resurface transaction.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The expected Team ID.
   * @param entryId The target entry ID.
   * @param activity The normalized provider activity.
   * @param idempotency Replay protection bound to the provider event.
   * @returns The updated or replayed entry receipt.
   */
  async recordSourceActivity(
    workspaceId: string,
    teamId: string,
    entryId: string,
    activity: TriageSourceActivity,
    idempotency: TriageIdempotency,
  ): Promise<TriageMutationReceipt> {
    const replay = await this.readReceipt(workspaceId, entryId, 'activity', idempotency)
    if (replay) return replay
    const current = await this.getEntryForMutation(workspaceId, teamId, entryId)
    const processingNow = this.now().toISOString()
    const contribution = createTriageSourceActivityTransactionItems({
      tableName: this.tableName,
      entry: current,
      activity,
      idempotency,
      now: processingNow,
      wakeShardCount: this.wakeShardCount,
    })
    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: contribution.transactItems,
      }))
      return {
        entry: projectTriageEntryForResponse(contribution.entry, this.now().toISOString()),
        replayed: false,
      }
    } catch (error) {
      if (!isConditionalConflict(error)) throw error
      const concurrent = await this.readReceipt(workspaceId, entryId, 'activity', idempotency)
      if (concurrent) return concurrent
      throw new TriageError(409, 'TriageRevisionConflict', 'The triage entry changed.', {
        cause: error,
      })
    }
  }

  /** Builds an action contribution after optional Work Item resolution.
   *
   * @param workspaceId Workspace owning the action target.
   * @param entry Strongly read canonical Triage Entry.
   * @param actor Authenticated user or service principal.
   * @param action Validated state transition input.
   * @param idempotency Entry-scoped replay identity and fingerprint.
   * @param auditContext Immutable request provenance for assignment outbox events.
   * @returns An unexecuted revision-fenced transaction contribution.
   */
  private async createActionContribution(
    workspaceId: string,
    entry: TriageEntry,
    actor: TriageActor,
    action: TriageActionInput,
    idempotency: TriageIdempotency,
    auditContext: MutationAuditContext,
  ): Promise<TriageTransactionContribution> {
    const now = this.now().toISOString()
    if (action.action === 'accept' || action.action === 'duplicate') {
      if (!this.resolveWorkItemAction) {
        throw new TriageError(
          409,
          'TriageWorkItemOrchestrationRequired',
          'Work Item orchestration is required for this action.',
        )
      }
      const resolution = await this.resolveWorkItemAction(workspaceId, entry, actor, action, now)
      const triage = createTriageAcceptanceTransactionItems({
        tableName: this.tableName,
        entry,
        action,
        canonicalWorkItem: resolution.canonicalWorkItem,
        actorId: actor.id,
        now,
        idempotency,
        ...(resolution.mergeReceipt ? { mergeReceipt: resolution.mergeReceipt } : {}),
        wakeShardCount: this.wakeShardCount,
      })
      return {
        entry: triage.entry,
        transactItems: [...(resolution.transactItems ?? []), ...triage.transactItems],
      }
    }
    const contribution = createTriageActionTransactionItems({
      tableName: this.tableName,
      entry,
      action,
      actorId: actor.id,
      now,
      idempotency,
      audit: this.audit,
      auditContext,
      wakeShardCount: this.wakeShardCount,
    })
    if (!this.validateActionReferences) return contribution
    const referenceValidation = await this.validateActionReferences(
      workspaceId,
      entry.teamId,
      entry,
      action,
      actor.id,
    )
    return {
      entry: contribution.entry,
      transactItems: [
        ...referenceValidation.transactItems,
        ...contribution.transactItems,
      ],
    }
  }

  /** Queries a queue index in deadline order and strongly reads matching base rows.
   *
   * @param workspaceId The owning Workspace ID.
   * @param teamId The Team queue ID.
   * @param input Queue filters applied to each canonical row.
   * @param limit Maximum number of entries returned for the page.
   * @param indexKind Activity index selected by the owner filter.
   * @param ownerUserId Normalized owner filter, when present.
   * @param startKey Authenticated continuation key decoded from the request cursor.
   * @returns Filtered canonical entries and the index key that continues the page chain.
   */
  private async queryQueue(
    workspaceId: string,
    teamId: string,
    input: TriageEntryListInput,
    limit: number,
    indexKind: 'team' | 'owner',
    ownerUserId: string | undefined,
    startKey: Record<string, unknown> | undefined,
  ): Promise<QueueQueryResult> {
    const indexName = indexKind === 'owner' ? this.ownerIndexName : this.teamIndexName
    const partitionAttribute = indexKind === 'owner' ? 'triageOwnerKey' : 'triageTeamKey'
    const partitionValue = indexKind === 'owner'
      ? `WORKSPACE#${workspaceId}#TEAM#${teamId}#OWNER#${ownerUserId}`
      : `WORKSPACE#${workspaceId}#TEAM#${teamId}`
    let exclusiveStartKey = startKey
    let pages = 0
    const entries: TriageEntry[] = []
    const now = this.now()

    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: indexName,
        KeyConditionExpression: `${partitionAttribute} = :partitionKey`,
        ExpressionAttributeValues: { ':partitionKey': partitionValue },
        Limit: Math.max(1, limit - entries.length),
        ScanIndexForward: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      pages += 1
      exclusiveStartKey = response.LastEvaluatedKey
      const keys = (response.Items ?? []).map((item) => {
        const key = readPrimaryKey(item)
        if (!key) {
          throw new TriageError(
            500,
            'InvalidTriageIndexRow',
            'The triage queue index contains an invalid row.',
          )
        }
        return key
      })
      entries.push(...await readCanonicalQueueEntries(
        this.documentClient,
        this.tableName,
        keys,
        workspaceId,
        teamId,
        input,
        ownerUserId,
        now,
        this.readCanonicalWorkItem,
      ))
    } while (
      entries.length < limit &&
      exclusiveStartKey !== undefined &&
      pages < TRIAGE_QUEUE_QUERY_PAGE_LIMIT
    )

    return {
      entries,
      ...(exclusiveStartKey ? { lastEvaluatedKey: exclusiveStartKey } : {}),
    }
  }

  /** Reads and validates an operation receipt. */
  private async readReceipt(
    workspaceId: string,
    entryId: string,
    operation: string,
    idempotency: TriageIdempotency,
    expectedTeamId?: string,
  ): Promise<TriageMutationReceipt | undefined> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: createTriageReceiptKey(workspaceId, entryId, operation, idempotency.key),
      ConsistentRead: true,
    }))
    const stored = decodeReceipt(response.Item)
    if (!stored) return undefined
    if (stored.inputFingerprint !== idempotency.fingerprint) {
      throw new TriageError(
        409,
        'TriageIdempotencyConflict',
        'The idempotency key was already used with different input.',
      )
    }
    if (stored.workspaceId !== workspaceId || stored.entryId !== entryId) {
      throw new TriageError(500, 'InvalidTriageReceipt', 'The triage receipt scope is invalid.')
    }
    const storedEntry = await this.readStoredEntry(workspaceId, stored.entryId)
    if (expectedTeamId !== undefined && storedEntry.teamId !== expectedTeamId) return undefined
    const entry = await this.refreshCanonicalWorkItem(storedEntry)
    if (entry.revision < stored.resultRevision) {
      throw new TriageError(
        500,
        'InvalidTriageReceipt',
        'The triage receipt references an unavailable entry revision.',
      )
    }
    return { entry: projectTriageEntryForResponse(entry, this.now().toISOString()), replayed: true }
  }

  /** Reads a unique source claim. */
  private async readSourceClaim(
    workspaceId: string,
    sourceKind: TriageEntry['source']['kind'],
    sourceId: string,
  ): Promise<StoredTriageSourceClaim | undefined> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: createTriageSourceClaimKey(workspaceId, sourceKind, sourceId),
      ConsistentRead: true,
    }))
    return decodeSourceClaim(response.Item)
  }

  /** Replays a source claim after verifying its payload fingerprint. */
  private async replaySourceClaim(
    claim: StoredTriageSourceClaim,
    inputFingerprint: string,
    teamId: string,
  ): Promise<TriageMutationReceipt> {
    if (claim.inputFingerprint !== inputFingerprint) {
      throw new TriageError(
        409,
        'TriageSourceConflict',
        'The source identifier was already used with different input.',
      )
    }
    return {
      entry: await this.getEntry(claim.workspaceId, teamId, claim.entryId),
      replayed: true,
    }
  }

  /** Encodes and authenticates a scope-bound cursor. */
  private encodeCursor(
    scope: string,
    index: string,
    key: Record<string, unknown>,
  ): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.cursorKey, iv)
    const payload = Buffer.from(JSON.stringify({ scope, index, key }), 'utf8')
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()])
    const tag = cipher.getAuthTag()
    return [
      'v1',
      iv.toString('base64url'),
      ciphertext.toString('base64url'),
      tag.toString('base64url'),
    ].join('.')
  }

  /** Decodes and authenticates a cursor against one expected scope and index.
   *
   * @param cursor Opaque signed cursor.
   * @param scope Expected semantic pagination scope.
   * @param index Expected DynamoDB index identity.
   * @returns The authenticated cursor payload.
   */
  private decodeCursor(cursor: string, scope: string, index: string): TriageCursorPayload {
    const [version, ivText, ciphertextText, tagText, extra] = cursor.split('.')
    if (!version || !ivText || !ciphertextText || !tagText || extra !== undefined || version !== 'v1') {
      throw invalidCursor()
    }
    let iv: Buffer
    let ciphertext: Buffer
    let tag: Buffer
    try {
      iv = Buffer.from(ivText, 'base64url')
      ciphertext = Buffer.from(ciphertextText, 'base64url')
      tag = Buffer.from(tagText, 'base64url')
    } catch (error) {
      throw new TriageError(400, 'InvalidTriageCursor', 'The triage cursor is invalid.', {
        cause: error,
      })
    }
    try {
      if (iv.length !== 12 || tag.length !== 16) throw invalidCursor()
      const decipher = createDecipheriv('aes-256-gcm', this.cursorKey, iv)
      decipher.setAuthTag(tag)
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      const value: unknown = JSON.parse(plaintext.toString('utf8'))
      if (
        !isRecord(value) ||
        value.scope !== scope ||
        value.index !== index ||
        !isRecord(value.key)
      ) {
        throw invalidCursor()
      }
      return { scope, index, key: value.key }
    } catch (error) {
      if (error instanceof TriageError) throw error
      throw new TriageError(400, 'InvalidTriageCursor', 'The triage cursor is invalid.', {
        cause: error,
      })
    }
  }
}

/** Treats unknown transaction failures as ambiguous until the durable receipt proves otherwise. */
function isAmbiguousTriageMutationError(error: unknown): boolean {
  return !(error instanceof TriageError)
}

/** Resolves current canonical fields before a stored Triage projection is filtered or returned. */
async function refreshCanonicalWorkItemProjection(
  entry: TriageEntry,
  readCanonicalWorkItem: TriageCanonicalWorkItemReader,
): Promise<TriageEntry> {
  if (!entry.canonicalWorkItem) return entry
  const current = await readCanonicalWorkItem(
    entry.workspaceId,
    entry.canonicalWorkItem.teamId,
    entry.canonicalWorkItem.workItemId,
  )
  if (!current) {
    const withoutCanonicalWorkItem = { ...entry }
    delete withoutCanonicalWorkItem.canonicalWorkItem
    return withoutCanonicalWorkItem
  }
  return mergeCanonicalWorkItemProjection(entry, current)
}

/** Replaces optional canonical fields without retaining stale projection values. */
function mergeCanonicalWorkItemProjection(
  entry: TriageEntry,
  current: Pick<TriageWorkItemReference, 'projectId' | 'workItemTypeId'>,
): TriageEntry {
  if (!entry.canonicalWorkItem) return entry
  const canonicalWorkItem = { ...entry.canonicalWorkItem }
  if (current.projectId === undefined) {
    delete canonicalWorkItem.projectId
  } else {
    canonicalWorkItem.projectId = current.projectId
  }
  if (current.workItemTypeId === undefined) {
    delete canonicalWorkItem.workItemTypeId
  } else {
    canonicalWorkItem.workItemTypeId = current.workItemTypeId
  }
  return { ...entry, canonicalWorkItem }
}

/** Reads one queue page's canonical rows with bounded strong-read concurrency.
 *
 * @param documentClient Request Intake DocumentClient.
 * @param tableName Request Intake table containing canonical Triage rows.
 * @param keys Base-table keys returned by the KEYS_ONLY queue index.
 * @param workspaceId Requested Workspace scope.
 * @param teamId Requested Team scope.
 * @param input Queue filters applied only after the canonical read.
 * @param ownerUserId Normalized owner filter re-checked against each canonical row.
 * @param now Shared queue evaluation instant.
 * @param readCanonicalWorkItem Optional reader for current canonical Work Item projections.
 * @returns Canonical entries that survive permission-safe projection and filters, in index order.
 */
async function readCanonicalQueueEntries(
  documentClient: DynamoDBDocumentClient,
  tableName: string,
  keys: readonly { scopeKey: string; recordKey: string }[],
  workspaceId: string,
  teamId: string,
  input: TriageEntryListInput,
  ownerUserId: string | undefined,
  now: Date,
  readCanonicalWorkItem?: TriageCanonicalWorkItemReader,
): Promise<TriageEntry[]> {
  const results: Array<TriageEntry | undefined> = Array.from({ length: keys.length })
  let nextIndex = 0
  const workerCount = Math.min(TRIAGE_CANONICAL_READ_CONCURRENCY, keys.length)

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex
      nextIndex += 1
      const key = keys[index]
      if (!key) return

      const read = await documentClient.send(new GetCommand({
        TableName: tableName,
        Key: key,
        ConsistentRead: true,
      }))
      if (read.Item === undefined) continue
      const entry = decodeTriageEntryRow(read.Item, key)
      if (!entry) {
        throw new TriageError(
          500,
          'InvalidTriageEntry',
          'The stored triage entry is invalid.',
        )
      }
      if (entry.workspaceId !== workspaceId || entry.teamId !== teamId) {
        throw new TriageError(
          500,
          'InvalidTriageEntry',
          'The stored triage entry is outside the requested queue scope.',
        )
      }
      const refreshedEntry = readCanonicalWorkItem
        ? await refreshCanonicalWorkItemProjection(entry, readCanonicalWorkItem)
        : entry
      const boundaryEntry = redactExpiredTriageEntry(refreshedEntry, now.toISOString())
      if (!matchesQueueFilter(boundaryEntry, workspaceId, teamId, input, ownerUserId, now)) continue
      results[index] = projectTriageEntryForResponse(boundaryEntry, now.toISOString())
    }
  }))

  return results.filter((entry): entry is TriageEntry => entry !== undefined)
}

/**
 * Derives the source identity of a webhook event.
 *
 * @param endpointId - Inbound webhook endpoint ID.
 * @param eventId - Sender's event ID.
 * @returns Source ID unique per endpoint and event.
 */
function createWebhookTriageSourceId(endpointId: string, eventId: string): string {
  return `${requireText(endpointId, 'Webhook endpoint ID', 200)}:${requireText(eventId, 'Webhook event ID', 200)}`
}

/**
 * Builds the source ID of an Agent Run entry. It is the run ID alone, so a run that stalled and
 * later failed keeps its first entry instead of opening a second one.
 *
 * @param input - Agent Run entry content.
 * @returns The run ID.
 */
function createAgentRunTriageSourceId(input: Pick<CreateAgentRunTriageEntryInput, 'runId' | 'reason'>): string {
  if (input.reason !== 'failed' && input.reason !== 'stalled') {
    throw new TriageError(400, 'InvalidTriageInput', 'Agent Run triage reason is invalid.')
  }
  return requireText(input.runId, 'Agent Run ID', 200)
}

/**
 * Creates an initial entry for a failed or stalled coding-agent run.
 *
 * The requester is the agent, not a guest, and there is no channel to reply on, so
 * request-information keeps failing closed like a webhook entry.
 *
 * @param workspaceId - Owning Workspace ID.
 * @param teamId - Team of the run.
 * @param input - Validated entry content.
 * @param entryId - New entry ID.
 * @param now - Admission time.
 * @returns The normalized entry before Team configuration is applied.
 */
function createAgentRunEntry(
  workspaceId: string,
  teamId: string,
  input: CreateAgentRunTriageEntryInput,
  entryId: string,
  now: string,
): TriageEntry {
  const permission: TriagePermission = {
    visibility: 'full',
    canReply: false,
    guestVisible: false,
    checkedAt: now,
  }
  const routingReason = input.reason === 'failed'
    ? 'Filed because a coding-agent run failed.'
    : 'Filed because a coding-agent run stalled.'
  return {
    schemaVersion: TRIAGE_ENTRY_SCHEMA_VERSION,
    id: requireIdentifier(entryId, 'Triage entry ID'),
    workspaceId: requireWorkspaceId(workspaceId),
    source: { kind: 'agent-run', sourceId: createAgentRunTriageSourceId(input) },
    sourcePreview: {
      title: requireText(input.title, 'Agent Run entry title', 500),
      body: requireText(input.body, 'Agent Run entry body', 8_000, true),
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: {
      displayName: requireText(input.agentName, 'Agent name', 300),
      externalId: requireText(input.assigneeUserId, 'Agent Run assignee', 300),
      guest: false,
    },
    receivedAt: now,
    lastActivityAt: now,
    state: 'pending',
    routing: {
      reason: routingReason,
      candidates: [{
        teamId,
        ...(input.projectId ? { projectId: requireIdentifier(input.projectId, 'Project ID') } : {}),
        reason: routingReason,
        permitted: true,
      }],
    },
    teamId,
    ...(input.projectId ? { projectId: requireIdentifier(input.projectId, 'Project ID') } : {}),
    permission,
    retention: { expiresAt: now },
    capabilities: createTriageCapabilities({ state: 'pending', permission }),
    events: [{
      id: `created:1:${now}`,
      type: 'created',
      actorId: requireUserId('agent-run-triage', 'Triage actor ID'),
      summary: input.reason === 'failed' ? 'A failed coding-agent run entered triage.' : 'A stalled coding-agent run entered triage.',
      createdAt: now,
    }],
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Creates an initial entry from a signed inbound webhook envelope.
 *
 * The requester is an external guest, and replies stay unavailable until a reply
 * adapter exists for webhooks, so request-information keeps failing closed.
 *
 * @param workspaceId - Owning Workspace ID.
 * @param teamId - Team the endpoint routes to.
 * @param endpoint - Verified inbound webhook endpoint.
 * @param input - Validated webhook envelope.
 * @param entryId - New entry ID.
 * @param now - Admission time.
 * @returns The normalized entry before Team configuration is applied.
 */
function createWebhookEntry(
  workspaceId: string,
  teamId: string,
  endpoint: TriageWebhookEndpointReference,
  input: CreateWebhookTriageEntryInput,
  entryId: string,
  now: string,
): TriageEntry {
  const permission: TriagePermission = {
    visibility: 'full',
    canReply: false,
    guestVisible: false,
    checkedAt: now,
  }
  const routingReason = `Received by inbound webhook "${requireText(endpoint.name, 'Webhook endpoint name', 200)}".`
  return {
    schemaVersion: TRIAGE_ENTRY_SCHEMA_VERSION,
    id: requireIdentifier(entryId, 'Triage entry ID'),
    workspaceId: requireWorkspaceId(workspaceId),
    source: {
      kind: 'webhook',
      sourceId: createWebhookTriageSourceId(endpoint.id, input.eventId),
      connectorId: endpoint.id,
    },
    sourcePreview: {
      title: requireText(input.title, 'Webhook title', 500),
      body: requireText(input.body, 'Webhook body', 8_000, true),
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: {
      displayName: requireText(input.requesterDisplayName, 'Requester display name', 300),
      ...(input.requesterEmail ? { email: requireEmail(input.requesterEmail) } : {}),
      guest: true,
    },
    receivedAt: now,
    lastActivityAt: now,
    state: 'pending',
    routing: {
      reason: routingReason,
      candidates: [{ teamId, reason: routingReason, permitted: true }],
    },
    teamId,
    permission,
    retention: { expiresAt: now },
    capabilities: createTriageCapabilities({ state: 'pending', permission }),
    events: [{
      id: `created:1:${now}`,
      type: 'created',
      actorId: requireUserId(`inbound-webhook:${endpoint.id}`, 'Triage actor ID'),
      summary: 'An inbound webhook entered triage.',
      createdAt: now,
    }],
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }
}

/** Creates an initial manual handoff entry. */
function createManualEntry(
  workspaceId: string,
  teamId: string,
  actor: TriageActor,
  input: CreateManualTriageEntryInput,
  entryId: string,
  now: string,
): TriageEntry {
  const permission: TriagePermission = {
    visibility: 'full',
    canReply: false,
    guestVisible: false,
    checkedAt: now,
  }
  const entry: TriageEntry = {
    schemaVersion: TRIAGE_ENTRY_SCHEMA_VERSION,
    id: requireIdentifier(entryId, 'Triage entry ID'),
    workspaceId: requireWorkspaceId(workspaceId),
    source: { kind: 'manual-handoff', sourceId: requireText(input.sourceId, 'Source ID', 500) },
    sourcePreview: {
      title: requireText(input.title, 'Manual handoff title', 500),
      body: requireText(input.body, 'Manual handoff body', 8_000, true),
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: {
      displayName: requireText(input.requesterDisplayName, 'Requester display name', 300),
      ...(input.requesterEmail
        ? { email: requireEmail(input.requesterEmail) }
        : {}),
      guest: false,
    },
    receivedAt: now,
    lastActivityAt: now,
    state: 'pending',
    routing: {
      reason: requireText(input.routingReason, 'Routing reason', 2_000),
      candidates: [{
        teamId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        reason: input.routingReason,
        permitted: true,
      }],
    },
    teamId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.ownerUserId ? { ownerUserId: requireUserId(input.ownerUserId, 'Owner user ID') } : {}),
    permission,
    ...(input.slaPolicyId && input.slaDueAt
      ? {
          sla: {
            policyId: input.slaPolicyId,
            dueAt: requireIsoInstant(input.slaDueAt, 'SLA due time'),
            ...(input.escalationDueAt
              ? { escalationDueAt: requireIsoInstant(input.escalationDueAt, 'Escalation due time') }
              : {}),
          },
        }
      : {}),
    retention: { expiresAt: requireIsoInstant(input.retentionExpiresAt, 'Retention deadline') },
    capabilities: createTriageCapabilities({ state: 'pending', permission }),
    events: [{
      id: `created:1:${now}`,
      type: 'created',
      actorId: requireUserId(actor.id, 'Triage actor ID'),
      summary: 'A manual handoff entered triage.',
      createdAt: now,
    }],
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }
  return entry
}

/** Creates one operator action from a bulk operation and target revision. */
function createBulkAction(
  target: TriageBulkTarget,
  operation: TriageBulkOperation,
): TriageActionInput {
  if (operation.action === 'assign') {
    return {
      action: 'assign',
      expectedRevision: target.expectedRevision,
      ownerUserId: operation.ownerUserId,
      ...(operation.projectId === undefined ? {} : { projectId: operation.projectId }),
    }
  }
  if (operation.action === 'decline') {
    return {
      action: 'decline',
      expectedRevision: target.expectedRevision,
      reason: operation.reason,
    }
  }
  return {
    action: 'snooze',
    expectedRevision: target.expectedRevision,
    until: operation.until,
  }
}

/** Returns whether an entry matches post-read queue filters. */
function matchesQueueFilter(
  entry: TriageEntry,
  workspaceId: string,
  teamId: string,
  input: TriageEntryListInput,
  ownerUserId: string | undefined,
  now: Date,
): boolean {
  if (entry.workspaceId !== workspaceId || entry.teamId !== teamId) return false
  if (
    input.visibleProjectIds !== undefined &&
    (entry.projectId === undefined || !input.visibleProjectIds.includes(entry.projectId))
  ) return false
  if (input.state && entry.state !== input.state) return false
  if (input.sourceKind && entry.source.kind !== input.sourceKind) return false
  if (
    input.workItemTypeId &&
    (!entry.canonicalWorkItem ||
      (entry.canonicalWorkItem.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID) !== input.workItemTypeId)
  ) return false
  const normalizedEntryOwner = entry.ownerUserId?.trim().toLowerCase()
  if (ownerUserId === 'UNOWNED' && normalizedEntryOwner !== undefined) return false
  if (ownerUserId && ownerUserId !== 'UNOWNED' && normalizedEntryOwner !== ownerUserId) return false
  if (input.query && !matchesQueueQuery(entry, input.query, input.visibleProjectIds)) return false
  if (input.sla && resolveQueueSlaFilter(entry, now) !== input.sla) return false
  return true
}

/** Matches bounded queue search text against safe source and routing metadata. */
function matchesQueueQuery(
  entry: TriageEntry,
  query: string,
  visibleProjectIds: readonly string[] | undefined,
): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase('en-US')
  if (!normalizedQuery) return true
  const canViewContent = entry.permission.visibility === 'full'
  const canViewMetadata = entry.permission.visibility !== 'denied'
  const canViewInternalContext = entry.capabilities.canViewInternalContext
  const visibleRoutingCandidates = visibleProjectIds === undefined
    ? entry.routing.candidates
    : entry.routing.candidates.filter((candidate) =>
        candidate.projectId !== undefined && visibleProjectIds.includes(candidate.projectId)
      )
  return [
    canViewMetadata ? entry.sourcePreview.title : undefined,
    canViewContent ? entry.sourcePreview.body : undefined,
    canViewMetadata ? entry.sourcePreview.channelLabel : undefined,
    canViewMetadata ? entry.source.provider : undefined,
    canViewMetadata ? entry.requester.displayName : undefined,
    canViewMetadata ? entry.ownerUserId : undefined,
    ...(canViewInternalContext
      ? visibleRoutingCandidates.flatMap((candidate) => [
          candidate.teamId,
          candidate.projectId,
          candidate.reason,
        ])
      : []),
  ].some((value) => value?.toLocaleLowerCase('en-US').includes(normalizedQuery))
}

/** Derives the same persisted/deadline SLA state used by the Web queue. */
function resolveQueueSlaFilter(
  entry: TriageEntry,
  now: Date,
): TriageQueueSlaFilter {
  if (entry.sla?.breachedAt) return 'breached'
  if (entry.state === 'snoozed' || !entry.sla) return 'paused'
  const dueAt = Date.parse(entry.sla.dueAt)
  if (!Number.isFinite(dueAt)) return 'on-track'
  const remainingMilliseconds = dueAt - now.getTime()
  if (remainingMilliseconds <= 0) return 'breached'
  return remainingMilliseconds <= 4 * 60 * 60 * 1_000 ? 'due-soon' : 'on-track'
}

/** Removes duplicate condition checks when an action's current and destination scopes coincide. */
function dedupeTriageConditionChecks(items: TriageTransactionItems): TriageTransactionItems {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = triageConditionCheckKey(item)
    if (key === undefined) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Returns the physical identity of one DynamoDB condition check. */
function triageConditionCheckKey(
  item: TriageTransactionItems[number],
): string | undefined {
  const condition = item.ConditionCheck
  if (!condition?.TableName || !condition.Key) return undefined
  return JSON.stringify([condition.TableName, condition.Key])
}

/** Creates a filter- and index-bound queue cursor scope. */
function createQueueCursorScope(
  workspaceId: string,
  teamId: string,
  input: TriageEntryListInput,
  indexKind: 'team' | 'owner',
): string {
  return createTriageInputFingerprint({
    workspaceId,
    teamId,
    indexKind,
    state: input.state,
    sourceKind: input.sourceKind,
    ownerUserId: input.ownerUserId,
    visibleProjectIds: input.visibleProjectIds === undefined
      ? undefined
      : [...input.visibleProjectIds].sort(),
    query: input.query,
    sla: input.sla,
    workItemTypeId: input.workItemTypeId,
  })
}

/** Creates a Team configuration primary key. */
function createConfigurationKey(
  workspaceId: string,
  teamId: string,
): { scopeKey: string; recordKey: string } {
  return {
    scopeKey: createWorkspaceScopeKey(workspaceId),
    recordKey: `TRIAGE_CONFIG#TEAM#${requireIdentifier(teamId, 'Team ID')}`,
  }
}

/** Creates the digest-based receipt key for one Team configuration replacement.
 *
 * @param workspaceId The owning Workspace ID.
 * @param teamId The configured Team ID.
 * @param idempotencyKey The caller-selected settings operation key.
 * @returns A bounded DynamoDB receipt primary key.
 */
function createConfigurationReceiptKey(
  workspaceId: string,
  teamId: string,
  idempotencyKey: string,
): { scopeKey: string; recordKey: 'RECEIPT' } {
  return createTriageReceiptKey(
    workspaceId,
    teamId,
    'configuration-update',
    idempotencyKey,
  )
}

/** Creates a transaction guard for one evaluated configuration snapshot.
 *
 * @param tableName Request Intake table containing Team configuration.
 * @param workspaceId Owning Workspace identifier.
 * @param teamId Configured Team identifier.
 * @param storedConfiguration Persisted snapshot, or undefined for a revision-zero default.
 * @returns A revision or non-existence condition for the source transaction.
 */
function createConfigurationSnapshotCondition(
  tableName: string,
  workspaceId: string,
  teamId: string,
  storedConfiguration: TriageConfiguration | undefined,
): TriageTransactionItems[number] {
  const key = createConfigurationKey(workspaceId, teamId)
  return storedConfiguration
    ? {
        ConditionCheck: {
          TableName: tableName,
          Key: key,
          ConditionExpression: '#configuration.#revision = :expectedRevision',
          ExpressionAttributeNames: {
            '#configuration': 'configuration',
            '#revision': 'revision',
          },
          ExpressionAttributeValues: {
            ':expectedRevision': storedConfiguration.revision,
          },
        },
      }
    : {
        ConditionCheck: {
          TableName: tableName,
          Key: key,
          ConditionExpression: 'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
        },
      }
}

/** Creates safe defaults before a Team has persisted settings. */
function createDefaultConfiguration(
  workspaceId: string,
  teamId: string,
  now: string,
): TriageConfiguration {
  return {
    schemaVersion: TRIAGE_CONFIGURATION_SCHEMA_VERSION,
    workspaceId,
    teamId,
    rules: [],
    rotations: [],
    slaPolicies: [],
    allowedBulkActions: ['assign', 'decline', 'snooze'],
    retentionDays: 365,
    revision: 0,
    updatedAt: now,
  }
}

/** Rejects a manual retry that moved outside the Project authorized by the HTTP boundary. */
function requireSamePreparedManualProject(
  input: CreateManualTriageEntryInput,
  entry: TriageEntry,
): void {
  if (input.projectId !== entry.projectId) {
    throw new TriageError(
      409,
      'TriageConfigurationConflict',
      'Triage routing changed while the handoff was created. Retry the request.',
    )
  }
}

/**
 * Keeps an Agent Run entry inside its Work Item's Project. Readers of another Project must not see
 * the Work Item's title and path, so a routing rule that moves the entry is refused.
 *
 * @param input - Agent Run entry input.
 * @param entry - Entry after routing.
 */
function requireAgentRunProject(
  input: CreateAgentRunTriageEntryInput,
  entry: TriageEntry,
): void {
  if (input.projectId !== entry.projectId) {
    throw new TriageError(
      409,
      'TriageAdmissionProjectChanged',
      'A Triage routing rule moves this Agent Run entry to another Project.',
    )
  }
}

/** Validates configuration relationships and bounds. */
function validateConfigurationInput(
  teamId: string,
  input: UpdateTriageConfigurationInput,
): void {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new TriageError(400, 'InvalidTriageConfiguration', 'The settings revision is invalid.')
  }
  if (
    !Array.isArray(input.allowedBulkActions) ||
    new Set(input.allowedBulkActions).size !== input.allowedBulkActions.length ||
    !input.allowedBulkActions.every(isTriageBulkActionName)
  ) {
    throw new TriageError(
      400,
      'InvalidTriageConfiguration',
      'Allowed bulk actions are invalid.',
    )
  }
  requirePositiveInteger(input.retentionDays, 'Retention days', 3_650)
  const ruleIds = new Set<string>()
  const rotationIds = new Set(input.rotations.map((rotation) => rotation.id))
  if (rotationIds.size !== input.rotations.length) {
    throw new TriageError(400, 'InvalidTriageConfiguration', 'Rotation IDs must be unique.')
  }
  const slaPolicyIds = new Set(input.slaPolicies.map((policy) => policy.id))
  if (slaPolicyIds.size !== input.slaPolicies.length) {
    throw new TriageError(400, 'InvalidTriageConfiguration', 'SLA policy IDs must be unique.')
  }
  for (const rule of input.rules) {
    if (ruleIds.has(rule.id)) {
      throw new TriageError(400, 'InvalidTriageConfiguration', 'Routing rule IDs must be unique.')
    }
    ruleIds.add(rule.id)
    if (rule.teamId !== teamId) {
      throw new TriageError(400, 'InvalidTriageConfiguration', 'A routing rule targets another Team.')
    }
    if (rule.owner.type === 'rotation' && !rotationIds.has(rule.owner.rotationId)) {
      throw new TriageError(400, 'InvalidTriageConfiguration', 'A routing rotation is missing.')
    }
  }
  for (const rotation of input.rotations) {
    if (rotation.memberUserIds.length < 1 || new Set(rotation.memberUserIds).size !== rotation.memberUserIds.length) {
      throw new TriageError(400, 'InvalidTriageConfiguration', 'Rotation members are invalid.')
    }
    if (!Number.isSafeInteger(rotation.nextIndex) || rotation.nextIndex < 0 ||
      rotation.nextIndex >= rotation.memberUserIds.length) {
      throw new TriageError(400, 'InvalidTriageConfiguration', 'Rotation cursor is invalid.')
    }
    for (const memberUserId of rotation.memberUserIds) {
      requireUserId(memberUserId, 'Rotation member ID')
    }
  }
}

/** Normalizes configuration-owned member identifiers before validation and persistence.
 *
 * @param input The validated settings replacement.
 * @returns A detached settings replacement with canonical rotation member keys.
 */
function normalizeTriageConfigurationInput(
  input: UpdateTriageConfigurationInput,
): UpdateTriageConfigurationInput {
  return {
    ...input,
    rotations: input.rotations.map((rotation) => ({
      ...rotation,
      memberUserIds: rotation.memberUserIds.map((memberUserId) =>
        memberUserId.trim().toLowerCase()
      ),
    })),
  }
}

/** Compares ordered text values without allowing a settings write to reset a live cursor.
 *
 * @param first First ordered collection.
 * @param second Second ordered collection.
 * @returns Whether both collections contain the same values in the same order.
 */
function sameTextArray(first: readonly string[], second: readonly string[]): boolean {
  return first.length === second.length && first.every((value, index) => value === second[index])
}

/** Decodes one Team configuration row and rejects corrupt or cross-scope state.
 *
 * @param value The untrusted DynamoDB item read from the expected primary key.
 * @param workspaceId The Workspace requested by the caller.
 * @param teamId The Team requested by the caller.
 * @returns The validated configuration, or undefined when no row exists.
 */
export function decodeTriageConfigurationRow(
  value: unknown,
  workspaceId: string,
  teamId: string,
): TriageConfiguration | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || value.entryType !== 'triage-configuration') {
    throw invalidStoredConfiguration()
  }
  const configuration = decodeTriageConfiguration(value.configuration)
  if (
    !configuration ||
    configuration.workspaceId !== workspaceId ||
    configuration.teamId !== teamId ||
    value.revision !== configuration.revision
  ) {
    throw invalidStoredConfiguration()
  }
  const withRotationCursors = applyPersistedRotationCursors(
    configuration,
    value.rotationCursors,
  )
  if (!withRotationCursors) throw invalidStoredConfiguration()
  return withRotationCursors
}

/** Applies the operational owner-rotation cursors without changing policy revision.
 *
 * @param configuration The validated policy snapshot.
 * @param value The optional persisted cursor map.
 * @returns The effective configuration, or undefined for an invalid cursor map.
 */
function applyPersistedRotationCursors(
  configuration: TriageConfiguration,
  value: unknown,
): TriageConfiguration | undefined {
  if (value === undefined) return configuration
  if (!isRecord(value)) return undefined
  if (Object.keys(value).length !== configuration.rotations.length) return undefined
  const rotations: TriageOwnerRotation[] = []
  for (const rotation of configuration.rotations) {
    const cursor = value[rotation.id]
    if (!isNonNegativeInteger(cursor) || cursor >= rotation.memberUserIds.length) {
      return undefined
    }
    rotations.push({ ...rotation, nextIndex: cursor })
  }
  const knownRotationIds = new Set(configuration.rotations.map((rotation) => rotation.id))
  if (Object.keys(value).some((rotationId) => !knownRotationIds.has(rotationId))) {
    return undefined
  }
  return { ...configuration, rotations }
}

/** Decodes one immutable Team configuration replacement receipt.
 *
 * @param value The untrusted DynamoDB item.
 * @returns The validated receipt or undefined for malformed data.
 */
function decodeConfigurationReceipt(
  value: unknown,
): StoredTriageConfigurationReceipt | undefined {
  if (
    !isRecord(value) ||
    value.entryType !== 'triage-configuration-receipt' ||
    typeof value.workspaceId !== 'string' ||
    typeof value.teamId !== 'string' ||
    typeof value.inputFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.inputFingerprint) ||
    typeof value.expiresAt !== 'number' ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt < 1
  ) return undefined
  const configuration = decodeTriageConfiguration(value.configuration)
  if (
    !configuration ||
    configuration.workspaceId !== value.workspaceId ||
    configuration.teamId !== value.teamId
  ) return undefined
  return {
    workspaceId: value.workspaceId,
    teamId: value.teamId,
    inputFingerprint: value.inputFingerprint,
    configuration,
  }
}

/** Deeply decodes one persisted Team configuration without trusting nested values.
 *
 * @param value The untrusted configuration attribute.
 * @returns A detached validated configuration, or undefined for malformed state.
 */
function decodeTriageConfiguration(value: unknown): TriageConfiguration | undefined {
  if (
    !isRecord(value) ||
    value.schemaVersion !== TRIAGE_CONFIGURATION_SCHEMA_VERSION ||
    !isWorkspaceId(value.workspaceId) ||
    !isIdentifier(value.teamId) ||
    !Array.isArray(value.rules) ||
    !Array.isArray(value.rotations) ||
    !Array.isArray(value.slaPolicies) ||
    !Array.isArray(value.allowedBulkActions) ||
    new Set(value.allowedBulkActions).size !== value.allowedBulkActions.length ||
    !value.allowedBulkActions.every(isTriageBulkActionName) ||
    !isPositiveInteger(value.retentionDays, 3_650) ||
    !isPositiveInteger(value.revision, Number.MAX_SAFE_INTEGER) ||
    !isIsoInstant(value.updatedAt)
  ) return undefined

  const rules: TriageRoutingRule[] = []
  for (const candidate of value.rules) {
    const rule = decodeRoutingRule(candidate)
    if (!rule) return undefined
    rules.push(rule)
  }
  const rotations: TriageOwnerRotation[] = []
  for (const candidate of value.rotations) {
    const rotation = decodeOwnerRotation(candidate)
    if (!rotation) return undefined
    rotations.push(rotation)
  }
  const slaPolicies: TriageSlaPolicy[] = []
  for (const candidate of value.slaPolicies) {
    const policy = decodeSlaPolicy(candidate)
    if (!policy) return undefined
    slaPolicies.push(policy)
  }
  const input: UpdateTriageConfigurationInput = {
    allowedBulkActions: [...value.allowedBulkActions],
    expectedRevision: value.revision - 1,
    retentionDays: value.retentionDays,
    rotations,
    rules,
    slaPolicies,
  }
  try {
    validateConfigurationInput(value.teamId, input)
  } catch {
    return undefined
  }
  return {
    schemaVersion: TRIAGE_CONFIGURATION_SCHEMA_VERSION,
    workspaceId: value.workspaceId,
    teamId: value.teamId,
    rules,
    rotations,
    slaPolicies,
    allowedBulkActions: [...value.allowedBulkActions],
    retentionDays: value.retentionDays,
    revision: value.revision,
    updatedAt: value.updatedAt,
  }
}

/** Decodes one persisted routing rule.
 *
 * @param value The untrusted rule value.
 * @returns A detached rule, or undefined when any nested field is invalid.
 */
function decodeRoutingRule(value: unknown): TriageRoutingRule | undefined {
  if (
    !isRecord(value) ||
    !isIdentifier(value.id) ||
    !isBoundedText(value.name, 200) ||
    typeof value.enabled !== 'boolean' ||
    !isNonNegativeInteger(value.order) ||
    !Array.isArray(value.sourceKinds) ||
    !value.sourceKinds.every(isTriageSourceKind) ||
    !Array.isArray(value.keywords) ||
    !value.keywords.every((keyword) => isBoundedText(keyword, 200)) ||
    !isIdentifier(value.teamId)
  ) return undefined
  const owner = decodeOwnerStrategy(value.owner)
  if (!owner || value.projectId !== undefined && !isIdentifier(value.projectId)) return undefined
  return {
    id: value.id,
    name: value.name,
    enabled: value.enabled,
    order: value.order,
    sourceKinds: [...value.sourceKinds],
    keywords: [...value.keywords],
    teamId: value.teamId,
    ...(value.projectId === undefined ? {} : { projectId: value.projectId }),
    owner,
  }
}

/** Decodes one persisted routing owner strategy.
 *
 * @param value The untrusted owner strategy.
 * @returns A detached supported strategy, or undefined for malformed input.
 */
function decodeOwnerStrategy(value: unknown): TriageOwnerStrategy | undefined {
  if (!isRecord(value)) return undefined
  if (value.type === 'unowned') return { type: 'unowned' }
  if (value.type === 'fixed' && isUserId(value.ownerUserId)) {
    return { type: 'fixed', ownerUserId: value.ownerUserId.toLowerCase() }
  }
  if (value.type === 'rotation' && isIdentifier(value.rotationId)) {
    return { type: 'rotation', rotationId: value.rotationId }
  }
  return undefined
}

/** Decodes one persisted owner rotation.
 *
 * @param value The untrusted rotation value.
 * @returns A detached bounded rotation, or undefined for malformed input.
 */
function decodeOwnerRotation(value: unknown): TriageOwnerRotation | undefined {
  if (
    !isRecord(value) ||
    !isIdentifier(value.id) ||
    !isBoundedText(value.name, 200) ||
    !Array.isArray(value.memberUserIds) ||
    value.memberUserIds.length < 1 ||
    !value.memberUserIds.every(isUserId) ||
    !isNonNegativeInteger(value.nextIndex) ||
    value.nextIndex >= value.memberUserIds.length
  ) return undefined
  return {
    id: value.id,
    name: value.name,
    memberUserIds: value.memberUserIds.map((memberUserId) => memberUserId.toLowerCase()),
    nextIndex: value.nextIndex,
  }
}

/** Decodes one persisted response and escalation policy.
 *
 * @param value The untrusted SLA policy value.
 * @returns A detached bounded policy, or undefined for malformed input.
 */
function decodeSlaPolicy(value: unknown): TriageSlaPolicy | undefined {
  if (
    !isRecord(value) ||
    !isIdentifier(value.id) ||
    !isBoundedText(value.name, 200) ||
    !Array.isArray(value.sourceKinds) ||
    !value.sourceKinds.every(isTriageSourceKind) ||
    !isPositiveInteger(value.responseMinutes, 525_600) ||
    value.escalationMinutes !== undefined &&
      !isPositiveInteger(value.escalationMinutes, 525_600) ||
    value.escalationOwnerUserId !== undefined && !isUserId(value.escalationOwnerUserId)
  ) return undefined
  return {
    id: value.id,
    name: value.name,
    sourceKinds: [...value.sourceKinds],
    responseMinutes: value.responseMinutes,
    ...(value.escalationMinutes === undefined
      ? {}
      : { escalationMinutes: value.escalationMinutes }),
    ...(value.escalationOwnerUserId === undefined
      ? {}
      : { escalationOwnerUserId: value.escalationOwnerUserId.toLowerCase() }),
  }
}

/** Creates a stable storage-corruption error for persisted Team settings.
 *
 * @returns A fail-closed internal configuration error.
 */
function invalidStoredConfiguration(): TriageError {
  return new TriageError(
    500,
    'InvalidTriageConfiguration',
    'The stored Triage configuration is invalid.',
  )
}

/** Returns whether a persisted source-kind value is supported.
 *
 * @param value The untrusted source-kind value.
 * @returns Whether the value belongs to the provider-neutral source union.
 */
function isTriageSourceKind(value: unknown): value is TriageSourceKind {
  return value === 'form' || value === 'chat' || value === 'email' ||
    value === 'webhook' || value === 'manual-handoff' || value === 'agent-run'
}

/** Returns whether a persisted value is a bounded non-empty string.
 *
 * @param value The untrusted value.
 * @param maximumLength The maximum accepted UTF-16 length.
 * @returns Whether the value is already normalized and within the bound.
 */
function isBoundedText(value: unknown, maximumLength: number): value is string {
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= maximumLength
}

/** Returns whether a persisted value is a conservative identifier.
 *
 * @param value The untrusted identifier value.
 * @returns Whether the value matches the persisted identifier grammar.
 */
function isIdentifier(value: unknown): value is string {
  return isBoundedText(value, 200) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
}

/** Returns whether a persisted value is a Workspace member identifier.
 *
 * @param value The untrusted member identifier.
 * @returns Whether the value supports the email-shaped member-key grammar.
 */
function isUserId(value: unknown): value is string {
  return isBoundedText(value, 320) && /^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/u.test(value)
}

/** Returns whether a persisted value is a canonical Workspace partition identifier.
 *
 * @param value The untrusted Workspace identifier.
 * @returns Whether the value is bounded and free of control characters.
 */
function isWorkspaceId(value: unknown): value is string {
  return isBoundedText(value, 500) && ![...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 || codePoint === 127
  })
}

/** Returns whether a persisted value is a bounded positive integer.
 *
 * @param value The untrusted numeric value.
 * @param maximum The inclusive upper bound.
 * @returns Whether the value is a positive safe integer within the bound.
 */
function isPositiveInteger(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= 1 && value <= maximum
}

/** Returns whether a persisted value is a non-negative integer.
 *
 * @param value The untrusted numeric value.
 * @returns Whether the value is a non-negative safe integer.
 */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Returns whether a persisted value is a parseable ISO 8601 instant.
 *
 * @param value The untrusted timestamp value.
 * @returns Whether the value is bounded and parseable as an instant.
 */
function isIsoInstant(value: unknown): value is string {
  return isBoundedText(value, 100) && Number.isFinite(Date.parse(value))
}

/** Returns whether an unknown value names one supported bulk operation.
 *
 * @param value The untrusted action name.
 * @returns Whether the value is a supported bulk action name.
 */
function isTriageBulkActionName(
  value: unknown,
): value is TriageBulkOperation['action'] {
  return value === 'assign' || value === 'decline' || value === 'snooze'
}

/** Validates replay protection for one Team configuration replacement.
 *
 * @param value The key and semantic fingerprint supplied by an adapter.
 */
function validateConfigurationIdempotency(value: TriageIdempotency): void {
  requireText(value.key, 'Triage idempotency key', 200)
  if (!/^[a-f0-9]{64}$/u.test(value.fingerprint)) {
    throw new TriageError(
      400,
      'InvalidTriageIdempotency',
      'The Triage input fingerprint is invalid.',
    )
  }
}

/** Decodes a source uniqueness claim. */
function decodeSourceClaim(value: unknown): StoredTriageSourceClaim | undefined {
  if (!isRecord(value) || value.entryType !== 'triage-source-claim' ||
    typeof value.workspaceId !== 'string' || typeof value.entryId !== 'string' ||
    typeof value.inputFingerprint !== 'string') return undefined
  return {
    workspaceId: value.workspaceId,
    entryId: value.entryId,
    inputFingerprint: value.inputFingerprint,
  }
}

/** Decodes an operation receipt and its embedded entry. */
function decodeReceipt(value: unknown): StoredTriageReceipt | undefined {
  if (!isRecord(value) || value.entryType !== 'triage-operation-receipt' ||
    typeof value.workspaceId !== 'string' || typeof value.inputFingerprint !== 'string' ||
    typeof value.entryId !== 'string' ||
    typeof value.resultRevision !== 'number' || !Number.isSafeInteger(value.resultRevision) ||
    value.resultRevision < 1) return undefined
  return {
    workspaceId: value.workspaceId,
    inputFingerprint: value.inputFingerprint,
    entryId: value.entryId,
    resultRevision: value.resultRevision,
  }
}

/** Reads a base-table key from a KEYS_ONLY GSI item. */
function readPrimaryKey(value: unknown): { scopeKey: string; recordKey: string } | undefined {
  if (!isRecord(value) || typeof value.scopeKey !== 'string' || typeof value.recordKey !== 'string') {
    return undefined
  }
  return { scopeKey: value.scopeKey, recordKey: value.recordKey }
}

/** Finds the revision-fenced canonical Triage Entry update in an association transaction.
 *
 * @param items Transaction actions composed for the association.
 * @param tableName Request Intake table name.
 * @param workspaceId Workspace containing the entry.
 * @param entryId Entry whose revision is being advanced.
 * @returns The transaction position of the entry update, or undefined for an invalid composition.
 */
function findTriageEntryRevisionConditionIndex(
  items: TriageTransactionItems,
  tableName: string,
  workspaceId: string,
  entryId: string,
): number | undefined {
  const key = createTriageEntryKey(workspaceId, entryId)
  const index = items.findIndex((item) => {
    const update = item.Update
    return update?.TableName === tableName &&
      update.Key?.scopeKey === key.scopeKey &&
      update.Key?.recordKey === key.recordKey
  })
  return index >= 0 ? index : undefined
}

/** Reads an entry ID from a reverse source association. */
function readAssociationEntryId(value: unknown): string | undefined {
  return isRecord(value) && value.entryType === 'triage-work-item-source' &&
    isIdentifier(value.entryId) ? value.entryId : undefined
}

/** Classifies a conditional DynamoDB conflict. */
function isConditionalConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'ConditionalCheckFailedException') return true
  const conditionalFailureIndexes = readConditionalFailureIndexes(error)
  return conditionalFailureIndexes !== undefined && conditionalFailureIndexes.length > 0
}

/** Reads conditional-failure transaction positions while rejecting mixed infrastructure failures.
 *
 * @param error Untrusted DynamoDB transaction failure.
 * @returns Conditional-failure item indexes, or undefined when the cancellation is not safely classifiable.
 */
function readConditionalFailureIndexes(error: unknown): number[] | undefined {
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return undefined
  const cancellationReasons = Reflect.get(error, 'CancellationReasons')
  if (!Array.isArray(cancellationReasons) || cancellationReasons.length === 0) return undefined
  const indexes: number[] = []
  for (const [index, reason] of cancellationReasons.entries()) {
    const code = isRecord(reason) ? reason.Code : undefined
    if (code === 'ConditionalCheckFailed') {
      indexes.push(index)
      continue
    }
    if (code !== 'None') return undefined
  }
  return indexes
}

/** Maps one association transaction position to its semantic condition category.
 *
 * @param itemIndex Transaction position reported by DynamoDB.
 * @param callerAuthorizationCount Number of caller-supplied authorization conditions.
 * @param customerGraphCount Number of generated Customer root/child conditions.
 * @param customerOperationIndex Optional Customer operation marker position.
 * @param triageEntryRevisionIndex Triage root revision condition position.
 * @returns The condition category, or undefined for an unrecognized transaction item.
 */
function classifyTriageAssociationConditionFailure(
  itemIndex: number,
  callerAuthorizationCount: number,
  customerGraphCount: number,
  customerOperationIndex: number | undefined,
  triageEntryRevisionIndex: number,
): 'authorization' | 'customer-graph' | 'customer-operation' | 'revision' | undefined {
  if (itemIndex < callerAuthorizationCount) return 'authorization'
  const customerGraphStartIndex = callerAuthorizationCount
  if (itemIndex < customerGraphStartIndex + customerGraphCount) return 'customer-graph'
  if (customerOperationIndex === itemIndex) return 'customer-operation'
  if (triageEntryRevisionIndex === itemIndex) return 'revision'
  return undefined
}

/** Classifies a transaction cancellation caused only by expected admission guards.
 *
 * @param error Untrusted DynamoDB transaction failure.
 * @param itemIndexes Transaction positions owned by the admission snapshot.
 * @returns Whether at least one expected guard failed and every other item was unaffected.
 */
function isOnlyConditionalConflictAtAny(
  error: unknown,
  itemIndexes: readonly number[],
): boolean {
  const expectedIndexes = new Set(itemIndexes)
  if (expectedIndexes.size < 1 || [...expectedIndexes].some((itemIndex) =>
    !Number.isSafeInteger(itemIndex) || itemIndex < 0
  ) ||
    !(error instanceof Error) || error.name !== 'TransactionCanceledException') {
    return false
  }
  const cancellationReasons = Reflect.get(error, 'CancellationReasons')
  if (!Array.isArray(cancellationReasons) ||
    [...expectedIndexes].some((itemIndex) => itemIndex >= cancellationReasons.length)) {
    return false
  }
  let hasExpectedConditionalFailure = false
  return cancellationReasons.every((reason, index) => {
    const code = isRecord(reason) ? reason.Code : undefined
    if (code === 'ConditionalCheckFailed' && expectedIndexes.has(index)) {
      hasExpectedConditionalFailure = true
      return true
    }
    return code === 'None'
  }) && hasExpectedConditionalFailure
}

/** Creates a stable invalid-cursor error. */
function invalidCursor(): TriageError {
  return new TriageError(400, 'InvalidTriageCursor', 'The triage cursor is invalid.')
}

/** Reads an optional non-empty environment variable. */
function readEnvironment(name: string): string | undefined {
  const value = loadServerConfig().environment[name]?.trim()
  return value || undefined
}

/** Requires a conservative identifier. */
function requireIdentifier(value: string, label: string): string {
  const identifier = requireText(value, label, 200)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(identifier)) {
    throw new TriageError(400, 'InvalidTriageInput', `${label} is invalid.`)
  }
  return identifier
}

/** Validates optional Customer graph identifiers embedded in a Triage Entry. */
function validateTriageCustomerAssociation(entry: TriageEntry): void {
  if (entry.customerId === undefined && (entry.contactId !== undefined || entry.customerRequestId !== undefined)) {
    throw new TriageError(400, 'InvalidTriageInput', 'A Customer is required when a Contact or Customer Request is associated.')
  }
  if (entry.customerId !== undefined) requireIdentifier(entry.customerId, 'Customer ID')
  if (entry.contactId !== undefined) requireIdentifier(entry.contactId, 'Customer contact ID')
  if (entry.customerRequestId !== undefined) {
    requireIdentifier(entry.customerRequestId, 'Customer Request ID')
  }
}

/** Validates a canonical Workspace identifier that may contain Cognito delimiters. */
function requireWorkspaceId(value: string): string {
  const workspaceId = requireText(value, 'Workspace ID', 500)
  if ([...workspaceId].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 31 || codePoint === 127
  })) {
    throw new TriageError(400, 'InvalidTriageInput', 'Workspace ID is invalid.')
  }
  return workspaceId
}

/** Requires a stable Workspace user identifier, including email-shaped member keys. */
function requireUserId(value: string, label: string): string {
  const identifier = requireText(value, label, 320)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/u.test(identifier)) {
    throw new TriageError(400, 'InvalidTriageInput', `${label} is invalid.`)
  }
  return identifier
}

/** Requires bounded text, optionally allowing empty content. */
function requireText(
  value: string,
  label: string,
  maximumLength: number,
  allowEmpty = false,
): string {
  const normalized = value.trim()
  if ((!allowEmpty && !normalized) || normalized.length > maximumLength) {
    throw new TriageError(400, 'InvalidTriageInput', `${label} is invalid.`)
  }
  return normalized
}

/** Requires one bounded positive integer. */
function requirePositiveInteger(value: number, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TriageError(400, 'InvalidTriageInput', `${label} is invalid.`)
  }
  return value
}

/** Requires a parseable ISO 8601 instant. */
function requireIsoInstant(value: string, label: string): string {
  const instant = new Date(value)
  if (!Number.isFinite(instant.getTime())) {
    throw new TriageError(400, 'InvalidTriageInput', `${label} is invalid.`)
  }
  return instant.toISOString()
}

/** Requires a conservative email address for display and trace only. */
function requireEmail(value: string): string {
  const email = value.trim().toLowerCase()
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
    throw new TriageError(400, 'InvalidTriageInput', 'Requester email is invalid.')
  }
  return email
}

/** Adds whole UTC days to an instant. */
function addDays(value: string, days: number): string {
  const instant = new Date(value)
  instant.setUTCDate(instant.getUTCDate() + days)
  return instant.toISOString()
}

/** Checks whether an untrusted value is a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
