import { createHash, randomUUID } from 'node:crypto'
import {
  CreateTableCommand,
  DescribeTableCommand,
  type DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb'
import {
  type DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb'
import type {
  CreateCustomerContactInput,
  CreateCustomerInput,
  CreateCustomerRequestInput,
  CreateCustomerSavedViewInput,
  Customer,
  CustomerCompletionNotification,
  CustomerContact,
  CustomerDetail,
  CustomerImpactSignal,
  CustomerListInput,
  CustomerPage,
  LinkCustomerRequestProjectInput,
  CustomerRequest,
  CustomerRequestListInput,
  CustomerRequestPage,
  CustomerRetention,
  CustomerRetentionResult,
  CustomerSavedView,
  CustomerSortField,
  CustomerWorkspaceExport,
  CustomerWorkItemSummary,
  ProjectCustomerLinks,
  LinkCustomerRequestWorkItemInput,
  MergeCustomerContactInput,
  MergeCustomerInput,
  MergeCustomerRequestInput,
  UpdateCustomerContactInput,
  UpdateCustomerInput,
  UpdateCustomerRequestInput,
  UpdateCustomerSavedViewInput,
} from '@mukuroji/contracts'
import {
  CUSTOMER_MAX_OPERATION_ROWS,
  CustomerError,
  redactExpiredCustomerData,
} from '../../domain/customer'
import { ProjectCustomerLinkAccumulator } from '../../domain/project-customer-links'
import {
  InMemoryCustomerClient,
  type CustomerAuthorizationConditionChecks,
  type CustomerClient,
  createCustomerIdempotencyRecordId,
  createCustomerListQueryFingerprint,
  matchesCustomer,
  normalizeCustomerListInput,
  type CustomerIdempotencyReceipt,
  type CustomerContactIdempotencyReceipt,
  type CustomerContactDeletionOperation,
  type CustomerContactMergeOperation,
  type CustomerContactOperation,
  type CustomerRequestDeletionOperation,
  type CustomerRetentionClient,
  type CustomerRetentionSweepResult,
  type CustomerRequestIdempotencyReceipt,
  type CustomerWorkItemCompletionResolver,
  type CustomerWorkItemProjectResolver,
  type CustomerWorkspaceState,
} from '../../customers'
import { createMutationAuditEventPut, getConfiguredAuditTableName, type MutationAuditContext } from '../../../audit'
import { CUSTOMER_AUDIT_EVENT_LIMIT, createCustomerAuditEvents, type CustomerAuditMergeHint } from '../../customer-audit'
import {
  createDynamoDbClient,
  wrapDynamoDbDocumentClient,
} from '../../../../infrastructure/aws/dynamodb-client'
import { loadServerConfig } from '../../../../infrastructure/config/server-config'

/** Maximum number of Customer records written alongside one metadata fence. */
const CUSTOMER_TRANSACTION_RECORD_LIMIT = 99

/** Record writes per step of a resumable deletion or merge, leaving room for its audit events. */
const CUSTOMER_BATCH_RECORD_LIMIT = CUSTOMER_TRANSACTION_RECORD_LIMIT - CUSTOMER_AUDIT_EVENT_LIMIT

/** GSI used to wake retention processing for records whose expiry is due. */
const CUSTOMER_RETENTION_INDEX_NAME = 'CustomerRetentionIndex'

/** GSI definitions used to page the Customer directory without materializing the graph. */
const CUSTOMER_DIRECTORY_INDEXES: Record<CustomerSortField, CustomerDirectoryIndex> = {
  name: { indexName: 'CustomerDirectoryNameIndex', sortAttribute: 'customerDirectoryName' },
  tier: { indexName: 'CustomerDirectoryTierIndex', sortAttribute: 'customerDirectoryTier' },
  size: { indexName: 'CustomerDirectorySizeIndex', sortAttribute: 'customerDirectorySize' },
  status: { indexName: 'CustomerDirectoryStatusIndex', sortAttribute: 'customerDirectoryStatus' },
  health: { indexName: 'CustomerDirectoryHealthIndex', sortAttribute: 'customerDirectoryHealth' },
  businessValue: { indexName: 'CustomerDirectoryBusinessValueIndex', sortAttribute: 'customerDirectoryBusinessValue' },
  requestCount: { indexName: 'CustomerDirectoryRequestCountIndex', sortAttribute: 'customerDirectoryRequestCount' },
  openRequestCount: { indexName: 'CustomerDirectoryOpenRequestCountIndex', sortAttribute: 'customerDirectoryOpenRequestCount' },
  updatedAt: { indexName: 'CustomerDirectoryUpdatedAtIndex', sortAttribute: 'customerDirectoryUpdatedAt' },
}

/** Version marker for opaque Customer directory cursors. */
const CUSTOMER_DIRECTORY_CURSOR_VERSION = 2

/** Sparse partition value shared by all Customer retention index rows. */
const CUSTOMER_RETENTION_INDEX_PARTITION = 'CUSTOMER_RETENTION'

/** Maximum number of retention index pages processed by one scheduled invocation. */
const CUSTOMER_RETENTION_MAX_PAGES = 1_000

/** Explicit unbounded read limit reserved for resumable lifecycle operations. */
const CUSTOMER_UNBOUNDED_READ_LIMIT = Number.POSITIVE_INFINITY

/** Physical prefixes used to select one Customer record category. */
const CUSTOMER_RECORD_PREFIX = 'CUSTOMER#'
const CONTACT_RECORD_PREFIX = 'CONTACT#'
const REQUEST_RECORD_PREFIX = 'REQUEST#'
const CUSTOMER_IDEMPOTENCY_RECEIPT_RECORD_PREFIX = 'CUSTOMER_RECEIPT#'
const REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX = 'REQUEST_RECEIPT#'
const CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX = 'CONTACT_RECEIPT#'
const VIEW_RECORD_PREFIX = 'VIEW#'
const NOTIFICATION_RECORD_PREFIX = 'NOTIFICATION#'

/**
 * Options used to construct the DynamoDB-backed Customer adapter.
 *
 * The adapter creates a validated AWS client from the server configuration when
 * callers do not supply an already configured client.
 */
export type DynamoDbCustomerClientOptions = {
  /** Customer table name. */
  tableName?: string
  /** Caller-owned DocumentClient. */
  documentClient?: DynamoDBDocumentClient
  /** Low-level client used when no DocumentClient is supplied. */
  dynamoDbClient?: DynamoDBClient
  /** Whether a missing table may be created against an explicit local endpoint. */
  bootstrapLocalTable?: boolean
  /** Test-replaceable clock. */
  now?: () => Date
  /** Test-replaceable ID generator. */
  id?: () => string
  /** Audit event table; defaults to the configured one. */
  auditTableName?: string
}

/** Request-scoped audit state shared by the writes of one bound client. */
type CustomerAuditBinding = {
  /** Request audit context. */
  context: MutationAuditContext
  /** Event type and entity pairs already recorded, so a resumed multi-step write records them once. */
  recorded: Set<string>
  /** Audit writes waiting for the next transaction of the current write. */
  pending: NonNullable<TransactWriteCommandInput['TransactItems']>
}

/**
 * CustomerClient implementation backed by the Customer single-table DynamoDB store.
 *
 * All persisted operations remain fenced by the workspace metadata revision and
 * use the validated server endpoint configuration.
 *
 * @implements CustomerClient
 */
export class DynamoDbCustomerClient implements CustomerClient, CustomerRetentionClient {
  /** Durable Customer table name. */
  private readonly tableName: string

  /** Document client used for reads and transactions. */
  private readonly documentClient: DynamoDBDocumentClient

  /** Low-level client used for optional local table bootstrap. */
  private readonly dynamoDbClient: DynamoDBClient

  /** Whether local table bootstrap is enabled. */
  private readonly bootstrapLocalTable: boolean

  /** Test-replaceable clock. */
  private readonly now: () => Date

  /** Test-replaceable ID generator. */
  private readonly id: () => string

  /** In-flight local table initialization. */
  private tableReady?: Promise<void>

  /** Audit event table, when audit is configured. */
  private readonly auditTableName: string | undefined

  /** Request-scoped audit state of a client returned by `withAuditContext`. */
  private readonly audit: CustomerAuditBinding | undefined

  /** Options this client was created with, reused by `withAuditContext`. */
  private readonly options: DynamoDbCustomerClientOptions

  /** Creates a DynamoDB-backed Customer client.
   *
   * @param options Adapter configuration and optional test replacements.
   * @param audit Request-scoped audit state; only `withAuditContext` passes it.
   */
  constructor(options: DynamoDbCustomerClientOptions = {}, audit?: CustomerAuditBinding) {
    const serverConfig = loadServerConfig()
    const endpoint = serverConfig.dynamoDbEndpoint
    this.dynamoDbClient = options.dynamoDbClient ?? createDynamoDbClient(serverConfig)
    this.documentClient = options.documentClient ?? wrapDynamoDbDocumentClient(this.dynamoDbClient, {
      marshallOptions: { removeUndefinedValues: true },
    })
    const configuredTableName = options.tableName?.trim() || serverConfig.environment.CUSTOMERS_TABLE_NAME?.trim()
    const localEndpoint = !serverConfig.production && isLocalEndpoint(endpoint)
    const tableName = configuredTableName ?? (localEndpoint ? 'mukuroji-customers-local' : undefined)
    if (!tableName) {
      throw new CustomerError(500, 'CustomerConfigurationMissing', 'CUSTOMERS_TABLE_NAME must be set for durable Customer storage.')
    }
    this.tableName = requireText(tableName, 'Customer table name')
    this.bootstrapLocalTable = options.bootstrapLocalTable ?? localEndpoint
    this.now = options.now ?? (() => new Date())
    this.id = options.id ?? randomUUID
    this.auditTableName = options.auditTableName ?? getConfiguredAuditTableName()
    this.audit = audit
    this.options = options
  }

  /**
   * Returns a client whose Customer graph writes also record audit events for one request.
   *
   * Each write compares the graph before and after it (see `createCustomerAuditEvents`) and
   * commits the events in the first transaction of that write.
   *
   * @param context - Request audit context.
   * @returns A client bound to the request; it shares this client's connections and table.
   */
  withAuditContext(context: MutationAuditContext): DynamoDbCustomerClient {
    if (!this.auditTableName) return this
    return new DynamoDbCustomerClient({
      ...this.options,
      tableName: this.tableName,
      documentClient: this.documentClient,
      dynamoDbClient: this.dynamoDbClient,
      bootstrapLocalTable: this.bootstrapLocalTable,
      now: this.now,
      id: this.id,
      auditTableName: this.auditTableName,
    }, { context, recorded: new Set(), pending: [] })
  }

  /**
   * Prepares the audit events of one graph write for its first transaction.
   *
   * @param workspaceId - Workspace that owns the graph.
   * @param before - Graph before the write.
   * @param after - Graph after the write.
   * @param merge - Customer or Contact merge the write completes, when any.
   */
  private prepareAudit(
    workspaceId: string,
    before: CustomerWorkspaceState,
    after: CustomerWorkspaceState,
    merge?: CustomerAuditMergeHint,
  ): void {
    const audit = this.audit
    if (!audit) return
    audit.pending = []
    for (const event of createCustomerAuditEvents(workspaceId, before, after, merge)) {
      const key = `${event.eventType}\0${event.entityId}`
      if (audit.recorded.has(key)) continue
      const put = createMutationAuditEventPut(this.auditTableName, audit.context, {
        ...event,
        sequence: customerAuditEventSequence(event.eventType, event.entityId),
      })
      if (!put) continue
      audit.recorded.add(key)
      audit.pending.push(put)
    }
  }

  /**
   * Returns how many record writes one atomic Customer transaction may hold.
   *
   * @returns The DynamoDB limit less the metadata row and, for an audited client, its audit events.
   */
  private atomicRecordLimit(): number {
    return this.audit ? CUSTOMER_BATCH_RECORD_LIMIT : CUSTOMER_TRANSACTION_RECORD_LIMIT
  }

  /**
   * Takes the audit writes prepared for the current graph write.
   *
   * @returns Audit Puts for this transaction; later transactions of the same write get none.
   */
  private takeAuditItems(): NonNullable<TransactWriteCommandInput['TransactItems']> {
    const audit = this.audit
    if (!audit) return []
    const items = audit.pending
    audit.pending = []
    return items
  }

  /** Lists customers within one Workspace boundary.
   *
   * @param workspaceId Workspace containing the customers.
   * @param input Optional filters and a query-bound cursor.
   * @returns The filtered customer page.
   */
  async listCustomers(workspaceId: string, input?: CustomerListInput): Promise<CustomerPage> {
    return await this.listCustomersFromDirectoryIndex(workspaceId, input)
  }

  /** Lists Customer roots through the sort-specific directory index.
   *
   * The directory query never loads Contacts, Requests, or the complete set of
   * Customer roots. DynamoDB's exclusive-start key is carried by an opaque,
   * query- and revision-bound cursor so a repeated page resumes at the index
   * boundary instead of rereading earlier roots.
   *
   * @param workspaceId Workspace containing the customers.
   * @param input Optional filters and a query-bound cursor.
   * @returns The filtered customer page.
   */
  private async listCustomersFromDirectoryIndex(
    workspaceId: string,
    input: CustomerListInput = {},
  ): Promise<CustomerPage> {
    const normalizedInput = normalizeCustomerListInput(input)
    const sortField: CustomerSortField = normalizedInput.sortBy ?? 'updatedAt'
    const directoryIndex = CUSTOMER_DIRECTORY_INDEXES[sortField]
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingDeletion?.phase === 'customer') {
      await this.resumePendingDeletion(workspaceId, metadata.pendingDeletion)
      return await this.listCustomersFromDirectoryIndex(workspaceId, input)
    }
    if (metadata.pendingRetention) {
      await this.resumePendingRetention(workspaceId, metadata.pendingRetention)
      return await this.listCustomersFromDirectoryIndex(workspaceId, input)
    }
    const queryFingerprint = createCustomerListQueryFingerprint(normalizedInput)
    const directoryCursor = decodeCustomerDirectoryCursor(
      input.cursor,
      workspaceId,
      queryFingerprint,
      metadata.revision,
      directoryIndex,
    )
    const retentionCutoff = directoryCursor?.retentionCutoff ?? this.now().toISOString()
    let exclusiveStartKey = directoryCursor?.exclusiveStartKey
    const hiddenCustomerIds = new Set<string>()
    if (metadata.pendingDeletion?.phase === 'triage') {
      hiddenCustomerIds.add(metadata.pendingDeletion.customerId)
    }
    if (metadata.pendingMerge) {
      hiddenCustomerIds.add(metadata.pendingMerge.sourceCustomerId)
      hiddenCustomerIds.add(metadata.pendingMerge.targetCustomerId)
    }
    const customers: Customer[] = []
    let lastEvaluatedKey: Record<string, unknown> | undefined
    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: directoryIndex.indexName,
        KeyConditionExpression: 'workspaceId = :workspaceId',
        FilterExpression: 'attribute_not_exists(#retentionDueAt) OR #retentionDueAt > :retentionCutoff',
        ExpressionAttributeNames: { '#retentionDueAt': 'retentionDueAt' },
        ExpressionAttributeValues: {
          ':workspaceId': workspaceId,
          ':retentionCutoff': retentionCutoff,
        },
        ScanIndexForward: normalizedInput.sortDirection === 'ascending',
        Limit: Math.max(normalizedInput.limit - customers.length, 1),
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const item of response.Items ?? []) {
        if (!isRecord(item) || typeof item[directoryIndex.sortAttribute] !== 'string') {
          throw new CustomerError(503, 'CustomerPersistenceCorrupt', 'A Customer directory row is malformed.')
        }
        const decoded = decodeStoredRow(item, workspaceId)
        if (!decoded || decoded.kind !== 'customer') {
          throw new CustomerError(503, 'CustomerPersistenceCorrupt', 'A Customer directory row is malformed.')
        }
        const customer = await this.readCurrentDirectoryCustomer(workspaceId, decoded.value.id)
        if (customer === undefined) continue
        const currentIndexValue = createCustomerDirectoryIndexFields(customer)[directoryIndex.sortAttribute]
        if (currentIndexValue !== item[directoryIndex.sortAttribute]) continue
        if (!isCustomerVisibleAtRetentionCutoff(customer, retentionCutoff)) continue
        if (hiddenCustomerIds.has(customer.id) || !matchesCustomer(customer, normalizedInput)) continue
        customers.push(customer)
      }
      lastEvaluatedKey = response.LastEvaluatedKey
      exclusiveStartKey = lastEvaluatedKey
    } while (customers.length < normalizedInput.limit && lastEvaluatedKey !== undefined)
    const finalMetadata = await this.readWorkspaceMetadata(workspaceId)
    if (!sameCustomerMetadata(metadata, finalMetadata)) {
      throw new CustomerError(
        409,
        'CustomerSnapshotChanged',
        'Customer data changed while the read was in progress. Retry the read.',
      )
    }
    return {
      customers,
      ...(lastEvaluatedKey === undefined
        ? {}
        : {
            nextCursor: encodeCustomerDirectoryCursor(
              workspaceId,
              queryFingerprint,
              metadata.revision,
              directoryIndex,
              retentionCutoff,
              lastEvaluatedKey,
            ),
          }),
    }
  }

  /** Strongly reads the Customer root represented by an eventually consistent directory row.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer identifier from the directory row.
   * @returns The current Customer root, or undefined when the indexed row is stale after deletion.
   */
  private async readCurrentDirectoryCustomer(workspaceId: string, customerId: string): Promise<Customer | undefined> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: `CUSTOMER#${customerId}` },
      ConsistentRead: true,
    }))
    if (response.Item === undefined) return undefined
    const decoded = decodeStoredRow(response.Item, workspaceId)
    if (!decoded || decoded.kind !== 'customer') {
      throw new CustomerError(503, 'CustomerPersistenceCorrupt', 'A Customer directory root is malformed.')
    }
    return decoded.value
  }

  /** Redacts every due Customer record found by the sparse retention index.
   *
   * The index is eventually consistent, but each workspace is strongly read and
   * redacted through the normal revision-fenced path. Each page is processed before
   * the page limit is enforced, so a bounded invocation makes durable progress and
   * the next retry can safely resume from the first remaining page.
   *
   * @param now Evaluation timestamp used for the due-index query and redaction.
   * @param maxPages Maximum number of index pages accepted for one invocation.
   * @returns Counts collected from all processed Workspace redactions.
   */
  async sweepExpiredRetention(
    now = this.now().toISOString(),
    maxPages = CUSTOMER_RETENTION_MAX_PAGES,
  ): Promise<CustomerRetentionSweepResult> {
    const evaluatedAt = normalizeTimestamp(now, 'Customer retention schedule time')
    const pageLimit = normalizeBoundedInteger(maxPages, 'Customer retention maximum pages', 1, 10_000)
    await this.ensureTable()
    const workspaceIds = new Set<string>()
    const processedWorkspaceIds = new Set<string>()
    const failedWorkspaceIds = new Set<string>()
    const result: CustomerRetentionSweepResult = {
      scannedPages: 0,
      workspacesProcessed: 0,
      customersRedacted: 0,
      contactsRedacted: 0,
      requestsRedacted: 0,
    }
    let exclusiveStartKey: Record<string, unknown> | undefined
    let scannedPages = 0
    let firstWorkspaceError: unknown
    let pageLimitExceeded = false
    do {
      if (scannedPages >= pageLimit) {
        pageLimitExceeded = true
        break
      }
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: CUSTOMER_RETENTION_INDEX_NAME,
        KeyConditionExpression: '#retentionPartition = :retentionPartition AND #retentionDueAt <= :retentionDueAt',
        ExpressionAttributeNames: {
          '#retentionDueAt': 'retentionDueAt',
          '#retentionPartition': 'retentionPartition',
          '#workspaceId': 'workspaceId',
        },
        ExpressionAttributeValues: {
          ':retentionDueAt': evaluatedAt,
          ':retentionPartition': CUSTOMER_RETENTION_INDEX_PARTITION,
        },
        ProjectionExpression: '#workspaceId',
        Limit: 100,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      scannedPages += 1
      workspaceIds.clear()
      for (const item of response.Items ?? []) {
        if (!isRecord(item) || !isString(item.workspaceId)) {
          throw new CustomerError(
            503,
            'CustomerPersistenceCorrupt',
            'A Customer retention index row is malformed.',
          )
        }
        workspaceIds.add(item.workspaceId)
      }
      for (const workspaceId of workspaceIds) {
        if (processedWorkspaceIds.has(workspaceId) || failedWorkspaceIds.has(workspaceId)) continue
        try {
          const retention = await this.redactExpired(workspaceId, evaluatedAt)
          processedWorkspaceIds.add(workspaceId)
          result.workspacesProcessed += 1
          result.customersRedacted += retention.customersRedacted
          result.contactsRedacted += retention.contactsRedacted
          result.requestsRedacted += retention.requestsRedacted
        } catch (error) {
          failedWorkspaceIds.add(workspaceId)
          firstWorkspaceError ??= error
        }
      }
      exclusiveStartKey = response.LastEvaluatedKey
      if (exclusiveStartKey !== undefined && scannedPages >= pageLimit) {
        pageLimitExceeded = true
      }
    } while (exclusiveStartKey !== undefined && !pageLimitExceeded)
    result.scannedPages = scannedPages
    if (firstWorkspaceError !== undefined) {
      throw new CustomerError(
        503,
        'CustomerRetentionWorkspaceFailed',
        'One or more Customer Workspaces could not be redacted. Retry the retention sweep.',
        { cause: firstWorkspaceError },
      )
    }
    if (pageLimitExceeded) {
      throw new CustomerError(
        503,
        'CustomerRetentionSweepIncomplete',
        'Customer retention exceeded the configured page limit.',
      )
    }
    return result
  }

  /** Reads a customer and its related graph.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer to read.
   * @returns The Customer detail graph.
   */
  async getCustomer(workspaceId: string, customerId: string): Promise<CustomerDetail> {
    const { memory } = await this.readMemoryForRead(workspaceId, [
      customerContactRecordPrefix(customerId),
      customerRequestRecordPrefix(customerId),
    ], CUSTOMER_MAX_OPERATION_ROWS, [customerRecordKey(customerId)])
    return await memory.getCustomer(workspaceId, customerId)
  }

  /** Creates a customer.
   *
   * @param workspaceId Workspace that will own the Customer.
   * @param actorId Authenticated actor creating the Customer.
   * @param input Customer creation fields.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @param idempotencyKey Caller-selected key used for a durable creation retry.
   * @returns The created Customer.
   */
  async createCustomer(
    workspaceId: string,
    actorId: string,
    input: CreateCustomerInput,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
    idempotencyKey?: string,
  ): Promise<Customer> {
    const recordPrefixes = idempotencyKey === undefined
      ? [CUSTOMER_RECORD_PREFIX]
      : [
          CUSTOMER_RECORD_PREFIX,
          `${CUSTOMER_IDEMPOTENCY_RECEIPT_RECORD_PREFIX}${createCustomerIdempotencyRecordId(workspaceId, idempotencyKey)}`,
        ]
    return await this.mutate(
      workspaceId,
      (memory) => memory.createCustomer(workspaceId, actorId, input, undefined, idempotencyKey),
      recordPrefixes,
      false,
      authorizationConditionChecks,
    )
  }

  /** Updates a customer under an optimistic revision fence.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer to update.
   * @param actorId Authenticated actor performing the update.
   * @param input Customer changes and the expected revision.
   * @returns The updated Customer.
   */
  async updateCustomer(
    workspaceId: string,
    customerId: string,
    actorId: string,
    input: UpdateCustomerInput,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<Customer> {
    return await this.mutate(
      workspaceId,
      (memory) => memory.updateCustomer(workspaceId, customerId, actorId, input),
      [CUSTOMER_RECORD_PREFIX],
      false,
      authorizationConditionChecks,
    )
  }

  /** Deletes a customer and its owned contacts and requests.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer to delete.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Customer revision required for deletion.
   * @returns A promise that resolves after deletion completes.
   */
  async deleteCustomer(workspaceId: string, customerId: string, actorId: string, expectedRevision: number): Promise<void> {
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingRequestOperation) {
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'A Customer Request deletion is still being completed.')
    }
    if (metadata.pendingContactOperation) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'A Contact mutation is still being completed.')
    }
    if (metadata.pendingDeletion) {
      if (metadata.pendingDeletion.customerId !== customerId) {
        throw new CustomerError(
          409,
          'CustomerDeletionInProgress',
          'Another Customer deletion is still being completed.',
        )
      }
      if (metadata.pendingDeletion.phase === 'triage') {
        throw new CustomerError(
          409,
          'CustomerDeletionInProgress',
          'Clear the Customer Triage associations before completing deletion.',
        )
      }
      await this.resumePendingDeletion(workspaceId, metadata.pendingDeletion)
      return
    }
    if (metadata.pendingMerge) {
      throw new CustomerError(409, 'CustomerMergeInProgress', 'A Customer merge is still being completed.')
    }
    const loaded = await this.load(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const memory = new InMemoryCustomerClient({ now: this.now, id: this.id })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    await memory.deleteCustomer(workspaceId, customerId, actorId, expectedRevision)
    await this.persist(workspaceId, loaded, memory.readWorkspaceStateWithoutRetention(workspaceId), {
      deletion: { customerId },
    })
  }

  /** Records the first phase of a cross-store Customer deletion.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer whose external associations will be cleared.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Customer revision required to start deletion.
   * @returns A promise that resolves after the deletion marker is durable.
   */
  async beginCustomerDeletion(workspaceId: string, customerId: string, actorId: string, expectedRevision: number): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingRequestOperation) {
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'A Customer Request deletion is still being completed.')
    }
    if (metadata.pendingContactOperation) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'A Contact mutation is still being completed.')
    }
    if (metadata.pendingDeletion) {
      if (metadata.pendingDeletion.customerId !== customerId) {
        throw new CustomerError(409, 'CustomerDeletionInProgress', 'Another Customer deletion is still being completed.')
      }
      return
    }
    if (metadata.pendingMerge) {
      throw new CustomerError(409, 'CustomerMergeInProgress', 'A Customer merge is still being completed.')
    }
    const loaded = await this.load(workspaceId, [CUSTOMER_RECORD_PREFIX])
    const customer = loaded.state.customers.get(customerId)
    if (!customer) throw new CustomerError(404, 'CustomerNotFound', 'The customer was not found.')
    if (customer.revision !== expectedRevision) {
      throw new CustomerError(409, 'CustomerRevisionConflict', 'Customer changed. Reload and try again.')
    }
    await this.writeTransaction(workspaceId, loaded.revision, [], {
      nextDeletion: { customerId, phase: 'triage' },
    })
  }

  /** Completes a cross-store Customer deletion after external links are cleared.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer being deleted.
   * @param actorId Authenticated actor performing the deletion.
   * @returns A promise that resolves after the Customer graph is deleted.
   */
  async completeCustomerDeletion(workspaceId: string, customerId: string, actorId: string): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pendingDeletion = metadata.pendingDeletion
    if (!pendingDeletion || pendingDeletion.customerId !== customerId) {
      throw new CustomerError(409, 'CustomerDeletionInProgress', 'The Customer deletion marker is missing or does not match.')
    }
    if (pendingDeletion.phase === 'triage') {
      // The move to the customer phase commits the deletion: any later reader completes it, so the
      // deletion's audit event is written with this move rather than with a batch that recovery
      // from another request might write.
      const loaded = await this.loadWithoutRecovery(workspaceId, [CUSTOMER_RECORD_PREFIX])
      const customer = loaded.state.customers.get(customerId)
      if (customer) {
        const emptyGraph = { ...loaded.state, customers: new Map<string, Customer>(), contacts: new Map(), requests: new Map(), views: new Map() }
        this.prepareAudit(workspaceId, { ...emptyGraph, customers: new Map([[customerId, customer]]) }, emptyGraph)
      }
      try {
        await this.writeTransaction(workspaceId, metadata.revision, [], {
          expectedDeletion: pendingDeletion,
          nextDeletion: { customerId, phase: 'customer' },
        })
      } finally {
        this.takeAuditItems()
      }
    }
    await this.resumePendingDeletion(workspaceId, { ...pendingDeletion, phase: 'customer' })
  }

  /** Merges a source customer into a retained customer.
   *
   * @param workspaceId Workspace containing both Customers.
   * @param sourceCustomerId Customer being merged away.
   * @param actorId Authenticated actor performing the merge.
   * @param input Target Customer and revision fences.
   * @returns The retained Customer detail graph.
   */
  async mergeCustomer(workspaceId: string, sourceCustomerId: string, actorId: string, input: MergeCustomerInput): Promise<CustomerDetail> {
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingRequestOperation) {
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'A Customer Request deletion is still being completed.')
    }
    if (metadata.pendingContactOperation) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'A Contact mutation is still being completed.')
    }
    if (metadata.pendingMerge) {
      throw new CustomerError(409, 'CustomerMergeInProgress', 'A Customer merge is still being completed.')
    }
    if (metadata.pendingDeletion) {
      throw new CustomerError(409, 'CustomerDeletionInProgress', 'A Customer deletion is still being completed.')
    }
    return await this.mutate(workspaceId, (memory) => memory.mergeCustomer(workspaceId, sourceCustomerId, actorId, input), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], true)
  }

  /** Records a resumable cross-store Customer merge.
   *
   * @param workspaceId Workspace containing both Customers.
   * @param sourceCustomerId Customer being merged away.
   * @param actorId Authenticated actor performing the merge.
   * @param input Target Customer and revision fences.
   * @returns A promise that resolves after the merge marker is durable.
   */
  async beginCustomerMerge(workspaceId: string, sourceCustomerId: string, actorId: string, input: MergeCustomerInput): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingRequestOperation) {
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'A Customer Request deletion is still being completed.')
    }
    if (metadata.pendingContactOperation) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'A Contact mutation is still being completed.')
    }
    if (metadata.pendingMerge) {
      if (!sameCustomerMergeOperation(metadata.pendingMerge, sourceCustomerId, input)) {
        throw new CustomerError(409, 'CustomerMergeInProgress', 'Another Customer merge is still being completed.')
      }
      return
    }
    if (metadata.pendingDeletion) {
      throw new CustomerError(409, 'CustomerDeletionInProgress', 'A Customer deletion is still being completed.')
    }
    const loaded = await this.load(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const probe = new InMemoryCustomerClient({ now: this.now, id: this.id })
    probe.replaceWorkspaceState(workspaceId, loaded.state)
    await probe.mergeCustomer(workspaceId, sourceCustomerId, actorId, input)
    await this.writeTransaction(workspaceId, loaded.revision, [], {
      nextMerge: {
        sourceCustomerId,
        targetCustomerId: input.targetCustomerId,
        sourceExpectedRevision: input.sourceExpectedRevision,
        targetExpectedRevision: input.targetExpectedRevision,
      },
    })
  }

  /** Cancels a cross-store Customer merge without changing either Customer graph. */
  async cancelCustomerMerge(workspaceId: string, sourceCustomerId: string, actorId: string, input: MergeCustomerInput): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pendingMerge = metadata.pendingMerge
    if (!pendingMerge) return
    if (!sameCustomerMergeOperation(pendingMerge, sourceCustomerId, input)) {
      throw new CustomerError(409, 'CustomerMergeInProgress', 'Another Customer merge is still being completed.')
    }
    await this.writeTransaction(workspaceId, metadata.revision, [], { expectedMerge: pendingMerge })
  }

  /** Completes a cross-store Customer merge after external links are repointed.
   *
   * @param workspaceId Workspace containing both Customers.
   * @param sourceCustomerId Customer being merged away.
   * @param actorId Authenticated actor performing the merge.
   * @param input Target Customer and revision fences.
   * @returns The retained Customer detail graph.
   */
  async completeCustomerMerge(workspaceId: string, sourceCustomerId: string, actorId: string, input: MergeCustomerInput): Promise<CustomerDetail> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pendingMerge = metadata.pendingMerge
    if (!pendingMerge || !sameCustomerMergeOperation(pendingMerge, sourceCustomerId, input)) {
      throw new CustomerError(409, 'CustomerMergeInProgress', 'The Customer merge marker is missing or does not match.')
    }
    const loaded = await this.loadWithoutRecovery(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const memory = new InMemoryCustomerClient({ now: this.now, id: this.id })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    const detail = await memory.mergeCustomer(workspaceId, sourceCustomerId, actorId, input)
    memory.synchronizeCustomerCounts(workspaceId)
    let currentLoaded = loaded
    let currentDetail = detail
    let currentMerge = pendingMerge
    while (true) {
      await this.persist(workspaceId, currentLoaded, memory.readWorkspaceStateWithoutRetention(workspaceId), {
        merge: { expected: currentMerge },
      })
      const nextMetadata = await this.readWorkspaceMetadata(workspaceId)
      if (!nextMetadata.pendingMerge) return currentDetail
      currentMerge = nextMetadata.pendingMerge
      currentLoaded = await this.loadWithoutRecovery(workspaceId, [
        CUSTOMER_RECORD_PREFIX,
        CONTACT_RECORD_PREFIX,
        REQUEST_RECORD_PREFIX,
        REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
        CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
        NOTIFICATION_RECORD_PREFIX,
      ], CUSTOMER_UNBOUNDED_READ_LIMIT)
      const nextMemory = new InMemoryCustomerClient({ now: this.now, id: this.id })
      nextMemory.replaceWorkspaceState(workspaceId, currentLoaded.state)
      currentDetail = await nextMemory.mergeCustomer(workspaceId, sourceCustomerId, actorId, input)
      nextMemory.synchronizeCustomerCounts(workspaceId)
      memory.replaceWorkspaceState(workspaceId, nextMemory.readWorkspaceStateWithoutRetention(workspaceId))
    }
  }

  /** Lists contacts belonging to a customer.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer whose contacts should be listed.
   * @returns Contacts owned by the Customer.
   */
  async listContacts(workspaceId: string, customerId: string): Promise<CustomerContact[]> {
    const { memory } = await this.readMemoryForRead(workspaceId, [CUSTOMER_RECORD_PREFIX, CONTACT_RECORD_PREFIX])
    return await memory.listContacts(workspaceId, customerId)
  }

  /** Reads one contact under its customer boundary.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Contact owner.
   * @param contactId Contact to read.
   * @returns The requested contact.
   */
  async getContact(workspaceId: string, customerId: string, contactId: string): Promise<CustomerContact> {
    const { memory } = await this.readMemoryForRead(workspaceId, [CUSTOMER_RECORD_PREFIX, CONTACT_RECORD_PREFIX])
    return await memory.getContact(workspaceId, customerId, contactId)
  }

  /** Reads one contact by ID before its owning Customer is known.
   *
   * @param workspaceId Workspace containing the contact.
   * @param contactId Contact to read.
   * @returns The requested contact.
   */
  async getContactById(workspaceId: string, contactId: string): Promise<CustomerContact> {
    const { memory } = await this.readMemoryForRead(workspaceId, [CUSTOMER_RECORD_PREFIX, CONTACT_RECORD_PREFIX])
    return await memory.getContactById(workspaceId, contactId)
  }

  /** Creates a customer contact.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Contact owner.
   * @param actorId Authenticated actor creating the contact.
   * @param input Contact creation fields.
   * @param idempotencyKey Required caller-selected retry key used to derive the stable Contact ID.
   * @returns The created contact.
   */
  async createContact(
    workspaceId: string,
    customerId: string,
    actorId: string,
    input: CreateCustomerContactInput,
    idempotencyKey: string,
  ): Promise<CustomerContact> {
    return await this.mutate(workspaceId, (memory) => memory.createContact(workspaceId, customerId, actorId, input, idempotencyKey), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
    ], true)
  }

  /** Updates a customer contact under an optimistic revision fence.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Contact owner.
   * @param contactId Contact to update.
   * @param actorId Authenticated actor performing the update.
   * @param input Contact changes and the expected revision.
   * @returns The updated contact.
   */
  async updateContact(workspaceId: string, customerId: string, contactId: string, actorId: string, input: UpdateCustomerContactInput): Promise<CustomerContact> {
    return await this.mutate(workspaceId, (memory) => memory.updateContact(workspaceId, customerId, contactId, actorId, input), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], true)
  }

  /** Records a Contact deletion before checking Triage reverse associations.
   *
   * @param workspaceId Workspace containing the Customer and Contact.
   * @param customerId Contact owner.
   * @param contactId Contact whose deletion is being prepared.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Contact revision required to start deletion.
   * @returns A promise that resolves after the durable operation marker is written.
   */
  async beginCustomerContactDeletion(
    workspaceId: string,
    customerId: string,
    contactId: string,
    actorId: string,
    expectedRevision: number,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const operation: CustomerContactDeletionOperation = {
      kind: 'deletion',
      customerId,
      contactId,
      expectedRevision,
    }
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingContactOperation) {
      if (sameCustomerContactOperation(metadata.pendingContactOperation, operation)) return
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'Another Contact mutation is still being completed.')
    }
    this.assertNoOtherCustomerOperation(metadata)
    const loaded = await this.load(workspaceId, [CUSTOMER_RECORD_PREFIX, CONTACT_RECORD_PREFIX, REQUEST_RECORD_PREFIX])
    const probe = new InMemoryCustomerClient({ now: this.now, id: this.id })
    probe.replaceWorkspaceState(workspaceId, loaded.state)
    await probe.deleteContact(workspaceId, customerId, contactId, actorId, expectedRevision)
    probe.synchronizeCustomerCounts(workspaceId)
    this.assertContactMutationFitsTransaction(
      workspaceId,
      loaded.state,
      probe.readWorkspaceStateWithoutRetention(workspaceId),
    )
    await this.writeTransaction(workspaceId, loaded.revision, [], { nextContactOperation: operation })
  }

  /** Cancels a prepared Contact deletion without changing the Contact graph.
   *
   * @param workspaceId Workspace containing the Customer and Contact.
   * @param customerId Contact owner.
   * @param contactId Contact whose deletion marker should be removed.
   * @param actorId Authenticated actor cancelling the deletion.
   * @param expectedRevision Contact revision captured when deletion began.
   * @returns A promise that resolves after the durable operation marker is removed.
   */
  async cancelCustomerContactDeletion(
    workspaceId: string,
    customerId: string,
    contactId: string,
    actorId: string,
    expectedRevision: number,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const operation: CustomerContactDeletionOperation = {
      kind: 'deletion',
      customerId,
      contactId,
      expectedRevision,
    }
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pending = metadata.pendingContactOperation
    if (!pending) return
    if (!sameCustomerContactOperation(pending, operation)) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'Another Contact mutation is still being completed.')
    }
    await this.writeTransaction(workspaceId, metadata.revision, [], { expectedContactOperation: pending })
  }

  /** Completes a prepared Contact deletion after Triage reverse associations are clear.
   *
   * @param workspaceId Workspace containing the Customer and Contact.
   * @param customerId Contact owner.
   * @param contactId Contact being deleted.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Contact revision captured when deletion began.
   * @returns A promise that resolves after the Contact graph is deleted.
   */
  async completeCustomerContactDeletion(
    workspaceId: string,
    customerId: string,
    contactId: string,
    actorId: string,
    expectedRevision: number,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pending = metadata.pendingContactOperation
    const operation: CustomerContactDeletionOperation = {
      kind: 'deletion',
      customerId,
      contactId,
      expectedRevision,
    }
    if (!pending || !sameCustomerContactOperation(pending, operation)) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'The Contact deletion marker is missing or does not match.')
    }
    const loaded = await this.loadWithoutRecovery(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const memory = new InMemoryCustomerClient({ now: this.now, id: this.id })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    await memory.deleteContact(workspaceId, customerId, contactId, actorId, expectedRevision)
    memory.synchronizeCustomerCounts(workspaceId)
    await this.persist(workspaceId, loaded, memory.readWorkspaceStateWithoutRetention(workspaceId), {
      contact: { expected: pending },
    })
  }

  /** Records a Contact merge before checking Triage reverse associations.
   *
   * @param workspaceId Workspace containing both Contacts.
   * @param sourceContactId Contact being merged away.
   * @param actorId Authenticated actor performing the merge.
   * @param input Target Contact and revision fences.
   * @returns A promise that resolves after the durable operation marker is written.
   */
  async beginCustomerContactMerge(
    workspaceId: string,
    sourceContactId: string,
    actorId: string,
    input: MergeCustomerContactInput,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingContactOperation) {
      if (sameCustomerContactMergeRequest(metadata.pendingContactOperation, sourceContactId, input)) return
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'Another Contact mutation is still being completed.')
    }
    this.assertNoOtherCustomerOperation(metadata)
    const loaded = await this.load(workspaceId, [CUSTOMER_RECORD_PREFIX, CONTACT_RECORD_PREFIX, REQUEST_RECORD_PREFIX])
    const source = loaded.state.contacts.get(sourceContactId)
    if (!source) throw new CustomerError(404, 'CustomerContactNotFound', 'The customer contact was not found.')
    const probe = new InMemoryCustomerClient({ now: this.now, id: this.id })
    probe.replaceWorkspaceState(workspaceId, loaded.state)
    await probe.mergeContact(workspaceId, sourceContactId, actorId, input)
    probe.synchronizeCustomerCounts(workspaceId)
    this.assertContactMutationFitsTransaction(
      workspaceId,
      loaded.state,
      probe.readWorkspaceStateWithoutRetention(workspaceId),
    )
    const operation: CustomerContactMergeOperation = {
      kind: 'merge',
      customerId: source.customerId,
      sourceContactId,
      targetContactId: input.targetContactId,
      sourceExpectedRevision: input.sourceExpectedRevision,
      targetExpectedRevision: input.targetExpectedRevision,
    }
    await this.writeTransaction(workspaceId, loaded.revision, [], { nextContactOperation: operation })
  }

  /** Cancels a prepared Contact merge without changing the Contact graph.
   *
   * @param workspaceId Workspace containing both Contacts.
   * @param sourceContactId Contact whose merge marker should be removed.
   * @param actorId Authenticated actor cancelling the merge.
   * @param input Target Contact and revision fences captured when merging began.
   * @returns A promise that resolves after the durable operation marker is removed.
   */
  async cancelCustomerContactMerge(
    workspaceId: string,
    sourceContactId: string,
    actorId: string,
    input: MergeCustomerContactInput,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pending = metadata.pendingContactOperation
    if (!pending) return
    if (!sameCustomerContactMergeRequest(pending, sourceContactId, input)) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'Another Contact mutation is still being completed.')
    }
    await this.writeTransaction(workspaceId, metadata.revision, [], { expectedContactOperation: pending })
  }

  /** Completes a prepared Contact merge after Triage reverse associations are clear.
   *
   * @param workspaceId Workspace containing both Contacts.
   * @param sourceContactId Contact being merged away.
   * @param actorId Authenticated actor performing the merge.
   * @param input Target Contact and revision fences captured when merging began.
   * @returns The retained Contact.
   */
  async completeCustomerContactMerge(
    workspaceId: string,
    sourceContactId: string,
    actorId: string,
    input: MergeCustomerContactInput,
  ): Promise<CustomerContact> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pending = metadata.pendingContactOperation
    if (!pending || !sameCustomerContactMergeRequest(pending, sourceContactId, input)) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'The Contact merge marker is missing or does not match.')
    }
    const loaded = await this.loadWithoutRecovery(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const memory = new InMemoryCustomerClient({ now: this.now, id: this.id })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    const contact = await memory.mergeContact(workspaceId, sourceContactId, actorId, input)
    memory.synchronizeCustomerCounts(workspaceId)
    await this.persist(workspaceId, loaded, memory.readWorkspaceStateWithoutRetention(workspaceId), {
      contact: { expected: pending },
    })
    return contact
  }

  /** Deletes a customer contact.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Contact owner.
   * @param contactId Contact to delete.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Contact revision required for deletion.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @returns A promise that resolves after deletion completes.
   */
  async deleteContact(
    workspaceId: string,
    customerId: string,
    contactId: string,
    actorId: string,
    expectedRevision: number,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<void> {
    await this.mutate(workspaceId, async (memory) => await memory.deleteContact(workspaceId, customerId, contactId, actorId, expectedRevision), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], true, authorizationConditionChecks)
  }

  /** Merges a source contact into a retained contact.
   *
   * @param workspaceId Workspace containing both contacts.
   * @param sourceContactId Contact being merged away.
   * @param actorId Authenticated actor performing the merge.
   * @param input Target contact and revision fences.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @returns The retained contact.
   */
  async mergeContact(
    workspaceId: string,
    sourceContactId: string,
    actorId: string,
    input: MergeCustomerContactInput,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<CustomerContact> {
    return await this.mutate(workspaceId, (memory) => memory.mergeContact(workspaceId, sourceContactId, actorId, input), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], true, authorizationConditionChecks)
  }

  /** Lists customer requests within a Workspace boundary.
   *
   * @param workspaceId Workspace containing the requests.
   * @param input Optional filters and a query-bound cursor.
   * @returns The filtered Customer Request page.
   */
  async listRequests(workspaceId: string, input?: CustomerRequestListInput): Promise<CustomerRequestPage> {
    const { memory } = await this.readMemoryForRead(workspaceId, [REQUEST_RECORD_PREFIX])
    return await memory.listRequests(workspaceId, input)
  }

  /** Reads one Customer Request.
   *
   * @param workspaceId Workspace containing the request.
   * @param requestId Request to read.
   * @returns The requested Customer Request.
   */
  async getRequest(workspaceId: string, requestId: string): Promise<CustomerRequest> {
    const { memory } = await this.readMemoryForRead(workspaceId, [REQUEST_RECORD_PREFIX])
    return await memory.getRequest(workspaceId, requestId)
  }

  /** Creates a Customer Request.
   *
   * @param workspaceId Workspace that will own the request.
   * @param actorId Authenticated actor creating the request.
   * @param input Request creation fields.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @returns The created or idempotently replayed request.
   */
  async createRequest(
    workspaceId: string,
    actorId: string,
    input: CreateCustomerRequestInput,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<CustomerRequest> {
    return await this.mutate(workspaceId, (memory) => memory.createRequest(workspaceId, actorId, input), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
    ], true, authorizationConditionChecks)
  }

  /** Updates a Customer Request under an optimistic revision fence.
   *
   * @param workspaceId Workspace containing the request.
   * @param requestId Request to update.
   * @param actorId Authenticated actor performing the update.
   * @param input Request changes and the expected revision.
   * @returns The updated Customer Request.
   */
  async updateRequest(workspaceId: string, requestId: string, actorId: string, input: UpdateCustomerRequestInput): Promise<CustomerRequest> {
    return await this.mutate(workspaceId, (memory) => memory.updateRequest(workspaceId, requestId, actorId, input), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], true)
  }

  /** Deletes a Customer Request.
   *
   * @param workspaceId Workspace containing the request.
   * @param requestId Request to delete.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Request revision required for deletion.
   * @returns A promise that resolves after deletion completes.
   */
  async deleteRequest(workspaceId: string, requestId: string, actorId: string, expectedRevision: number): Promise<void> {
    await this.mutate(workspaceId, async (memory) => await memory.deleteRequest(
      workspaceId,
      requestId,
      actorId,
      expectedRevision,
    ), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], true)
  }

  /** Records a Customer Request deletion before checking Triage reverse associations.
   *
   * @param workspaceId Workspace containing the Request.
   * @param requestId Request whose reverse association will be checked.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Request revision required to start deletion.
   * @returns A promise that resolves after the durable operation marker is written.
   */
  async beginCustomerRequestDeletion(
    workspaceId: string,
    requestId: string,
    actorId: string,
    expectedRevision: number,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    if (metadata.pendingRequestOperation) {
      if (sameCustomerRequestOperation(metadata.pendingRequestOperation, requestId, expectedRevision)) return
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'Another Customer Request deletion is still being completed.')
    }
    this.assertNoOtherCustomerOperation(metadata)
    const loaded = await this.load(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const request = loaded.state.requests.get(requestId)
    if (!request) throw new CustomerError(404, 'CustomerRequestNotFound', 'The customer request was not found.')
    const probe = new InMemoryCustomerClient({ now: this.now, id: this.id })
    probe.replaceWorkspaceState(workspaceId, loaded.state)
    await probe.beginCustomerRequestDeletion(workspaceId, requestId, actorId, expectedRevision)
    await probe.completeCustomerRequestDeletion(workspaceId, requestId, actorId, expectedRevision)
    this.assertRequestMutationFitsTransaction(
      workspaceId,
      loaded.state,
      probe.readWorkspaceStateWithoutRetention(workspaceId),
    )
    await this.writeTransaction(workspaceId, loaded.revision, [], {
      nextRequestOperation: {
        kind: 'deletion',
        customerId: request.customerId,
        requestId,
        expectedRevision,
      },
    })
  }

  /** Cancels a prepared Customer Request deletion without changing the Request graph.
   *
   * @param workspaceId Workspace containing the Request.
   * @param requestId Request whose deletion marker should be removed.
   * @param actorId Authenticated actor cancelling the deletion.
   * @param expectedRevision Request revision captured when deletion began.
   * @returns A promise that resolves after the durable operation marker is removed.
   */
  async cancelCustomerRequestDeletion(
    workspaceId: string,
    requestId: string,
    actorId: string,
    expectedRevision: number,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pending = metadata.pendingRequestOperation
    if (!pending) return
    if (!sameCustomerRequestOperation(pending, requestId, expectedRevision)) {
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'Another Customer Request deletion is still being completed.')
    }
    await this.writeTransaction(workspaceId, metadata.revision, [], { expectedRequestOperation: pending })
  }

  /** Completes a prepared Customer Request deletion after Triage reverse associations are clear.
   *
   * @param workspaceId Workspace containing the Request.
   * @param requestId Request being deleted.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision Request revision captured when deletion began.
   * @returns A promise that resolves after the Request graph is deleted.
   */
  async completeCustomerRequestDeletion(
    workspaceId: string,
    requestId: string,
    actorId: string,
    expectedRevision: number,
  ): Promise<void> {
    requireText(actorId, 'Customer actor ID')
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    const pending = metadata.pendingRequestOperation
    if (!pending || !sameCustomerRequestOperation(pending, requestId, expectedRevision)) {
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'The Customer Request deletion marker is missing or does not match.')
    }
    const loaded = await this.loadWithoutRecovery(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const memory = new InMemoryCustomerClient({ now: this.now, id: this.id })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    await memory.beginCustomerRequestDeletion(workspaceId, requestId, actorId, expectedRevision)
    await memory.completeCustomerRequestDeletion(workspaceId, requestId, actorId, expectedRevision)
    await this.persist(
      workspaceId,
      loaded,
      memory.readWorkspaceStateWithoutRetention(workspaceId),
      { request: { expected: pending } },
    )
  }

  /** Merges a source request into a retained request.
   *
   * @param workspaceId Workspace containing both requests.
   * @param sourceRequestId Request being merged away.
   * @param actorId Authenticated actor performing the merge.
   * @param input Target request and revision fences.
   * @returns The retained request.
   */
  async mergeRequest(workspaceId: string, sourceRequestId: string, actorId: string, input: MergeCustomerRequestInput): Promise<CustomerRequest> {
    return await this.mutate(workspaceId, (memory) => memory.mergeRequest(workspaceId, sourceRequestId, actorId, input), [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], true)
  }

  /** Links a request to a Work Item, allowing many requests per Work Item.
   *
   * @param workspaceId Workspace containing the request.
   * @param requestId Request to link.
   * @param actorId Authenticated actor creating the link.
   * @param input Work Item link fields.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @param prepareCompletionNotification Whether to prepare a completion candidate when the canonical Work Item is already complete.
   * @returns The updated Customer Request.
   */
  async linkRequestToWorkItem(
    workspaceId: string,
    requestId: string,
    actorId: string,
    input: LinkCustomerRequestWorkItemInput,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
    prepareCompletionNotification = false,
  ): Promise<CustomerRequest> {
    return await this.mutate(
      workspaceId,
      (memory) => memory.linkRequestToWorkItem(
        workspaceId,
        requestId,
        actorId,
        input,
        undefined,
        prepareCompletionNotification,
      ),
      prepareCompletionNotification
        ? [REQUEST_RECORD_PREFIX, NOTIFICATION_RECORD_PREFIX]
        : [REQUEST_RECORD_PREFIX],
      false,
      authorizationConditionChecks,
    )
  }

  /** Removes a request-to-Work-Item link under a revision fence.
   *
   * @param workspaceId Workspace containing the request.
   * @param requestId Request to unlink.
   * @param actorId Authenticated actor removing the link.
   * @param input Work Item link and expected request revision.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @returns The updated Customer Request.
   */
  async unlinkRequestFromWorkItem(
    workspaceId: string,
    requestId: string,
    actorId: string,
    input: LinkCustomerRequestWorkItemInput & { expectedRevision: number },
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<CustomerRequest> {
    return await this.mutate(workspaceId, (memory) => memory.unlinkRequestFromWorkItem(workspaceId, requestId, actorId, input), [
      REQUEST_RECORD_PREFIX,
    ], false, authorizationConditionChecks)
  }

  /** Links a request directly to a Project, idempotently.
   *
   * @param workspaceId Workspace containing the request.
   * @param requestId Request to link.
   * @param actorId Authenticated actor creating the link.
   * @param input Project link fields.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @returns The updated Customer Request.
   */
  async linkRequestToProject(
    workspaceId: string,
    requestId: string,
    actorId: string,
    input: LinkCustomerRequestProjectInput,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<CustomerRequest> {
    return await this.mutate(workspaceId, (memory) => memory.linkRequestToProject(workspaceId, requestId, actorId, input), [
      REQUEST_RECORD_PREFIX,
    ], false, authorizationConditionChecks)
  }

  /** Removes a request-to-Project link under a revision fence.
   *
   * @param workspaceId Workspace containing the request.
   * @param requestId Request to unlink.
   * @param actorId Authenticated actor removing the link.
   * @param input Project link and expected request revision.
   * @param authorizationConditionChecks Live-resource conditions to evaluate with the durable mutation.
   * @returns The updated Customer Request.
   */
  async unlinkRequestFromProject(
    workspaceId: string,
    requestId: string,
    actorId: string,
    input: LinkCustomerRequestProjectInput & { expectedRevision: number },
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<CustomerRequest> {
    return await this.mutate(workspaceId, (memory) => memory.unlinkRequestFromProject(workspaceId, requestId, actorId, input), [
      REQUEST_RECORD_PREFIX,
    ], false, authorizationConditionChecks)
  }

  /** Returns customer impact for one canonical Work Item.
   *
   * @param workspaceId Workspace containing the Work Item links.
   * @param teamId Work Item Team.
   * @param workItemId Work Item to aggregate.
   * @returns The aggregate Customer impact signal.
   */
  async getWorkItemImpact(workspaceId: string, teamId: string, workItemId: string): Promise<CustomerImpactSignal> {
    const { memory } = await this.readMemoryForRead(workspaceId, [CUSTOMER_RECORD_PREFIX, REQUEST_RECORD_PREFIX])
    return await memory.getWorkItemImpact(workspaceId, teamId, workItemId)
  }

  /** Returns customer impact for one Project.
   *
   * @param workspaceId Workspace containing the Project links.
   * @param projectId Project to aggregate.
   * @param resolveWorkItemProject Resolves each linked Work Item's current Project.
   * @returns The aggregate Customer impact signal.
   */
  async getProjectImpact(
    workspaceId: string,
    projectId: string,
    resolveWorkItemProject: CustomerWorkItemProjectResolver,
  ): Promise<CustomerImpactSignal> {
    const { memory } = await this.readMemoryForRead(workspaceId, [CUSTOMER_RECORD_PREFIX, REQUEST_RECORD_PREFIX])
    return await memory.getProjectImpact(workspaceId, projectId, resolveWorkItemProject)
  }

  /** Lists the Customers each Project is linked to through Customer Request to Project links.
   *
   * The Request and Customer rows are read page by page and only the counts and the linked
   * Customers' names are kept, so the read has no row limit (ADR 0122). The Workspace revision
   * fences the pages as in a bounded read.
   *
   * @param workspaceId Workspace containing the links.
   * @returns One entry for each linked Project, ordered by Project ID.
   */
  async listProjectCustomerLinks(workspaceId: string): Promise<ProjectCustomerLinks[]> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // Completes a resumable deletion or retention first, as every read does.
      await this.load(workspaceId, [])
      const metadata = await this.readWorkspaceMetadata(workspaceId)
      if (metadata.pendingDeletion?.phase === 'customer' || metadata.pendingRetention) continue
      const hidden = new Set<string>()
      if (metadata.pendingDeletion?.phase === 'triage') hidden.add(metadata.pendingDeletion.customerId)
      if (metadata.pendingMerge) {
        hidden.add(metadata.pendingMerge.sourceCustomerId)
        hidden.add(metadata.pendingMerge.targetCustomerId)
      }
      const links = new ProjectCustomerLinkAccumulator((customerId) => hidden.has(customerId))
      await this.forEachRowPage(workspaceId, REQUEST_RECORD_PREFIX, (row) => {
        if (row.kind === 'request') links.addRequest(row.value)
      })
      const retentionAt = this.now().toISOString()
      await this.forEachRowPage(workspaceId, CUSTOMER_RECORD_PREFIX, (row) => {
        if (row.kind !== 'customer' || !links.isLinked(row.value.id)) return
        // An expired Customer is shown redacted, as a bounded read shows it before its redaction is saved.
        for (const customer of redactExpiredCustomerData([row.value], [], [], retentionAt).customers) links.addCustomer(customer)
      })
      if (sameCustomerMetadata(metadata, await this.readWorkspaceMetadata(workspaceId))) return links.result()
    }
    throw new CustomerError(409, 'CustomerSnapshotChanged', 'Customer data changed while the read was in progress. Retry the read.')
  }

  /** Returns Work Items associated with a Customer.
   *
   * @param workspaceId Workspace containing the Customer.
   * @param customerId Customer whose Work Items should be listed.
   * @returns Work Item summaries linked to the Customer.
   */
  async listCustomerWorkItems(workspaceId: string, customerId: string): Promise<CustomerWorkItemSummary[]> {
    const { memory } = await this.readMemoryForRead(workspaceId, [CUSTOMER_RECORD_PREFIX, CONTACT_RECORD_PREFIX, REQUEST_RECORD_PREFIX])
    return await memory.listCustomerWorkItems(workspaceId, customerId)
  }

  /** Lists saved customer directory views.
   *
   * @param workspaceId Workspace containing the saved views.
   * @returns Saved views belonging to the Workspace.
   */
  async listSavedViews(workspaceId: string): Promise<CustomerSavedView[]> {
    const { memory } = await this.readMemoryForRead(workspaceId, [VIEW_RECORD_PREFIX])
    return await memory.listSavedViews(workspaceId)
  }

  /** Creates a saved customer directory view.
   *
   * @param workspaceId Workspace that owns the view.
   * @param actorId Authenticated actor creating the view.
   * @param input View name, filters, and grouping.
   * @param idempotencyKey Optional caller-selected retry key.
   * @returns The created or idempotently replayed view.
   */
  async createSavedView(workspaceId: string, actorId: string, input: CreateCustomerSavedViewInput, idempotencyKey?: string): Promise<CustomerSavedView> {
    return await this.mutate(workspaceId, (memory) => memory.createSavedView(workspaceId, actorId, input, idempotencyKey), [VIEW_RECORD_PREFIX])
  }

  /** Updates a saved customer directory view.
   *
   * @param workspaceId Workspace containing the saved view.
   * @param viewId View to update.
   * @param actorId Authenticated actor performing the update.
   * @param input View changes and the expected revision.
   * @returns The updated saved view.
   */
  async updateSavedView(workspaceId: string, viewId: string, actorId: string, input: UpdateCustomerSavedViewInput): Promise<CustomerSavedView> {
    return await this.mutate(workspaceId, (memory) => memory.updateSavedView(workspaceId, viewId, actorId, input), [VIEW_RECORD_PREFIX])
  }

  /** Deletes a saved customer directory view.
   *
   * @param workspaceId Workspace containing the saved view.
   * @param viewId View to delete.
   * @param actorId Authenticated actor performing the deletion.
   * @param expectedRevision View revision required for deletion.
   * @returns A promise that resolves after deletion completes.
   */
  async deleteSavedView(workspaceId: string, viewId: string, actorId: string, expectedRevision: number): Promise<void> {
    await this.mutate(workspaceId, async (memory) => await memory.deleteSavedView(workspaceId, viewId, actorId, expectedRevision), [VIEW_RECORD_PREFIX])
  }

  /** Exports all Customer-owned records for one Workspace.
   *
   * @param workspaceId Workspace to export.
   * @returns A point-in-time Customer data export.
   */
  async exportWorkspace(workspaceId: string): Promise<CustomerWorkspaceExport> {
    const { memory } = await this.readMemoryForRead(workspaceId, undefined, CUSTOMER_UNBOUNDED_READ_LIMIT)
    return await memory.exportWorkspace(workspaceId)
  }

  /** Applies retention redaction to expired Customer-owned records.
   *
   * @param workspaceId Workspace whose records should be evaluated.
   * @param now Optional evaluation timestamp.
   * @returns Counts of redacted records by category.
   */
  async redactExpired(workspaceId: string, now = this.now().toISOString()): Promise<CustomerRetentionResult> {
    const loaded = await this.load(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    if (hasExternalCustomerOperation(loaded)) {
      throw new CustomerError(409, 'CustomerOperationInProgress', 'A cross-store Customer operation is still being completed.')
    }
    const memory = new InMemoryCustomerClient({
      now: () => new Date(now),
      id: this.id,
    })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    const result = await memory.redactExpired(workspaceId, now)
    await this.persist(workspaceId, loaded, memory.readWorkspaceStateWithoutRetention(workspaceId), {
      retention: { evaluatedAt: now },
    })
    return result
  }

  /** Prepares idempotent completion notification candidates for a Work Item.
   *
   * @param workspaceId Workspace containing the Work Item links.
   * @param teamId Work Item Team.
   * @param workItemId Completed Work Item.
   * @param actorId Authenticated or service actor preparing candidates.
   * @param now Optional preparation timestamp.
   * @returns Deterministic notification candidates.
   */
  async prepareCompletionNotifications(workspaceId: string, teamId: string, workItemId: string, actorId: string, now = this.now().toISOString()): Promise<CustomerCompletionNotification[]> {
    return await this.mutate(workspaceId, (memory) => memory.prepareCompletionNotifications(workspaceId, teamId, workItemId, actorId, now), [REQUEST_RECORD_PREFIX, NOTIFICATION_RECORD_PREFIX])
  }

  /** Lists previously prepared completion notification candidates.
   *
   * @param workspaceId Workspace containing the candidates.
   * @param teamId Work Item Team.
   * @param workItemId Work Item whose candidates should be listed.
   * @param resolveWorkItemCompletion Resolves whether the canonical Work Item is completed.
   * @returns Previously prepared notification candidates.
   */
  async listCompletionNotifications(
    workspaceId: string,
    teamId: string,
    workItemId: string,
    resolveWorkItemCompletion: CustomerWorkItemCompletionResolver,
  ): Promise<CustomerCompletionNotification[]> {
    const result = await this.readMemory(workspaceId, [REQUEST_RECORD_PREFIX, NOTIFICATION_RECORD_PREFIX])
    const notifications = await result.memory.listCompletionNotifications(
      workspaceId,
      teamId,
      workItemId,
      resolveWorkItemCompletion,
    )
    const hasRetentionChanges = result.retentionResult.customersRedacted > 0 ||
      result.retentionResult.contactsRedacted > 0 ||
      result.retentionResult.requestsRedacted > 0
    if (!hasExternalCustomerOperation(result.loaded)) {
      try {
        await this.persist(
          workspaceId,
          result.loaded,
          result.memory.readWorkspaceState(workspaceId),
          hasRetentionChanges ? { retention: { evaluatedAt: result.retentionAt } } : {},
        )
      } catch (error) {
        if (!(error instanceof CustomerError && error.code === 'CustomerRevisionConflict')) throw error
        // Opportunistic retention and notification cleanup can be retried by the next read.
      }
    }
    return notifications
  }

  /** Invalidates completion candidates after a Work Item leaves the completed state.
   *
   * @param workspaceId Workspace containing the candidates.
   * @param teamId Work Item Team.
   * @param workItemId Reopened Work Item.
   * @param actorId Authenticated or service actor invalidating the candidates.
   * @returns A promise that resolves after matching candidates are removed.
   */
  async invalidateCompletionNotifications(workspaceId: string, teamId: string, workItemId: string, actorId: string): Promise<void> {
    await this.mutate(
      workspaceId,
      async (memory) => await memory.invalidateCompletionNotifications(workspaceId, teamId, workItemId, actorId),
      [NOTIFICATION_RECORD_PREFIX],
    )
  }

  /** Rejects a new cross-store operation while another Customer operation is pending.
   *
   * @param metadata Current Customer META operation markers.
   * @returns Nothing; throws when another operation owns the Workspace.
   */
  private assertNoOtherCustomerOperation(metadata: LoadedCustomerMetadata): void {
    if (metadata.pendingDeletion) {
      throw new CustomerError(409, 'CustomerDeletionInProgress', 'A Customer deletion is still being completed.')
    }
    if (metadata.pendingRetention) {
      throw new CustomerError(409, 'CustomerRetentionInProgress', 'Customer retention processing is still being completed.')
    }
    if (metadata.pendingMerge) {
      throw new CustomerError(409, 'CustomerMergeInProgress', 'A Customer merge is still being completed.')
    }
    if (metadata.pendingContactOperation) {
      throw new CustomerError(409, 'CustomerContactMutationInProgress', 'A Contact mutation is still being completed.')
    }
    if (metadata.pendingRequestOperation) {
      throw new CustomerError(409, 'CustomerRequestMutationInProgress', 'A Customer Request deletion is still being completed.')
    }
  }

  /** Rejects a Contact operation that cannot fit in its final atomic transaction.
   *
   * @param workspaceId Workspace containing the compared Customer graph.
   * @param previousState Graph loaded before the Contact mutation.
   * @param nextState Graph after the Contact mutation has been simulated.
   * @returns Nothing; throws before a durable Contact marker is written when the transaction is too large.
   */
  private assertContactMutationFitsTransaction(
    workspaceId: string,
    previousState: CustomerWorkspaceState,
    nextState: CustomerWorkspaceState,
  ): void {
    const previousRows = new Map(serializeState(workspaceId, previousState).map((row) => [row.recordKey, row]))
    const nextRows = new Map(serializeState(workspaceId, nextState).map((row) => [row.recordKey, row]))
    const changedRows = [...nextRows].filter(([recordKey, row]) => {
      const previous = previousRows.get(recordKey)
      return !previous || JSON.stringify(previous) !== JSON.stringify(row)
    }).length + [...previousRows.keys()].filter((recordKey) => !nextRows.has(recordKey)).length
    if (changedRows > this.atomicRecordLimit()) {
      throw new CustomerError(
        409,
        'CustomerTransactionTooLarge',
        'The Contact mutation is too large to commit atomically. Retry with a smaller graph.',
      )
    }
  }

  /** Rejects a prepared Request deletion that cannot fit in one final transaction.
   *
   * @param workspaceId Workspace containing the compared Customer graph.
   * @param previousState Graph loaded before the Request deletion.
   * @param nextState Graph after the Request deletion was simulated.
   * @returns Nothing; throws before a durable Request marker is written when the transaction is too large.
   */
  private assertRequestMutationFitsTransaction(
    workspaceId: string,
    previousState: CustomerWorkspaceState,
    nextState: CustomerWorkspaceState,
  ): void {
    const previousRows = new Map(serializeState(workspaceId, previousState).map((row) => [row.recordKey, row]))
    const nextRows = new Map(serializeState(workspaceId, nextState).map((row) => [row.recordKey, row]))
    const changedRows = [...nextRows].filter(([recordKey, row]) => {
      const previous = previousRows.get(recordKey)
      return !previous || JSON.stringify(previous) !== JSON.stringify(row)
    }).length + [...previousRows.keys()].filter((recordKey) => !nextRows.has(recordKey)).length
    if (changedRows > this.atomicRecordLimit()) {
      throw new CustomerError(
        409,
        'CustomerTransactionTooLarge',
        'The Customer Request deletion is too large to commit atomically. Retry with a smaller graph.',
      )
    }
  }

  /** Queries one Customer record category through a bounded number of rows.
   *
   * @param workspaceId Workspace partition to query.
   * @param recordPrefix Optional physical record prefix to keep the read focused.
   * @param maxRows Maximum number of rows to retain in memory for this read.
   * @param exactRecordKey Optional physical record key to read with an equality condition.
   * @returns Untrusted DynamoDB rows for the selected scope.
   */
  private async queryRows(
    workspaceId: string,
    recordPrefix?: string,
    maxRows = CUSTOMER_MAX_OPERATION_ROWS,
    exactRecordKey?: string,
  ): Promise<unknown[]> {
    const rows: unknown[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: exactRecordKey === undefined
          ? recordPrefix === undefined
            ? 'workspaceId = :workspaceId'
            : 'workspaceId = :workspaceId AND begins_with(recordKey, :recordPrefix)'
          : 'workspaceId = :workspaceId AND recordKey = :recordKey',
        ExpressionAttributeValues: {
          ':workspaceId': workspaceId,
          ...(recordPrefix === undefined ? {} : { ':recordPrefix': recordPrefix }),
          ...(exactRecordKey === undefined ? {} : { ':recordKey': exactRecordKey }),
        },
        ConsistentRead: true,
        Limit: 250,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      const pageItems = response.Items ?? []
      if (rows.length + pageItems.length > maxRows) {
        throw new CustomerError(
          413,
          'CustomerOperationTooLarge',
          'The Customer data set is too large to load in one operation.',
        )
      }
      rows.push(...pageItems)
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)
    return rows
  }

  /**
   * Reads every row under a prefix page by page and hands each decoded row to a visitor, holding
   * one page at a time.
   *
   * @param workspaceId Workspace partition to read.
   * @param recordPrefix Physical record prefix.
   * @param visit Receives each decoded row.
   * @returns A promise that resolves after the last page.
   */
  private async forEachRowPage(
    workspaceId: string,
    recordPrefix: string,
    visit: (row: DecodedCustomerRow) => void,
  ): Promise<void> {
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'workspaceId = :workspaceId AND begins_with(recordKey, :recordPrefix)',
        ExpressionAttributeValues: { ':workspaceId': workspaceId, ':recordPrefix': recordPrefix },
        ConsistentRead: true,
        Limit: 1_000,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const item of response.Items ?? []) {
        const decoded = decodeStoredRow(item, workspaceId)
        if (!decoded) throw new CustomerError(503, 'CustomerPersistenceCorrupt', 'A Customer record is malformed.')
        visit(decoded)
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)
  }

  /** Reads the optimistic Workspace metadata without loading unrelated records.
   *
   * @param workspaceId Workspace partition containing the META row.
   * @returns The current graph revision and any deletion operation awaiting recovery.
   */
  private async readWorkspaceMetadata(workspaceId: string): Promise<LoadedCustomerMetadata> {
    await this.ensureTable()
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { workspaceId, recordKey: 'META' },
      ConsistentRead: true,
    }))
    if (response.Item === undefined) return { revision: 0 }
    const decoded = decodeStoredRow(response.Item, workspaceId)
    if (!decoded || decoded.kind !== 'meta') {
      throw new CustomerError(503, 'CustomerPersistenceCorrupt', 'The Customer metadata row is malformed.')
    }
    return {
      revision: decoded.revision,
      ...(decoded.deletion ? { pendingDeletion: decoded.deletion } : {}),
      ...(decoded.retention ? { pendingRetention: decoded.retention } : {}),
      ...(decoded.merge ? { pendingMerge: decoded.merge } : {}),
      ...(decoded.contactOperation ? { pendingContactOperation: decoded.contactOperation } : {}),
      ...(decoded.requestOperation ? { pendingRequestOperation: decoded.requestOperation } : {}),
    }
  }

  /** Loads selected Workspace records without recovering a pending deletion.
   *
   * @param workspaceId Workspace partition to load.
   * @param recordPrefixes Optional physical prefixes; omitted loads the full graph.
   * @param maxRows Maximum number of rows to retain in memory for this read.
   * @param exactRecordKeys Optional physical record keys to read with equality conditions.
   * @returns The selected state, revision, and durable operation marker.
   */
  private async loadWithoutRecovery(
    workspaceId: string,
    recordPrefixes?: readonly string[],
    maxRows = CUSTOMER_MAX_OPERATION_ROWS,
    exactRecordKeys?: readonly string[],
  ): Promise<LoadedCustomerWorkspace> {
    const state = createEmptyState()
    const metadata = await this.readWorkspaceMetadata(workspaceId)
    let rows: unknown[]
    if (recordPrefixes === undefined && exactRecordKeys === undefined) {
      rows = await this.queryRows(workspaceId, undefined, maxRows)
    } else {
      rows = []
      let remainingRows = maxRows
      for (const recordKey of exactRecordKeys ?? []) {
        const exactRows = await this.queryRows(workspaceId, undefined, remainingRows, recordKey)
        rows.push(...exactRows)
        if (Number.isFinite(remainingRows)) remainingRows -= exactRows.length
      }
      for (const prefix of recordPrefixes ?? []) {
        const prefixRows = await this.queryRows(workspaceId, prefix, remainingRows)
        rows.push(...prefixRows)
        if (Number.isFinite(remainingRows)) remainingRows -= prefixRows.length
      }
    }
    for (const row of rows) {
      const decoded = decodeStoredRow(row, workspaceId)
      if (!decoded) throw new CustomerError(503, 'CustomerPersistenceCorrupt', 'A Customer record is malformed.')
      if (decoded.kind === 'meta') {
        if (recordPrefixes === undefined) continue
      } else if (decoded.kind === 'customer') {
        state.customers.set(decoded.value.id, decoded.value)
      } else if (decoded.kind === 'customer-receipt') {
        state.customerIdempotencyReceipts.set(decoded.value.customerId, decoded.value)
      } else if (decoded.kind === 'contact') {
        state.contacts.set(decoded.value.id, decoded.value)
      } else if (decoded.kind === 'request') {
        state.requests.set(decoded.value.id, decoded.value)
      } else if (decoded.kind === 'request-receipt') {
        state.requestIdempotencyReceipts.set(decoded.value.requestId, decoded.value)
      } else if (decoded.kind === 'contact-receipt') {
        state.contactIdempotencyReceipts.set(decoded.value.contactId, decoded.value)
      } else if (decoded.kind === 'view') {
        state.views.set(decoded.value.id, decoded.value)
      } else {
        state.notifications.set(decoded.value.id, decoded.value)
      }
    }
    const finalMetadata = await this.readWorkspaceMetadata(workspaceId)
    if (!sameCustomerMetadata(metadata, finalMetadata)) {
      throw new CustomerError(
        409,
        'CustomerSnapshotChanged',
        'Customer data changed while the read was in progress. Retry the read.',
      )
    }
    return {
      state,
      revision: metadata.revision,
      ...(metadata.pendingDeletion ? { pendingDeletion: metadata.pendingDeletion } : {}),
      ...(metadata.pendingRetention ? { pendingRetention: metadata.pendingRetention } : {}),
      ...(metadata.pendingMerge ? { pendingMerge: metadata.pendingMerge } : {}),
      ...(metadata.pendingContactOperation ? { pendingContactOperation: metadata.pendingContactOperation } : {}),
      ...(metadata.pendingRequestOperation ? { pendingRequestOperation: metadata.pendingRequestOperation } : {}),
    }
  }

  /** Loads selected Workspace records after completing recoverable operations.
   *
   * @param workspaceId Workspace partition to load.
   * @param recordPrefixes Optional physical prefixes for a focused load.
   * @param maxRows Maximum number of rows to retain in memory for this read.
   * @param exactRecordKeys Optional physical record keys to read with equality conditions.
   * @returns The selected state, revision, and durable operation markers.
   */
  private async load(
    workspaceId: string,
    recordPrefixes?: readonly string[],
    maxRows = CUSTOMER_MAX_OPERATION_ROWS,
    exactRecordKeys?: readonly string[],
  ): Promise<LoadedCustomerWorkspace> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const metadata = await this.readWorkspaceMetadata(workspaceId)
        if (metadata.pendingDeletion?.phase === 'customer') {
          await this.resumePendingDeletion(workspaceId, metadata.pendingDeletion)
          continue
        }
        if (metadata.pendingRetention) {
          await this.resumePendingRetention(workspaceId, metadata.pendingRetention)
          continue
        }
        const loaded = await this.loadWithoutRecovery(workspaceId, recordPrefixes, maxRows, exactRecordKeys)
        if (loaded.pendingDeletion?.phase === 'customer') {
          await this.resumePendingDeletion(workspaceId, loaded.pendingDeletion)
          continue
        }
        if (loaded.pendingRetention) {
          await this.resumePendingRetention(workspaceId, loaded.pendingRetention)
          continue
        }
        return loaded
      } catch (error) {
        if (
          error instanceof CustomerError &&
          error.code === 'CustomerSnapshotChanged' &&
          attempt < 2
        ) continue
        throw error
      }
    }
    throw new CustomerError(409, 'CustomerSnapshotChanged', 'Customer data changed while the read was in progress. Retry the read.')
  }

  /** Loads selected Workspace records into the shared in-memory application implementation.
   *
   * @param workspaceId Workspace partition to load.
   * @param recordPrefixes Optional physical prefixes for a focused load.
   * @param maxRows Maximum number of rows to retain in memory for this read.
   * @param exactRecordKeys Optional physical record keys to read with equality conditions.
   * @returns The in-memory client, loaded revision, and retention changes.
   */
  private async readMemory(
    workspaceId: string,
    recordPrefixes?: readonly string[],
    maxRows = CUSTOMER_MAX_OPERATION_ROWS,
    exactRecordKeys?: readonly string[],
  ): Promise<{
    memory: InMemoryCustomerClient
    loaded: LoadedCustomerWorkspace
    retentionResult: CustomerRetentionResult
    retentionAt: string
  }> {
    const loaded = await this.load(workspaceId, recordPrefixes, maxRows, exactRecordKeys)
    const memory = new InMemoryCustomerClient({ now: this.now, id: this.id })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    if (loaded.pendingDeletion?.phase === 'triage') {
      memory.maskCustomerOperation(workspaceId, [loaded.pendingDeletion.customerId])
    }
    if (loaded.pendingMerge) {
      memory.maskCustomerOperation(workspaceId, [loaded.pendingMerge.sourceCustomerId, loaded.pendingMerge.targetCustomerId])
    }
    const retentionAt = this.now().toISOString()
    const retentionResult = await memory.redactExpired(workspaceId, retentionAt)
    // The mutation's audit events compare against the graph after this implicit retention pass,
    // so redactions of expired records are not attributed to the requesting member.
    return {
      memory,
      loaded: this.audit ? { ...loaded, auditBaseline: memory.readWorkspaceStateWithoutRetention(workspaceId) } : loaded,
      retentionResult,
      retentionAt,
    }
  }

  /** Loads selected Workspace records and persists any retention redaction before returning it.
   *
   * @param workspaceId Workspace partition to load.
   * @param recordPrefixes Optional physical prefixes for a focused load.
   * @param maxRows Maximum number of rows to retain in memory for this read.
   * @param exactRecordKeys Optional physical record keys to read with equality conditions.
   * @returns The in-memory client and loaded revision.
   */
  private async readMemoryForRead(
    workspaceId: string,
    recordPrefixes?: readonly string[],
    maxRows = CUSTOMER_MAX_OPERATION_ROWS,
    exactRecordKeys?: readonly string[],
  ): Promise<{
    memory: InMemoryCustomerClient
    loaded: LoadedCustomerWorkspace
  }> {
    const result = await this.readMemory(workspaceId, recordPrefixes, maxRows, exactRecordKeys)
    if (!hasExternalCustomerOperation(result.loaded) && (
      result.retentionResult.customersRedacted > 0 ||
      result.retentionResult.contactsRedacted > 0 ||
      result.retentionResult.requestsRedacted > 0
    )) {
      await this.persist(workspaceId, result.loaded, result.memory.readWorkspaceState(workspaceId), {
        retention: { evaluatedAt: result.retentionAt },
      })
    }
    return result
  }

  /** Applies one in-memory operation and durably commits its graph diff.
   *
   * @param workspaceId Workspace partition to mutate.
   * @param operation Application operation executed against the selected state.
   * @param recordPrefixes Physical prefixes required by the operation.
   * @param synchronizeCounts Whether the complete graph should refresh denormalized Customer counts.
   * @param authorizationConditionChecks Live resource conditions joined to the write transaction.
   * @returns The operation result after the durable commit.
   */
  private async mutate<T>(
    workspaceId: string,
    operation: (memory: InMemoryCustomerClient) => Promise<T>,
    recordPrefixes: readonly string[],
    synchronizeCounts = false,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
  ): Promise<T> {
    const { memory, loaded } = await this.readMemory(workspaceId, recordPrefixes)
    if (hasExternalCustomerOperation(loaded)) {
      throw new CustomerError(409, 'CustomerOperationInProgress', 'A cross-store Customer operation is still being completed.')
    }
    const result = await operation(memory)
    if (synchronizeCounts) memory.synchronizeCustomerCounts(workspaceId)
    const nextState = memory.readWorkspaceState(workspaceId)
    await this.persist(
      workspaceId,
      loaded,
      nextState,
      authorizationConditionChecks ? { authorizationConditionChecks } : {},
    )
    return result
  }

  /** Commits one graph diff behind a Workspace-level optimistic fence. */
  private async persist(
    workspaceId: string,
    loaded: LoadedCustomerWorkspace,
    nextState: CustomerWorkspaceState,
    options: CustomerPersistOptions = {},
  ): Promise<void> {
    const contactMerge = options.contact?.expected.kind === 'merge' ? options.contact.expected : undefined
    // A retention sweep is a system change, and a merge with a cursor already committed its events
    // in the first step, possibly from an earlier request whose recorded set this one cannot see.
    if (!options.retention && options.merge?.expected.cursor === undefined) {
      this.prepareAudit(workspaceId, loaded.auditBaseline ?? loaded.state, nextState, options.merge?.expected ?? contactMerge)
    }
    try {
      await this.persistPrepared(workspaceId, loaded, nextState, options)
    } finally {
      // Events not taken by a transaction of this write must never ride on a later one.
      this.takeAuditItems()
    }
  }

  /**
   * Commits one graph diff whose audit events, if any, are already prepared.
   *
   * @param workspaceId - Workspace that owns the graph.
   * @param loaded - Graph and metadata revision read before the change.
   * @param nextState - Graph after the change.
   * @param options - Fences and resumable-operation markers of the write.
   * @returns A promise that resolves after every transaction of the write commits.
   */
  private async persistPrepared(
    workspaceId: string,
    loaded: LoadedCustomerWorkspace,
    nextState: CustomerWorkspaceState,
    options: CustomerPersistOptions,
  ): Promise<void> {
    const previousRows = new Map(serializeState(workspaceId, loaded.state).map((row) => [row.recordKey, row]))
    const nextRows = new Map(serializeState(workspaceId, nextState).map((row) => [row.recordKey, row]))
    const putItems: NonNullable<TransactWriteCommandInput['TransactItems']> = []
    for (const [recordKey, row] of nextRows) {
      const previous = previousRows.get(recordKey)
      if (!previous || JSON.stringify(previous) !== JSON.stringify(row)) putItems.push({ Put: { TableName: this.tableName, Item: row } })
    }
    const deleteRecordKeys = [...previousRows.keys()]
      .filter((recordKey) => !nextRows.has(recordKey))
      .sort(compareCustomerDeletionRecordKeys)
    const deleteItems: NonNullable<TransactWriteCommandInput['TransactItems']> = deleteRecordKeys.map((recordKey) => ({
      Delete: { TableName: this.tableName, Key: { workspaceId, recordKey } },
    }))
    if (options.deletion && deleteRecordKeys.length > 0) {
      let revision = await this.persistDeletionBatches(
        workspaceId,
        loaded.revision,
        deleteRecordKeys,
        options.deletion.customerId,
      )
      if (putItems.length > 0) {
        revision = await this.persistRecordItems(workspaceId, revision, putItems)
      }
      return
    }
    if (options.retention) {
      await this.persistRetentionBatches(
        workspaceId,
        loaded.revision,
        putItems,
        options.retention.evaluatedAt,
        options.retention.expected,
      )
      return
    }
    const recordItems = [...putItems, ...deleteItems]
    if (options.merge) {
      await this.persistMergeBatch(workspaceId, loaded.revision, recordItems, options.merge.expected)
      return
    }
    if (recordItems.length === 0 && !options.contact && !options.request) return
    await this.persistRecordItems(
      workspaceId,
      loaded.revision,
      recordItems,
      options.authorizationConditionChecks,
      options.contact?.expected,
      options.request?.expected,
    )
  }

  /** Persists one bounded Customer merge step and leaves a cursor for the next step. */
  private async persistMergeBatch(
    workspaceId: string,
    startingRevision: number,
    recordItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
    expectedMerge: CustomerMergeOperation,
  ): Promise<number> {
    const rootKeys = new Set([
      `CUSTOMER#${expectedMerge.sourceCustomerId}`,
      `CUSTOMER#${expectedMerge.targetCustomerId}`,
    ])
    const rootItems = recordItems.filter((item) => rootKeys.has(readRecordKey(item)))
    const childGroups = new Map<string, NonNullable<TransactWriteCommandInput['TransactItems']>[number][]>()
    for (const item of recordItems) {
      const recordKey = readRecordKey(item)
      if (rootKeys.has(recordKey)) continue
      const logicalKey = customerMergeLogicalChildKey(
        recordKey,
        expectedMerge.sourceCustomerId,
        expectedMerge.targetCustomerId,
      )
      if (expectedMerge.cursor !== undefined && compareCustomerRecordKeys(logicalKey, expectedMerge.cursor) <= 0) continue
      const group = childGroups.get(logicalKey) ?? []
      group.push(item)
      childGroups.set(logicalKey, group)
    }
    const childGroupsInOrder = [...childGroups.entries()].sort(([left], [right]) => compareCustomerRecordKeys(left, right))
    const childItems = childGroupsInOrder.flatMap(([, items]) => items)
    const maxChildItems = CUSTOMER_BATCH_RECORD_LIMIT - rootItems.length
    if (maxChildItems < 0) {
      throw new CustomerError(409, 'CustomerTransactionTooLarge', 'The Customer merge root graph is too large to commit atomically.')
    }
    if (childItems.length > maxChildItems) {
      const batch: NonNullable<TransactWriteCommandInput['TransactItems']>[number][] = []
      let cursor: string | undefined
      for (const [logicalKey, items] of childGroupsInOrder) {
        if (batch.length > 0 && batch.length + items.length > maxChildItems) break
        batch.push(...items)
        cursor = logicalKey
      }
      if (batch.length === 0 || cursor === undefined) {
        throw new CustomerError(409, 'CustomerTransactionTooLarge', 'A Customer merge child group is too large to commit atomically.')
      }
      await this.writeTransaction(workspaceId, startingRevision, batch, {
        expectedMerge,
        nextMerge: { ...expectedMerge, cursor },
      })
      return startingRevision + 1
    }
    await this.writeTransaction(workspaceId, startingRevision, [...childItems, ...rootItems], {
      expectedMerge,
    })
    return startingRevision + 1
  }

  /** Persists ordinary graph records in one atomic revision-fenced transaction. */
  private async persistRecordItems(
    workspaceId: string,
    startingRevision: number,
    recordItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
    authorizationConditionChecks?: CustomerAuthorizationConditionChecks,
    expectedContactOperation?: CustomerContactOperation,
    expectedRequestOperation?: CustomerRequestDeletionOperation,
  ): Promise<number> {
    const authorizationItems = authorizationConditionChecks ?? []
    if (recordItems.length + authorizationItems.length > this.atomicRecordLimit()) {
      throw new CustomerError(
        409,
        'CustomerTransactionTooLarge',
        'The Customer mutation is too large to commit atomically. Retry with a smaller graph.',
      )
    }
    return await this.writeTransaction(workspaceId, startingRevision, recordItems, {
      authorizationConditionChecks: authorizationItems,
      ...(expectedContactOperation ? { expectedContactOperation } : {}),
      ...(expectedRequestOperation ? { expectedRequestOperation } : {}),
    })
  }

  /** Persists retention changes through a cursor-bearing metadata operation. */
  private async persistRetentionBatches(
    workspaceId: string,
    startingRevision: number,
    putItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
    evaluatedAt: string,
    expectedRetention?: CustomerRetentionOperation,
  ): Promise<number> {
    const pendingItems = putItems
      .filter((item) => item.Put?.Item && typeof item.Put.Item.recordKey === 'string')
      .filter((item) => expectedRetention?.cursor === undefined || compareCustomerRecordKeys(
        readRecordKey(item),
        expectedRetention.cursor,
      ) > 0)
      .sort((left, right) => compareCustomerRecordKeys(readRecordKey(left), readRecordKey(right)))
    const batches = chunk(pendingItems, CUSTOMER_TRANSACTION_RECORD_LIMIT)
    let revision = startingRevision
    if (batches.length === 0) {
      if (!expectedRetention) return revision
      await this.writeTransaction(workspaceId, revision, [], { expectedRetention })
      return revision + 1
    }
    for (const [batchIndex, batch] of batches.entries()) {
      const cursor = readRecordKey(batch.at(-1))
      const hasRemainingItems = batchIndex + 1 < batches.length
      revision = await this.writeTransaction(
        workspaceId,
        revision,
        batch,
        {
          expectedRetention,
          nextRetention: hasRemainingItems ? { evaluatedAt, cursor } : undefined,
        },
      )
      expectedRetention = hasRemainingItems ? { evaluatedAt, cursor } : undefined
    }
    return revision
  }

  /** Persists or resumes a Customer deletion while keeping its cursor in META. */
  private async persistDeletionBatches(
    workspaceId: string,
    startingRevision: number,
    recordKeys: readonly string[],
    customerId: string,
    expectedDeletion?: CustomerDeletionOperation,
  ): Promise<number> {
    if (expectedDeletion && expectedDeletion.customerId !== customerId) {
      throw new CustomerError(
        409,
        'CustomerDeletionInProgress',
        'The pending Customer deletion does not match the requested Customer.',
      )
    }
    const pendingKeys = recordKeys
      .filter((recordKey) => expectedDeletion?.cursor === undefined || compareCustomerDeletionRecordKeys(recordKey, expectedDeletion.cursor) > 0)
      .sort(compareCustomerDeletionRecordKeys)
    let revision = startingRevision
    if (pendingKeys.length === 0) {
      if (!expectedDeletion) return revision
      await this.writeTransaction(
        workspaceId,
        revision,
        [],
        { expectedDeletion },
      )
      return revision + 1
    }
    const batches = chunk(pendingKeys, CUSTOMER_BATCH_RECORD_LIMIT)
    for (const [batchIndex, batch] of batches.entries()) {
      const cursor = batch.at(-1)
      if (cursor === undefined) continue
      const hasRemainingKeys = batchIndex + 1 < batches.length
      revision = await this.writeTransaction(
        workspaceId,
        revision,
        batch.map((recordKey) => ({
          Delete: { TableName: this.tableName, Key: { workspaceId, recordKey } },
        })),
        {
          expectedDeletion,
          nextDeletion: hasRemainingKeys
            ? { customerId, phase: expectedDeletion?.phase ?? 'customer', cursor }
            : undefined,
        },
      )
      expectedDeletion = hasRemainingKeys
        ? { customerId, phase: expectedDeletion?.phase ?? 'customer', cursor }
        : undefined
    }
    return revision
  }

  /**
   * Resumes a durable deletion marker before exposing the Customer graph.
   *
   * @param workspaceId - Workspace containing the Customer.
   * @param pendingDeletion - Durable deletion marker to complete; its audit event, when any, was
   *   written when the deletion entered the customer phase.
   * @returns A promise that resolves after the Customer's records are deleted.
   */
  private async resumePendingDeletion(
    workspaceId: string,
    pendingDeletion: CustomerDeletionOperation,
  ): Promise<void> {
    const loaded = await this.loadWithoutRecovery(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
      REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX,
      NOTIFICATION_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const recordKeys = serializeState(workspaceId, loaded.state)
      .filter((row) => isOwnedByCustomer(row, pendingDeletion.customerId))
      .map((row) => row.recordKey)
      .sort(compareCustomerDeletionRecordKeys)
    await this.persistDeletionBatches(
      workspaceId,
      loaded.revision,
      recordKeys,
      pendingDeletion.customerId,
      pendingDeletion,
    )
  }

  /** Recomputes and resumes a retention operation using its original timestamp. */
  private async resumePendingRetention(
    workspaceId: string,
    pendingRetention: CustomerRetentionOperation,
  ): Promise<void> {
    const loaded = await this.loadWithoutRecovery(workspaceId, [
      CUSTOMER_RECORD_PREFIX,
      CONTACT_RECORD_PREFIX,
      REQUEST_RECORD_PREFIX,
    ], CUSTOMER_UNBOUNDED_READ_LIMIT)
    const memory = new InMemoryCustomerClient({
      now: () => new Date(pendingRetention.evaluatedAt),
      id: this.id,
    })
    memory.replaceWorkspaceState(workspaceId, loaded.state)
    await memory.redactExpired(workspaceId, pendingRetention.evaluatedAt)
    await this.persist(
      workspaceId,
      loaded,
      memory.readWorkspaceStateWithoutRetention(workspaceId),
      { retention: { evaluatedAt: pendingRetention.evaluatedAt, expected: pendingRetention } },
    )
  }

  /** Writes one bounded record batch and advances the Workspace metadata fence. */
  private async writeTransaction(
    workspaceId: string,
    expectedRevision: number,
    recordItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
    options: CustomerTransactionOptions = {},
  ): Promise<number> {
    const authorizationConditionChecks = options.authorizationConditionChecks ?? []
    const auditItems = this.takeAuditItems()
    if (recordItems.length + authorizationConditionChecks.length + auditItems.length + 1 > 100) {
      throw new CustomerError(
        409,
        'CustomerTransactionTooLarge',
        'The Customer transaction exceeds DynamoDB limits.',
      )
    }
    const nextRevision = expectedRevision + 1
    const conditionParts = expectedRevision === 0
      ? ['attribute_not_exists(recordKey)']
      : ['#revision = :revision']
    const expressionAttributeNames: Record<string, string> = expectedRevision === 0
      ? {}
      : { '#revision': 'revision' }
    const expressionAttributeValues: Record<string, unknown> = expectedRevision === 0
      ? {}
      : { ':revision': expectedRevision }
    if (expectedRevision !== 0 || options.expectedDeletion || options.expectedRetention || options.expectedMerge || options.expectedContactOperation || options.expectedRequestOperation) {
      expressionAttributeNames['#deletion'] = 'deletion'
      expressionAttributeNames['#retention'] = 'retention'
      expressionAttributeNames['#merge'] = 'merge'
      expressionAttributeNames['#contactOperation'] = 'contactOperation'
      expressionAttributeNames['#requestOperation'] = 'requestOperation'
    }
    if (options.expectedDeletion) {
      conditionParts.push(
        '#deletion.#deletionCustomerId = :deletionCustomerId',
        options.expectedDeletion.cursor === undefined
          ? 'attribute_not_exists(#deletion.#deletionCursor)'
        : '#deletion.#deletionCursor = :deletionCursor',
        'attribute_not_exists(#retention)',
        'attribute_not_exists(#merge)',
        'attribute_not_exists(#contactOperation)',
        'attribute_not_exists(#requestOperation)',
      )
      expressionAttributeNames['#deletion'] = 'deletion'
      expressionAttributeNames['#deletionCustomerId'] = 'customerId'
      expressionAttributeNames['#deletionPhase'] = 'phase'
      expressionAttributeNames['#deletionCursor'] = 'cursor'
      expressionAttributeValues[':deletionCustomerId'] = options.expectedDeletion.customerId
      conditionParts.push('#deletion.#deletionPhase = :deletionPhase')
      expressionAttributeValues[':deletionPhase'] = options.expectedDeletion.phase
      if (options.expectedDeletion.cursor !== undefined) {
        expressionAttributeValues[':deletionCursor'] = options.expectedDeletion.cursor
      }
    } else if (options.expectedRetention) {
      conditionParts.push(
        '#retention.#retentionEvaluatedAt = :retentionEvaluatedAt',
        options.expectedRetention.cursor === undefined
          ? 'attribute_not_exists(#retention.#retentionCursor)'
        : '#retention.#retentionCursor = :retentionCursor',
        'attribute_not_exists(#deletion)',
        'attribute_not_exists(#merge)',
        'attribute_not_exists(#contactOperation)',
        'attribute_not_exists(#requestOperation)',
      )
      expressionAttributeNames['#retention'] = 'retention'
      expressionAttributeNames['#retentionEvaluatedAt'] = 'evaluatedAt'
      expressionAttributeNames['#retentionCursor'] = 'cursor'
      expressionAttributeValues[':retentionEvaluatedAt'] = options.expectedRetention.evaluatedAt
      if (options.expectedRetention.cursor !== undefined) {
        expressionAttributeValues[':retentionCursor'] = options.expectedRetention.cursor
      }
    } else if (options.expectedMerge) {
      conditionParts.push(
        '#merge.#mergeSource = :mergeSource',
        '#merge.#mergeTarget = :mergeTarget',
        '#merge.#mergeSourceRevision = :mergeSourceRevision',
        '#merge.#mergeTargetRevision = :mergeTargetRevision',
        options.expectedMerge.cursor === undefined
          ? 'attribute_not_exists(#merge.#mergeCursor)'
        : '#merge.#mergeCursor = :mergeCursor',
        'attribute_not_exists(#deletion)',
        'attribute_not_exists(#retention)',
        'attribute_not_exists(#contactOperation)',
        'attribute_not_exists(#requestOperation)',
      )
      expressionAttributeNames['#merge'] = 'merge'
      expressionAttributeNames['#mergeSource'] = 'sourceCustomerId'
      expressionAttributeNames['#mergeTarget'] = 'targetCustomerId'
      expressionAttributeNames['#mergeSourceRevision'] = 'sourceExpectedRevision'
      expressionAttributeNames['#mergeTargetRevision'] = 'targetExpectedRevision'
      expressionAttributeNames['#mergeCursor'] = 'cursor'
      expressionAttributeValues[':mergeSource'] = options.expectedMerge.sourceCustomerId
      expressionAttributeValues[':mergeTarget'] = options.expectedMerge.targetCustomerId
      expressionAttributeValues[':mergeSourceRevision'] = options.expectedMerge.sourceExpectedRevision
      expressionAttributeValues[':mergeTargetRevision'] = options.expectedMerge.targetExpectedRevision
      if (options.expectedMerge.cursor !== undefined) {
        expressionAttributeValues[':mergeCursor'] = options.expectedMerge.cursor
      }
    } else if (options.expectedContactOperation) {
      const expectedContactOperation = options.expectedContactOperation
      expressionAttributeNames['#contactOperationKind'] = 'kind'
      expressionAttributeNames['#contactOperationCustomerId'] = 'customerId'
      expressionAttributeValues[':contactOperationKind'] = expectedContactOperation.kind
      expressionAttributeValues[':contactOperationCustomerId'] = expectedContactOperation.customerId
      conditionParts.push(
        '#contactOperation.#contactOperationKind = :contactOperationKind',
        '#contactOperation.#contactOperationCustomerId = :contactOperationCustomerId',
        'attribute_not_exists(#deletion)',
        'attribute_not_exists(#retention)',
        'attribute_not_exists(#merge)',
        'attribute_not_exists(#requestOperation)',
      )
      if (expectedContactOperation.kind === 'deletion') {
        expressionAttributeNames['#contactOperationContactId'] = 'contactId'
        expressionAttributeNames['#contactOperationExpectedRevision'] = 'expectedRevision'
        expressionAttributeValues[':contactOperationContactId'] = expectedContactOperation.contactId
        expressionAttributeValues[':contactOperationExpectedRevision'] = expectedContactOperation.expectedRevision
        conditionParts.push(
          '#contactOperation.#contactOperationContactId = :contactOperationContactId',
          '#contactOperation.#contactOperationExpectedRevision = :contactOperationExpectedRevision',
        )
      } else {
        expressionAttributeNames['#contactOperationSourceContactId'] = 'sourceContactId'
        expressionAttributeNames['#contactOperationTargetContactId'] = 'targetContactId'
        expressionAttributeNames['#contactOperationSourceExpectedRevision'] = 'sourceExpectedRevision'
        expressionAttributeNames['#contactOperationTargetExpectedRevision'] = 'targetExpectedRevision'
        expressionAttributeValues[':contactOperationSourceContactId'] = expectedContactOperation.sourceContactId
        expressionAttributeValues[':contactOperationTargetContactId'] = expectedContactOperation.targetContactId
        expressionAttributeValues[':contactOperationSourceExpectedRevision'] = expectedContactOperation.sourceExpectedRevision
        expressionAttributeValues[':contactOperationTargetExpectedRevision'] = expectedContactOperation.targetExpectedRevision
        conditionParts.push(
          '#contactOperation.#contactOperationSourceContactId = :contactOperationSourceContactId',
          '#contactOperation.#contactOperationTargetContactId = :contactOperationTargetContactId',
          '#contactOperation.#contactOperationSourceExpectedRevision = :contactOperationSourceExpectedRevision',
          '#contactOperation.#contactOperationTargetExpectedRevision = :contactOperationTargetExpectedRevision',
        )
      }
    } else if (options.expectedRequestOperation) {
      const expectedRequestOperation = options.expectedRequestOperation
      expressionAttributeNames['#requestOperationKind'] = 'kind'
      expressionAttributeNames['#requestOperationCustomerId'] = 'customerId'
      expressionAttributeNames['#requestOperationRequestId'] = 'requestId'
      expressionAttributeNames['#requestOperationExpectedRevision'] = 'expectedRevision'
      expressionAttributeValues[':requestOperationKind'] = expectedRequestOperation.kind
      expressionAttributeValues[':requestOperationCustomerId'] = expectedRequestOperation.customerId
      expressionAttributeValues[':requestOperationRequestId'] = expectedRequestOperation.requestId
      expressionAttributeValues[':requestOperationExpectedRevision'] = expectedRequestOperation.expectedRevision
      conditionParts.push(
        '#requestOperation.#requestOperationKind = :requestOperationKind',
        '#requestOperation.#requestOperationCustomerId = :requestOperationCustomerId',
        '#requestOperation.#requestOperationRequestId = :requestOperationRequestId',
        '#requestOperation.#requestOperationExpectedRevision = :requestOperationExpectedRevision',
        'attribute_not_exists(#deletion)',
        'attribute_not_exists(#retention)',
        'attribute_not_exists(#merge)',
        'attribute_not_exists(#contactOperation)',
      )
    } else if (expectedRevision !== 0) {
      conditionParts.push(
        'attribute_not_exists(#deletion)',
        'attribute_not_exists(#retention)',
        'attribute_not_exists(#merge)',
        'attribute_not_exists(#contactOperation)',
        'attribute_not_exists(#requestOperation)',
      )
    }
    const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      ...authorizationConditionChecks,
      ...recordItems,
      {
        Put: {
          TableName: this.tableName,
          Item: {
            workspaceId,
            recordKey: 'META',
            entityType: 'meta',
            revision: nextRevision,
            ...(options.nextDeletion ? { deletion: options.nextDeletion } : {}),
            ...(options.nextRetention ? { retention: options.nextRetention } : {}),
            ...(options.nextMerge ? { merge: options.nextMerge } : {}),
            ...(options.nextContactOperation ? { contactOperation: options.nextContactOperation } : {}),
            ...(options.nextRequestOperation ? { requestOperation: options.nextRequestOperation } : {}),
          },
          ConditionExpression: conditionParts.join(' AND '),
          ...(Object.keys(expressionAttributeNames).length > 0
            ? { ExpressionAttributeNames: expressionAttributeNames }
            : {}),
          ...(Object.keys(expressionAttributeValues).length > 0
            ? { ExpressionAttributeValues: expressionAttributeValues }
            : {}),
        },
      },
      ...auditItems,
    ]
    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactItems }))
    } catch (error) {
      const metadataIndex = authorizationConditionChecks.length + recordItems.length
      if (isAwsNamedError(error, 'ConditionalCheckFailedException') ||
        isConditionalFailureAtOnly(error, metadataIndex)) {
        throw new CustomerError(409, 'CustomerRevisionConflict', 'Customer data changed. Reload and try again.', { cause: error })
      }
      if (isOnlyConditionalFailureBefore(error, authorizationConditionChecks.length)) {
        throw new CustomerError(
          409,
          'CustomerAuthorizationChanged',
          'Customer authorization changed during the mutation. Reload and try again.',
          { cause: error },
        )
      }
      if (readConditionalFailureIndexes(error)?.length) {
        throw new CustomerError(
          409,
          'CustomerRevisionConflict',
          'Customer data changed during the mutation. Reload and try again.',
          { cause: error },
        )
      }
      throw error
    }
    return nextRevision
  }

  /** Ensures the local development table exists before a read or write. */
  private async ensureTable(): Promise<void> {
    if (!this.bootstrapLocalTable) return
    this.tableReady ??= this.createLocalTableIfMissing()
    await this.tableReady
  }

  /** Creates the minimal local table required by the adapter. */
  private async createLocalTableIfMissing(): Promise<void> {
    try {
      await this.dynamoDbClient.send(new DescribeTableCommand({ TableName: this.tableName }))
      return
    } catch (error) {
      if (!isAwsNamedError(error, 'ResourceNotFoundException')) throw error
    }
    try {
      await this.dynamoDbClient.send(new CreateTableCommand({
        TableName: this.tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'workspaceId', AttributeType: 'S' },
          { AttributeName: 'recordKey', AttributeType: 'S' },
          { AttributeName: 'retentionPartition', AttributeType: 'S' },
          { AttributeName: 'retentionDueAt', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryName', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryTier', AttributeType: 'S' },
          { AttributeName: 'customerDirectorySize', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryStatus', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryHealth', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryBusinessValue', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryRequestCount', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryOpenRequestCount', AttributeType: 'S' },
          { AttributeName: 'customerDirectoryUpdatedAt', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'workspaceId', KeyType: 'HASH' },
          { AttributeName: 'recordKey', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: CUSTOMER_RETENTION_INDEX_NAME,
            KeySchema: [
              { AttributeName: 'retentionPartition', KeyType: 'HASH' },
              { AttributeName: 'retentionDueAt', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'KEYS_ONLY' },
          },
          ...Object.values(CUSTOMER_DIRECTORY_INDEXES).map((index) => ({
            IndexName: index.indexName,
            KeySchema: [
              { AttributeName: 'workspaceId', KeyType: 'HASH' as const },
              { AttributeName: index.sortAttribute, KeyType: 'RANGE' as const },
            ],
            Projection: { ProjectionType: 'ALL' as const },
          })),
        ],
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ResourceInUseException')) throw error
    }
    await waitUntilTableExists({ client: this.dynamoDbClient, maxWaitTime: 30 }, { TableName: this.tableName })
  }
}

/** A loaded Customer state and its Workspace mutation fence. */
type LoadedCustomerWorkspace = {
  /** All graph records loaded from DynamoDB. */
  state: CustomerWorkspaceState
  /** Revision stored by the Workspace control row. */
  revision: number
  /** Durable deletion marker, when a previous deletion stopped mid-operation. */
  pendingDeletion?: CustomerDeletionOperation
  /** Durable retention marker, when a previous redaction stopped mid-operation. */
  pendingRetention?: CustomerRetentionOperation
  /** Durable merge marker, when external Triage links await repointing. */
  pendingMerge?: CustomerMergeOperation
  /** Durable Contact operation marker, when Triage reverse links are being checked. */
  pendingContactOperation?: CustomerContactOperation
  /** Durable Customer Request operation marker, when Triage reverse links are being checked. */
  pendingRequestOperation?: CustomerRequestDeletionOperation
  /**
   * Graph after the read's implicit retention pass, compared by the mutation's audit events
   * instead of `state`; absent when the graph was not read through retention or is not audited.
   */
  auditBaseline?: CustomerWorkspaceState
}

/** Metadata returned by a focused read of the Customer control row. */
type LoadedCustomerMetadata = {
  /** Current Workspace graph revision. */
  revision: number
  /** Durable deletion marker, when a deletion is awaiting recovery. */
  pendingDeletion?: CustomerDeletionOperation
  /** Durable retention marker, when a redaction is awaiting recovery. */
  pendingRetention?: CustomerRetentionOperation
  /** Durable merge marker, when external Triage links await repointing. */
  pendingMerge?: CustomerMergeOperation
  /** Durable Contact operation marker, when Triage reverse links are being checked. */
  pendingContactOperation?: CustomerContactOperation
  /** Durable Customer Request operation marker, when Triage reverse links are being checked. */
  pendingRequestOperation?: CustomerRequestDeletionOperation
}

/** Optional mutation behavior selected by a Customer adapter operation. */
type CustomerPersistOptions = {
  /** Live resource authorization conditions that must remain true at commit time. */
  authorizationConditionChecks?: CustomerAuthorizationConditionChecks
  /** Customer deletion that must be committed through a resumable cursor. */
  deletion?: { customerId: string }
  /** Retention evaluation that must be committed through a resumable cursor. */
  retention?: {
    /** Timestamp used to decide which records were expired. */
    evaluatedAt: string
    /** Retention marker that must still be present before the commit. */
    expected?: CustomerRetentionOperation
  }
  /** Customer merge whose graph changes must commit behind its marker. */
  merge?: {
    /** Merge marker that must still be present before the commit. */
    expected: CustomerMergeOperation
  }
  /** Contact mutation whose marker must still be present before the commit. */
  contact?: {
    /** Contact operation marker that must still be present before the commit. */
    expected: CustomerContactOperation
  }
  /** Customer Request deletion whose marker must still be present before the commit. */
  request?: {
    /** Request operation marker that must still be present before the commit. */
    expected: CustomerRequestDeletionOperation
  }
}

/** Durable state used to resume a multi-transaction Customer deletion. */
type CustomerDeletionOperation = {
  /** Customer whose owned records are being removed. */
  customerId: string
  /** Phase that owns the next retry of the cross-store deletion. */
  phase: 'triage' | 'customer'
  /** Last record key removed by the committed deletion batch. */
  cursor?: string
}

/** Durable state used to resume a cross-store Customer merge. */
type CustomerMergeOperation = {
  /** Customer being merged away. */
  sourceCustomerId: string
  /** Customer retained by the merge. */
  targetCustomerId: string
  /** Source revision captured before external links are changed. */
  sourceExpectedRevision: number
  /** Target revision captured before external links are changed. */
  targetExpectedRevision: number
  /** Last Customer record key committed by a partial merge step. */
  cursor?: string
}

/** Durable state used to resume a multi-transaction retention redaction. */
type CustomerRetentionOperation = {
  /** Timestamp used to decide which records were expired. */
  evaluatedAt: string
  /** Last record key redacted by the committed retention batch. */
  cursor?: string
}

/** Options for one metadata-fenced DynamoDB transaction. */
type CustomerTransactionOptions = {
  /** Live resource authorization conditions joined to this transaction. */
  authorizationConditionChecks?: CustomerAuthorizationConditionChecks
  /** Marker that must still be present before the transaction may commit. */
  expectedDeletion?: CustomerDeletionOperation
  /** Marker to store with the next metadata revision. */
  nextDeletion?: CustomerDeletionOperation
  /** Retention marker that must still be present before the transaction may commit. */
  expectedRetention?: CustomerRetentionOperation
  /** Retention marker to store with the next metadata revision. */
  nextRetention?: CustomerRetentionOperation
  /** Merge marker that must still be present before the transaction may commit. */
  expectedMerge?: CustomerMergeOperation
  /** Merge marker to store with the next metadata revision. */
  nextMerge?: CustomerMergeOperation
  /** Contact operation marker that must still be present before the transaction may commit. */
  expectedContactOperation?: CustomerContactOperation
  /** Contact operation marker to store with the next metadata revision. */
  nextContactOperation?: CustomerContactOperation
  /** Customer Request deletion marker that must still be present before the commit. */
  expectedRequestOperation?: CustomerRequestDeletionOperation
  /** Customer Request deletion marker to store with the next metadata revision. */
  nextRequestOperation?: CustomerRequestDeletionOperation
}

/** Physical index definition for one Customer directory sort field. */
type CustomerDirectoryIndex = {
  /** DynamoDB global secondary index name. */
  indexName: string
  /** Customer row attribute used as the index sort key. */
  sortAttribute: keyof StoredCustomerDirectoryIndexFields
}

/** Sort-key attributes projected onto every Customer root. */
type StoredCustomerDirectoryIndexFields = {
  /** Name sort key. */
  customerDirectoryName: string
  /** Tier sort key. */
  customerDirectoryTier: string
  /** Size sort key. */
  customerDirectorySize: string
  /** Status sort key. */
  customerDirectoryStatus: string
  /** Health sort key. */
  customerDirectoryHealth: string
  /** Business-value sort key. */
  customerDirectoryBusinessValue: string
  /** Request-count sort key. */
  customerDirectoryRequestCount: string
  /** Open-request-count sort key. */
  customerDirectoryOpenRequestCount: string
  /** Updated-at sort key. */
  customerDirectoryUpdatedAt: string
}

/** Optional sparse-index attributes carried by unredacted Customer-owned rows. */
type StoredRetentionIndexFields = {
  /** Constant sparse-index partition value. */
  retentionPartition?: typeof CUSTOMER_RETENTION_INDEX_PARTITION
  /** Expiry instant used as the sparse-index sort key. */
  retentionDueAt?: string
}

/** Stored row variants used by the Customer single-table adapter. */
type StoredCustomerRow =
  | ({
      /** Workspace partition key. */
      workspaceId: string
      /** Metadata sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'meta'
      /** Workspace graph revision. */
      revision: number
      /** Deletion operation awaiting recovery, when present. */
      deletion?: CustomerDeletionOperation
      /** Retention operation awaiting recovery, when present. */
      retention?: CustomerRetentionOperation
      /** Merge operation awaiting external association repointing, when present. */
      merge?: CustomerMergeOperation
      /** Contact operation awaiting Triage reverse-association checks, when present. */
      contactOperation?: CustomerContactOperation
      /** Customer Request operation awaiting Triage reverse-association checks, when present. */
      requestOperation?: CustomerRequestDeletionOperation
    }
  | {
      /** Workspace partition key. */
      workspaceId: string
      /** Customer sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'customer'
      /** Persisted Customer value. */
      customer: Customer
    } & StoredRetentionIndexFields & StoredCustomerDirectoryIndexFields)
  | {
      /** Workspace partition key. */
      workspaceId: string
      /** Customer creation receipt sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'customer-idempotency-receipt'
      /** Content-free receipt for a keyed Customer creation. */
      receipt: CustomerIdempotencyReceipt
    }
  | ({
      /** Workspace partition key. */
      workspaceId: string
      /** Contact sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'contact'
      /** Persisted Contact value. */
      contact: CustomerContact
    } & StoredRetentionIndexFields)
  | ({
      /** Workspace partition key. */
      workspaceId: string
      /** Customer Request sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'request'
      /** Persisted Customer Request value. */
      request: CustomerRequest
    } & StoredRetentionIndexFields)
  | {
      /** Workspace partition key. */
      workspaceId: string
      /** Deleted Customer Request receipt sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'request-idempotency-receipt'
      /** Content-free receipt for a deleted keyed Customer Request. */
      receipt: CustomerRequestIdempotencyReceipt
    }
  | {
      /** Workspace partition key. */
      workspaceId: string
      /** Customer Contact receipt sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'contact-idempotency-receipt'
      /** Content-free receipt for a deleted keyed Customer Contact. */
      receipt: CustomerContactIdempotencyReceipt
    }
  | {
      /** Workspace partition key. */
      workspaceId: string
      /** Saved view sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'view'
      /** Persisted saved view value. */
      view: CustomerSavedView
    }
  | {
      /** Workspace partition key. */
      workspaceId: string
      /** Notification sort key. */
      recordKey: string
      /** Row discriminator. */
      entityType: 'completion-notification'
      /** Persisted completion notification value. */
      notification: CustomerCompletionNotification
    }

/** Decoded Customer row variants with a narrowed value. */
type DecodedCustomerRow =
  | {
      /** Narrowed row discriminator. */
      kind: 'meta'
      /** Workspace graph revision. */
      revision: number
      /** Deletion operation awaiting recovery, when present. */
      deletion?: CustomerDeletionOperation
      /** Retention operation awaiting recovery, when present. */
      retention?: CustomerRetentionOperation
      /** Merge operation awaiting external association repointing, when present. */
      merge?: CustomerMergeOperation
      /** Contact operation awaiting Triage reverse-association checks, when present. */
      contactOperation?: CustomerContactOperation
      /** Customer Request operation awaiting Triage reverse-association checks, when present. */
      requestOperation?: CustomerRequestDeletionOperation
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'customer'
      /** Decoded Customer value. */
      value: Customer
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'customer-receipt'
      /** Decoded receipt for a keyed Customer creation. */
      value: CustomerIdempotencyReceipt
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'contact'
      /** Decoded Contact value. */
      value: CustomerContact
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'request'
      /** Decoded Customer Request value. */
      value: CustomerRequest
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'request-receipt'
      /** Decoded receipt for a deleted keyed Customer Request. */
      value: CustomerRequestIdempotencyReceipt
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'contact-receipt'
      /** Decoded receipt for a deleted keyed Customer Contact. */
      value: CustomerContactIdempotencyReceipt
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'view'
      /** Decoded saved view value. */
      value: CustomerSavedView
    }
  | {
      /** Narrowed row discriminator. */
      kind: 'notification'
      /** Decoded completion notification value. */
      value: CustomerCompletionNotification
    }

/** Creates an empty graph state. */
function createEmptyState(): CustomerWorkspaceState {
  return {
    customers: new Map(),
    contacts: new Map(),
    requests: new Map(),
    customerIdempotencyReceipts: new Map(),
    requestIdempotencyReceipts: new Map(),
    contactIdempotencyReceipts: new Map(),
    views: new Map(),
    notifications: new Map(),
  }
}

/** Serializes all graph records into deterministic Customer rows. */
function serializeState(workspaceId: string, state: CustomerWorkspaceState): StoredCustomerRow[] {
  return [
    ...[...state.customers.values()].map((customer): StoredCustomerRow => ({
      workspaceId,
      recordKey: `CUSTOMER#${customer.id}`,
      entityType: 'customer',
      customer,
      ...createCustomerDirectoryIndexFields(customer),
      ...createRetentionIndexFields(customer.retention),
    })),
    ...[...state.contacts.values()].map((contact): StoredCustomerRow => ({
      workspaceId,
      recordKey: customerContactRecordKey(contact.customerId, contact.id),
      entityType: 'contact',
      contact,
      ...createRetentionIndexFields(contact.retention),
    })),
    ...[...state.requests.values()].map((request): StoredCustomerRow => ({
      workspaceId,
      recordKey: customerRequestRecordKey(request.customerId, request.id),
      entityType: 'request',
      request,
      ...createRetentionIndexFields(request.retention),
    })),
    ...[...state.customerIdempotencyReceipts.values()].map((receipt): StoredCustomerRow => ({
      workspaceId,
      recordKey: `${CUSTOMER_IDEMPOTENCY_RECEIPT_RECORD_PREFIX}${receipt.customerId}`,
      entityType: 'customer-idempotency-receipt',
      receipt,
    })),
    ...[...state.requestIdempotencyReceipts.values()].map((receipt): StoredCustomerRow => ({
      workspaceId,
      recordKey: `${REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX}${receipt.requestId}`,
      entityType: 'request-idempotency-receipt',
      receipt,
    })),
    ...[...state.contactIdempotencyReceipts.values()].map((receipt): StoredCustomerRow => ({
      workspaceId,
      recordKey: `${CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX}${receipt.contactId}`,
      entityType: 'contact-idempotency-receipt',
      receipt,
    })),
    ...[...state.views.values()].map((view): StoredCustomerRow => ({ workspaceId, recordKey: `VIEW#${view.id}`, entityType: 'view', view })),
    ...[...state.notifications.values()].map((notification): StoredCustomerRow => ({ workspaceId, recordKey: `NOTIFICATION#${notification.id}`, entityType: 'completion-notification', notification })),
  ]
}

/** Creates sparse retention-index attributes for one unredacted record.
 *
 * @param retention Retention metadata attached to the Customer-owned record.
 * @returns Sparse index attributes, or an empty object for records that are not due.
 */
function createRetentionIndexFields(
  retention: CustomerRetention | undefined,
): StoredRetentionIndexFields {
  if (retention?.expiresAt === undefined || retention.redactedAt !== undefined) return {}
  return {
    retentionPartition: CUSTOMER_RETENTION_INDEX_PARTITION,
    retentionDueAt: retention.expiresAt,
  }
}

/** Creates sort-key values for every Customer directory index. */
function createCustomerDirectoryIndexFields(customer: Customer): StoredCustomerDirectoryIndexFields {
  const tieBreaker = `\u0000${customer.id}`
  return {
    customerDirectoryName: `${customer.name.toLocaleLowerCase('en-US')}${tieBreaker}`,
    customerDirectoryTier: `${customer.tier}${tieBreaker}`,
    customerDirectorySize: `${customer.size}${tieBreaker}`,
    customerDirectoryStatus: `${customer.status}${tieBreaker}`,
    customerDirectoryHealth: `${customer.health}${tieBreaker}`,
    customerDirectoryBusinessValue: `${encodeSortableNumber(customer.businessValue ?? -1, 9)}${tieBreaker}`,
    customerDirectoryRequestCount: `${encodeSortableNumber(customer.requestCount, 12)}${tieBreaker}`,
    customerDirectoryOpenRequestCount: `${encodeSortableNumber(customer.openRequestCount, 12)}${tieBreaker}`,
    customerDirectoryUpdatedAt: `${customer.updatedAt}${tieBreaker}`,
  }
}

/** Checks whether a Customer root is safe to expose at a frozen directory-read timestamp. */
function isCustomerVisibleAtRetentionCutoff(customer: Customer, retentionCutoff: string): boolean {
  return customer.retention?.redactedAt === undefined &&
    (customer.retention?.expiresAt === undefined || customer.retention.expiresAt > retentionCutoff)
}

/** Encodes a bounded nonnegative sort value as a fixed-width string. */
function encodeSortableNumber(value: number, width: number): string {
  const normalized = Math.max(0, Math.round(value * (width === 9 ? 1_000_000 : 1)))
  return String(normalized).padStart(width, '0')
}

/** Builds the physical Contact key scoped to its owning Customer. */
function customerContactRecordKey(customerId: string, contactId: string): string {
  return `${CONTACT_RECORD_PREFIX}${customerId}#${contactId}`
}

/** Builds the exact physical Customer root key used by a focused detail read. */
function customerRecordKey(customerId: string): string {
  return `${CUSTOMER_RECORD_PREFIX}${customerId}`
}

/** Builds the physical Request key scoped to its owning Customer. */
function customerRequestRecordKey(customerId: string, requestId: string): string {
  return `${REQUEST_RECORD_PREFIX}${customerId}#${requestId}`
}

/** Builds the prefix for all Contacts owned by one Customer. */
function customerContactRecordPrefix(customerId: string): string {
  return `${CONTACT_RECORD_PREFIX}${customerId}#`
}

/** Builds the prefix for all Requests owned by one Customer. */
function customerRequestRecordPrefix(customerId: string): string {
  return `${REQUEST_RECORD_PREFIX}${customerId}#`
}

/** Encodes a DynamoDB directory continuation key with its query fences. */
function encodeCustomerDirectoryCursor(
  workspaceId: string,
  queryFingerprint: string,
  revision: number,
  directoryIndex: CustomerDirectoryIndex,
  retentionCutoff: string,
  exclusiveStartKey: Record<string, unknown>,
): string {
  return Buffer.from(JSON.stringify({
    version: CUSTOMER_DIRECTORY_CURSOR_VERSION,
    workspaceId,
    queryFingerprint,
    revision,
    indexName: directoryIndex.indexName,
    retentionCutoff,
    exclusiveStartKey,
  }), 'utf8').toString('base64url')
}

/** Decoded continuation state for one Customer directory page. */
type CustomerDirectoryCursor = {
  /** Retention cutoff frozen for the complete cursor chain. */
  retentionCutoff: string
  /** DynamoDB index key from which the next page starts. */
  exclusiveStartKey: Record<string, unknown>
}

/** Decodes and validates a DynamoDB directory continuation key. */
function decodeCustomerDirectoryCursor(
  value: string | undefined,
  workspaceId: string,
  queryFingerprint: string,
  revision: number,
  directoryIndex: CustomerDirectoryIndex,
): CustomerDirectoryCursor | undefined {
  if (value === undefined) return undefined
  try {
    if (value.length > 8_192) throw new Error('cursor-too-long')
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!isRecord(parsed) ||
      parsed.version !== CUSTOMER_DIRECTORY_CURSOR_VERSION ||
      parsed.workspaceId !== workspaceId ||
      parsed.queryFingerprint !== queryFingerprint ||
      parsed.revision !== revision ||
      parsed.indexName !== directoryIndex.indexName ||
      typeof parsed.retentionCutoff !== 'string' ||
      !isIsoInstant(parsed.retentionCutoff) ||
      !isRecord(parsed.exclusiveStartKey)) {
      throw new Error('cursor-fence-mismatch')
    }
    const recordKey = parsed.exclusiveStartKey.recordKey
    const sortValue = parsed.exclusiveStartKey[directoryIndex.sortAttribute]
    if (parsed.exclusiveStartKey.workspaceId !== workspaceId ||
      typeof recordKey !== 'string' || !recordKey.startsWith(CUSTOMER_RECORD_PREFIX) ||
      typeof sortValue !== 'string') {
      throw new Error('cursor-key-invalid')
    }
    return {
      retentionCutoff: parsed.retentionCutoff,
      exclusiveStartKey: {
        workspaceId,
        recordKey,
        [directoryIndex.sortAttribute]: sortValue,
      },
    }
  } catch (error) {
    throw new CustomerError(400, 'InvalidCustomerCursor', 'The customer cursor is invalid.', { cause: error })
  }
}

/** Strictly decodes one untrusted DynamoDB row. */
function decodeStoredRow(value: unknown, workspaceId: string): DecodedCustomerRow | undefined {
  if (!isRecord(value) || value.workspaceId !== workspaceId || typeof value.recordKey !== 'string') return undefined
  if (
    value.entityType === 'meta' &&
    value.recordKey === 'META' &&
    isSafeRevision(value.revision) &&
    (value.deletion === undefined || isCustomerDeletionOperation(value.deletion)) &&
    (value.retention === undefined || isCustomerRetentionOperation(value.retention)) &&
    (value.merge === undefined || isCustomerMergeOperation(value.merge)) &&
    (value.contactOperation === undefined || isCustomerContactOperation(value.contactOperation)) &&
    (value.requestOperation === undefined || isCustomerRequestOperation(value.requestOperation))
  ) {
    const deletion = value.deletion === undefined
      ? undefined
      : {
          ...value.deletion,
          phase: value.deletion.phase ?? 'customer',
        }
    return {
      kind: 'meta',
      revision: value.revision,
      ...(deletion === undefined ? {} : { deletion }),
      ...(value.retention === undefined ? {} : { retention: value.retention }),
      ...(value.merge === undefined ? {} : { merge: value.merge }),
      ...(value.contactOperation === undefined ? {} : { contactOperation: value.contactOperation }),
      ...(value.requestOperation === undefined ? {} : { requestOperation: value.requestOperation }),
    }
  }
  if (value.entityType === 'customer' && isCustomer(value.customer) && value.customer.workspaceId === workspaceId && value.recordKey === `CUSTOMER#${value.customer.id}`) return { kind: 'customer', value: value.customer }
  if (value.entityType === 'customer-idempotency-receipt' && isCustomerIdempotencyReceipt(value.receipt) && value.recordKey === `${CUSTOMER_IDEMPOTENCY_RECEIPT_RECORD_PREFIX}${value.receipt.customerId}`) return { kind: 'customer-receipt', value: value.receipt }
  if (value.entityType === 'contact' && isContact(value.contact) && value.contact.workspaceId === workspaceId && value.recordKey === customerContactRecordKey(value.contact.customerId, value.contact.id)) return { kind: 'contact', value: value.contact }
  if (value.entityType === 'request' && isRequest(value.request) && value.request.workspaceId === workspaceId && value.recordKey === customerRequestRecordKey(value.request.customerId, value.request.id)) return { kind: 'request', value: value.request }
  if (value.entityType === 'request-idempotency-receipt' && isRequestIdempotencyReceipt(value.receipt) && value.recordKey === `${REQUEST_IDEMPOTENCY_RECEIPT_RECORD_PREFIX}${value.receipt.requestId}`) return { kind: 'request-receipt', value: value.receipt }
  if (value.entityType === 'contact-idempotency-receipt' && isContactIdempotencyReceipt(value.receipt) && value.recordKey === `${CONTACT_IDEMPOTENCY_RECEIPT_RECORD_PREFIX}${value.receipt.contactId}`) return { kind: 'contact-receipt', value: value.receipt }
  if (value.entityType === 'view' && isSavedView(value.view) && value.view.workspaceId === workspaceId && value.recordKey === `VIEW#${value.view.id}`) return { kind: 'view', value: value.view }
  if (value.entityType === 'completion-notification' && isNotification(value.notification) && value.notification.workspaceId === workspaceId && value.recordKey === `NOTIFICATION#${value.notification.id}`) return { kind: 'notification', value: value.notification }
  return undefined
}

/** Performs a small structural Customer validation at the persistence boundary. */
function isCustomer(value: unknown): value is Customer {
  return isRecord(value) && value.schemaVersion === 1 && isString(value.id) && isString(value.workspaceId) && isString(value.name) &&
    isOneOf(value.tier, ['strategic', 'enterprise', 'growth', 'standard', 'trial']) &&
    isOneOf(value.size, ['startup', 'small', 'mid-market', 'enterprise']) &&
    isOneOf(value.status, ['prospect', 'active', 'inactive', 'churned']) &&
    isOneOf(value.health, ['healthy', 'watch', 'at-risk', 'critical', 'unknown']) &&
    isOptionalString(value.domain) && isOptionalString(value.ownerUserId) &&
    (value.businessValue === undefined || isNonnegativeNumber(value.businessValue) && value.businessValue <= 100) &&
    isOptionalString(value.notes) && isOptionalRetention(value.retention) &&
    isSafeNonnegativeInteger(value.contactCount) && isSafeNonnegativeInteger(value.requestCount) &&
    isSafeNonnegativeInteger(value.openRequestCount) && isSafeRevision(value.revision) &&
    isIsoInstant(value.createdAt) && isIsoInstant(value.updatedAt)
}

/** Performs a small structural Customer creation receipt validation. */
function isCustomerIdempotencyReceipt(value: unknown): value is CustomerIdempotencyReceipt {
  return isRecord(value) && isString(value.customerId) &&
    isString(value.fingerprint) && /^[a-f0-9]{64}$/.test(value.fingerprint)
}

/** Performs a small structural Contact validation at the persistence boundary. */
function isContact(value: unknown): value is CustomerContact {
  return isRecord(value) && isString(value.id) && isString(value.workspaceId) && isString(value.customerId) && isString(value.name) &&
    isOptionalString(value.email) && isOptionalString(value.role) && isOptionalString(value.phone) &&
    typeof value.primary === 'boolean' && (value.status === 'active' || value.status === 'inactive') &&
    isOptionalRetention(value.retention) && isSafeRevision(value.revision) &&
    isIsoInstant(value.createdAt) && isIsoInstant(value.updatedAt)
}

/** Performs a small structural Customer Request validation at the persistence boundary. */
function isRequest(value: unknown): value is CustomerRequest {
  return isRecord(value) && value.schemaVersion === 1 && isString(value.id) && isString(value.workspaceId) && isString(value.customerId) &&
    isOptionalString(value.contactId) && isOptionalString(value.triageEntryId) && isRequestSource(value.source) &&
    isString(value.originalMessage) && isIsoInstant(value.receivedAt) &&
    isOneOf(value.importance, ['low', 'normal', 'high', 'urgent']) &&
    isOneOf(value.status, ['requested', 'in-progress', 'completed', 'closed', 'merged']) &&
    isOptionalString(value.mergedIntoRequestId) &&
    (value.mergedAt === undefined || isIsoInstant(value.mergedAt)) && isOptionalString(value.mergedBy) &&
    isOptionalExternalReference(value.externalReference) &&
    Array.isArray(value.workItemLinks) && value.workItemLinks.every(isWorkItemLink) &&
    Array.isArray(value.projectLinks) && value.projectLinks.every(isProjectLink) &&
    isOptionalRetention(value.retention) && isSafeRevision(value.revision) &&
    isIsoInstant(value.createdAt) && isIsoInstant(value.updatedAt)
}

/** Performs a small structural receipt validation at the persistence boundary. */
function isRequestIdempotencyReceipt(value: unknown): value is CustomerRequestIdempotencyReceipt {
  return isRecord(value) && isString(value.requestId) && isString(value.customerId) &&
    isString(value.fingerprint) && /^[a-f0-9]{64}$/.test(value.fingerprint)
}

/** Performs a small structural Contact receipt validation at the persistence boundary. */
function isContactIdempotencyReceipt(value: unknown): value is CustomerContactIdempotencyReceipt {
  return isRecord(value) && isString(value.contactId) && isString(value.customerId) &&
    isString(value.fingerprint) && /^[a-f0-9]{64}$/.test(value.fingerprint)
}

/** Performs a small structural saved-view validation at the persistence boundary. */
function isSavedView(value: unknown): value is CustomerSavedView {
  return isRecord(value) && isString(value.id) && isString(value.workspaceId) && isString(value.name) &&
    isCustomerListInput(value.filters) && isOptionalOneOf(value.groupBy, ['tier', 'size', 'status', 'health', 'owner']) &&
    isSafeRevision(value.revision) && isIsoInstant(value.createdAt) && isIsoInstant(value.updatedAt)
}

/** Performs a small structural notification validation at the persistence boundary. */
function isNotification(value: unknown): value is CustomerCompletionNotification {
  return isRecord(value) && isString(value.id) && isString(value.workspaceId) && isString(value.requestId) &&
    isString(value.customerId) && isString(value.teamId) && isString(value.workItemId) &&
    typeof value.canNotify === 'boolean' && isOptionalOneOf(value.skipReason, ['source-not-capable', 'permission-restricted', 'retention-redacted']) &&
    isIsoInstant(value.preparedAt)
}

/** Validates the provider-neutral source metadata on a Customer Request. */
function isRequestSource(value: unknown): boolean {
  return isRecord(value) && isOneOf(value.kind, [
    'form',
    'chat',
    'email',
    'webhook',
    'manual-handoff',
    'agent-run',
    'portal',
    'phone',
    'manual',
  ]) && isOptionalString(value.provider) && isOptionalString(value.referenceId) &&
    isOptionalString(value.permalink) && typeof value.canNotify === 'boolean'
}

/** Validates an optional Customer Request external reference. */
function isOptionalExternalReference(value: unknown): boolean {
  return value === undefined || isRecord(value) && isString(value.provider) && isString(value.id) && isOptionalString(value.permalink)
}

/** Validates a Work Item link retained on a Customer Request. */
function isWorkItemLink(value: unknown): boolean {
  return isRecord(value) && isString(value.teamId) && isString(value.workItemId) &&
    isOptionalString(value.projectId) && isIsoInstant(value.linkedAt) && isString(value.linkedBy)
}

/** Validates a Project link retained on a Customer Request. */
function isProjectLink(value: unknown): boolean {
  return isRecord(value) && isString(value.projectId) && isIsoInstant(value.linkedAt) && isString(value.linkedBy)
}

/** Validates the filter fields persisted in a saved Customer directory view. */
function isCustomerListInput(value: unknown): boolean {
  return isRecord(value) && isOptionalString(value.search) &&
    isOptionalOneOf(value.tier, ['strategic', 'enterprise', 'growth', 'standard', 'trial']) &&
    isOptionalOneOf(value.size, ['startup', 'small', 'mid-market', 'enterprise']) &&
    isOptionalOneOf(value.status, ['prospect', 'active', 'inactive', 'churned']) &&
    isOptionalOneOf(value.health, ['healthy', 'watch', 'at-risk', 'critical', 'unknown']) &&
    (value.minBusinessValue === undefined || isNonnegativeNumber(value.minBusinessValue) && value.minBusinessValue <= 100) &&
    (value.minRequestCount === undefined || isSafeNonnegativeInteger(value.minRequestCount)) &&
    isOptionalOneOf(value.sortBy, ['name', 'tier', 'size', 'status', 'health', 'businessValue', 'requestCount', 'openRequestCount', 'updatedAt']) &&
    isOptionalOneOf(value.sortDirection, ['ascending', 'descending']) && isOptionalString(value.cursor)
}

/** Validates optional retention metadata. */
function isOptionalRetention(value: unknown): boolean {
  return value === undefined || isRecord(value) &&
    (value.expiresAt === undefined || isIsoInstant(value.expiresAt)) &&
    (value.redactedAt === undefined || isIsoInstant(value.redactedAt))
}

/** Validates an optional member of a finite string union. */
function isOptionalOneOf<const Expected extends string>(value: unknown, values: readonly Expected[]): boolean {
  return value === undefined || isOneOf(value, values)
}

/** Validates a nonnegative safe integer. */
function isSafeNonnegativeInteger(value: unknown): value is number {
  return isSafeRevision(value)
}

/** Validates an ISO instant stored at a persistence boundary. */
function isIsoInstant(value: unknown): value is string {
  return isString(value) && Number.isFinite(Date.parse(value))
}

/** Normalizes one schedule timestamp to the canonical ISO representation.
 *
 * @param value Timestamp supplied by the schedule event.
 * @param label Human-readable field name used in validation errors.
 * @returns The normalized ISO instant.
 */
function normalizeTimestamp(value: string, label: string): string {
  if (!isIsoInstant(value)) {
    throw new CustomerError(400, 'InvalidCustomerInput', `${label} is invalid.`)
  }
  return new Date(value).toISOString()
}

/** Validates one bounded positive integer used by scheduled processing.
 *
 * @param value Integer to validate.
 * @param label Human-readable field name used in validation errors.
 * @param minimum Inclusive lower bound.
 * @param maximum Inclusive upper bound.
 * @returns The validated integer.
 */
function normalizeBoundedInteger(
  value: number,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new CustomerError(500, 'InvalidCustomerConfiguration', `${label} is invalid.`)
  }
  return value
}

/** Checks whether a stored revision is safe. */
function isSafeRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Checks whether a value is a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Checks whether an untrusted value is a string. */
function isString(value: unknown): value is string {
  return typeof value === 'string'
}

/** Checks whether an untrusted optional value is a string. */
function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || isString(value)
}

/** Validates a persisted deletion operation marker. */
function isCustomerDeletionOperation(value: unknown): value is CustomerDeletionOperation {
  return isRecord(value) &&
    isString(value.customerId) &&
    (value.phase === undefined || isOneOf(value.phase, ['triage', 'customer'])) &&
    (value.cursor === undefined || isString(value.cursor))
}

/** Validates a persisted cross-store Customer merge marker. */
function isCustomerMergeOperation(value: unknown): value is CustomerMergeOperation {
  return isRecord(value) &&
    isString(value.sourceCustomerId) &&
    isString(value.targetCustomerId) &&
    isSafeRevision(value.sourceExpectedRevision) &&
    isSafeRevision(value.targetExpectedRevision) &&
    (value.cursor === undefined || isString(value.cursor))
}

/** Validates a persisted retention operation marker. */
function isCustomerRetentionOperation(value: unknown): value is CustomerRetentionOperation {
  return isRecord(value) &&
    isIsoInstant(value.evaluatedAt) &&
    (value.cursor === undefined || isString(value.cursor))
}

/** Validates a persisted Contact operation marker. */
function isCustomerContactOperation(value: unknown): value is CustomerContactOperation {
  if (!isRecord(value)) return false
  if (value.kind === 'deletion') {
    return isString(value.customerId) && isString(value.contactId) && isSafeRevision(value.expectedRevision)
  }
  if (value.kind === 'merge') {
    return isString(value.customerId) && isString(value.sourceContactId) && isString(value.targetContactId) &&
      isSafeRevision(value.sourceExpectedRevision) && isSafeRevision(value.targetExpectedRevision)
  }
  return false
}

/** Validates a persisted Customer Request operation marker. */
function isCustomerRequestOperation(value: unknown): value is CustomerRequestDeletionOperation {
  return isRecord(value) && value.kind === 'deletion' &&
    isString(value.customerId) && isString(value.requestId) && isSafeRevision(value.expectedRevision)
}

/** Compares the control metadata captured before and after one multi-query read.
 *
 * @param left Metadata captured before the record queries.
 * @param right Metadata captured after the record queries.
 * @returns Whether both reads observed the same operation fence.
 */
function sameCustomerMetadata(left: LoadedCustomerMetadata, right: LoadedCustomerMetadata): boolean {
  return left.revision === right.revision &&
    JSON.stringify(left.pendingDeletion) === JSON.stringify(right.pendingDeletion) &&
    JSON.stringify(left.pendingRetention) === JSON.stringify(right.pendingRetention) &&
    JSON.stringify(left.pendingMerge) === JSON.stringify(right.pendingMerge) &&
    JSON.stringify(left.pendingContactOperation) === JSON.stringify(right.pendingContactOperation) &&
    JSON.stringify(left.pendingRequestOperation) === JSON.stringify(right.pendingRequestOperation)
}

/** Checks whether a Customer Request deletion marker matches a retry request.
 *
 * @param operation Existing Customer Request operation marker.
 * @param requestId Requested Request identifier.
 * @param expectedRevision Requested Request revision fence.
 * @returns Whether the marker describes the requested deletion.
 */
function sameCustomerRequestOperation(
  operation: CustomerRequestDeletionOperation,
  requestId: string,
  expectedRevision: number,
): boolean {
  return operation.kind === 'deletion' && operation.requestId === requestId && operation.expectedRevision === expectedRevision
}

/** Compares two Contact operation markers for idempotent retries.
 *
 * @param left Existing Contact operation marker.
 * @param right Requested Contact operation marker.
 * @returns Whether both markers describe the same operation.
 */
function sameCustomerContactOperation(
  left: CustomerContactOperation,
  right: CustomerContactOperation,
): boolean {
  if (left.kind !== right.kind || left.customerId !== right.customerId) return false
  if (left.kind === 'deletion' && right.kind === 'deletion') {
    return left.contactId === right.contactId && left.expectedRevision === right.expectedRevision
  }
  if (left.kind === 'merge' && right.kind === 'merge') {
    return left.sourceContactId === right.sourceContactId &&
      left.targetContactId === right.targetContactId &&
      left.sourceExpectedRevision === right.sourceExpectedRevision &&
      left.targetExpectedRevision === right.targetExpectedRevision
  }
  return false
}

/** Checks whether a Contact merge marker matches a retry request.
 *
 * @param operation Existing Contact operation marker.
 * @param sourceContactId Requested source Contact.
 * @param input Requested target and revision fences.
 * @returns Whether the marker describes the requested merge.
 */
function sameCustomerContactMergeRequest(
  operation: CustomerContactOperation,
  sourceContactId: string,
  input: MergeCustomerContactInput,
): boolean {
  return operation.kind === 'merge' &&
    operation.sourceContactId === sourceContactId &&
    operation.targetContactId === input.targetContactId &&
    operation.sourceExpectedRevision === input.sourceExpectedRevision &&
    operation.targetExpectedRevision === input.targetExpectedRevision
}

/** Checks whether a Customer merge marker matches a retry request.
 *
 * @param operation Durable merge marker.
 * @param sourceCustomerId Requested source Customer.
 * @param input Requested target and revision fences.
 * @returns Whether the retry describes the same merge.
 */
function sameCustomerMergeOperation(
  operation: CustomerMergeOperation,
  sourceCustomerId: string,
  input: MergeCustomerInput,
): boolean {
  return operation.sourceCustomerId === sourceCustomerId &&
    operation.targetCustomerId === input.targetCustomerId &&
    operation.sourceExpectedRevision === input.sourceExpectedRevision &&
    operation.targetExpectedRevision === input.targetExpectedRevision
}

/** Checks whether a loaded Workspace is blocked by a cross-store operation.
 *
 * @param loaded Loaded Customer graph and operation markers.
 * @returns Whether ordinary Customer mutations must wait for external cleanup.
 */
function hasExternalCustomerOperation(loaded: LoadedCustomerWorkspace): boolean {
  return loaded.pendingMerge !== undefined ||
    loaded.pendingContactOperation !== undefined ||
    loaded.pendingRequestOperation !== undefined ||
    loaded.pendingDeletion?.phase === 'triage'
}

/** Checks whether an untrusted value is a finite nonnegative number. */
function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Checks whether an untrusted value belongs to a finite string union. */
function isOneOf<const Expected extends string>(value: unknown, values: readonly Expected[]): value is Expected {
  return isString(value) && values.some((candidate) => candidate === value)
}

/** Orders physical Customer keys with the Customer root removed last. */
function compareCustomerDeletionRecordKeys(left: string, right: string): number {
  const leftIsCustomer = left.startsWith(CUSTOMER_RECORD_PREFIX)
  const rightIsCustomer = right.startsWith(CUSTOMER_RECORD_PREFIX)
  if (leftIsCustomer !== rightIsCustomer) return leftIsCustomer ? 1 : -1
  return comparePhysicalRecordKeys(left, right)
}

/** Orders physical Customer keys for a resumable retention operation. */
function compareCustomerRecordKeys(left: string, right: string): number {
  return comparePhysicalRecordKeys(left, right)
}

/** Groups source deletes and target puts by logical child during a Customer merge. */
function customerMergeLogicalChildKey(
  recordKey: string,
  sourceCustomerId: string,
  targetCustomerId: string,
): string {
  for (const prefix of [CONTACT_RECORD_PREFIX, REQUEST_RECORD_PREFIX]) {
    const sourcePrefix = `${prefix}${sourceCustomerId}#`
    const targetPrefix = `${prefix}${targetCustomerId}#`
    if (recordKey.startsWith(sourcePrefix)) return `${prefix}${recordKey.slice(sourcePrefix.length)}`
    if (recordKey.startsWith(targetPrefix)) return `${prefix}${recordKey.slice(targetPrefix.length)}`
  }
  return recordKey
}

/** Compares ASCII physical keys by code unit, matching DynamoDB string ordering. */
function comparePhysicalRecordKeys(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** Reads the sort key from a generated Customer put transaction item. */
function readRecordKey(
  item: NonNullable<TransactWriteCommandInput['TransactItems']>[number] | undefined,
): string {
  const putRecordKey = item?.Put?.Item?.recordKey
  const deleteRecordKey = item?.Delete?.Key?.recordKey
  const recordKey = typeof putRecordKey === 'string' ? putRecordKey : deleteRecordKey
  if (typeof recordKey !== 'string') {
    throw new CustomerError(500, 'CustomerPersistenceCorrupt', 'A generated Customer mutation row is malformed.')
  }
  return recordKey
}

/** Checks whether one serialized row belongs to the Customer being deleted. */
function isOwnedByCustomer(row: StoredCustomerRow, customerId: string): boolean {
  if (row.entityType === 'customer') return row.customer.id === customerId
  if (row.entityType === 'contact') return row.contact.customerId === customerId
  if (row.entityType === 'request') return row.request.customerId === customerId
  if (row.entityType === 'request-idempotency-receipt') return row.receipt.customerId === customerId
  if (row.entityType === 'contact-idempotency-receipt') return row.receipt.customerId === customerId
  if (row.entityType === 'completion-notification') return row.notification.customerId === customerId
  return false
}

/** Reads a bounded non-empty string. */
function requireText(value: string, label: string): string {
  const normalized = value.trim()
  if (!normalized || normalized.length > 1_000) throw new CustomerError(500, 'InvalidCustomerConfiguration', `${label} is invalid.`)
  return normalized
}

/** Returns whether a configured endpoint is an explicitly local origin. */
function isLocalEndpoint(endpoint: string | undefined): boolean {
  if (!endpoint) return false
  try {
    const url = new URL(endpoint)
    return url.protocol === 'http:' && !url.username && !url.password && url.pathname === '/' &&
      !url.search && !url.hash &&
      ['localhost', '127.0.0.1', '[::1]', '0.0.0.0', 'floci', 'localstack'].includes(url.hostname)
  } catch {
    return false
  }
}

/** Reads conditional-failure positions from a transaction cancellation.
 *
 * @param error Untrusted DynamoDB transaction failure.
 * @returns Conditional-failure item indexes, or undefined when the failure is not safely classifiable.
 */
function readConditionalFailureIndexes(error: unknown): number[] | undefined {
  if (!isAwsNamedError(error, 'TransactionCanceledException') ||
    !isRecord(error) || !Array.isArray(error.CancellationReasons) ||
    error.CancellationReasons.length === 0) {
    return undefined
  }
  const indexes: number[] = []
  for (const [index, reason] of error.CancellationReasons.entries()) {
    if (!isRecord(reason) || typeof reason.Code !== 'string') return undefined
    if (reason.Code === 'ConditionalCheckFailed') {
      indexes.push(index)
    } else if (reason.Code !== 'None') {
      return undefined
    }
  }
  return indexes
}

/** Checks whether exactly one transaction condition failed at a known item position.
 *
 * @param error Untrusted DynamoDB transaction failure.
 * @param itemIndex Expected failing item position.
 * @returns Whether only the expected condition failed.
 */
function isConditionalFailureAtOnly(error: unknown, itemIndex: number): boolean {
  const indexes = readConditionalFailureIndexes(error)
  return indexes?.length === 1 && indexes[0] === itemIndex
}

/** Checks whether all transaction conditional failures belong to caller authorization guards.
 *
 * @param error Untrusted DynamoDB transaction failure.
 * @param authorizationCount Number of authorization items at the transaction start.
 * @returns Whether one or more authorization conditions failed and no other item did.
 */
function isOnlyConditionalFailureBefore(error: unknown, authorizationCount: number): boolean {
  if (!Number.isSafeInteger(authorizationCount) || authorizationCount < 1) return false
  const indexes = readConditionalFailureIndexes(error)
  return indexes !== undefined && indexes.length > 0 && indexes.every((index) => index < authorizationCount)
}

/** Checks an AWS error name without trusting an unknown value. */
function isAwsNamedError(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name
}

/** Splits a Customer mutation into DynamoDB-sized, revision-fenced batches.
 *
 * @param values Transaction items to split.
 * @param size Maximum number of record items per batch.
 * @returns Ordered batches that preserve the input order.
 */
function chunk<T>(values: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size))
  }
  return chunks
}

/**
 * Derives the audit event sequence of one Customer change from what it records.
 *
 * A request can make several Customer writes, and a retry with the same idempotency key can
 * repeat only some of them, so a counter would give a retried write the ID of another write's
 * event. Deriving the slot from the event type and record keeps each logical event on one ID.
 *
 * @param eventType - Audit event type.
 * @param entityId - Changed record ID.
 * @returns A non-negative safe integer.
 */
function customerAuditEventSequence(eventType: string, entityId: string): number {
  return Number.parseInt(createHash('sha256').update(`${eventType}\0${entityId}`).digest('hex').slice(0, 12), 16)
}
