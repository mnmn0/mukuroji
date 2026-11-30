import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from 'node:crypto'
import {
  AdminUserGlobalSignOutCommand,
  type CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider'
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import {
  DeleteSecretCommand,
  ListSecretsCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager'
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import type { TenantOperation } from '@mukuroji/contracts'
import {
  createTenantDeletedMemberAlias,
  createTenantOperationEvidenceDigest,
  createTenantOperationEvidenceRecordKey,
  TENANT_EXPORT_SNAPSHOT_RUN_ID_PATTERN,
  validateTenantPseudonymKey,
  type TenantOperationExecutionCursor,
  type TenantOperationExecutionJob,
  type TenantOperationResourceOwner,
  type TenantOperationResourceOwnerKind,
  type TenantOperationResourceOwnerResult,
} from '../../application/tenant-operation-resource-owner'
import { TenantAdministrationError } from '../../domain/tenant-administration'
import { createAuditExportWorkspacePrefix, toAuditEventView } from '../../../audit'

const RESOURCE_PAGE_SIZE = 20

/** Rows a verification scan evaluates per job when the tenant is located by a filter. */
const VERIFICATION_SCAN_PAGE_SIZE = 1_000

/** Rows an export or deletion scan of a table shared by every Workspace evaluates per job. */
const SHARED_TABLE_SCAN_PAGE_SIZE = 1_000

/** Most delete requests DynamoDB accepts in one batch. */
const DELETE_BATCH_SIZE = 25
const IDENTITY_PAGE_SIZE = 10
const TENANT_CLOSURE_QUIESCENCE_SECONDS = 16 * 60
/**
 * Quiescence of a deployment with the agent analytics store (ADR 0118). Firehose normally delivers
 * within 27.5 minutes (a 900-second buffer, up to 1.5 times later, and 300 seconds of dynamic
 * partitioning retries), but a Direct PUT stream retries a failed S3 delivery for up to 24 hours
 * and then drops the data. A sender that was running when the closure was requested can still hand
 * Firehose records for up to 15 minutes (the scheduled jobs' Lambda timeout; the API stops after
 * 20 seconds), so the last record lands or is dropped within 24 hours 42.5 minutes. Waiting 25 hours
 * keeps an object of the closed Workspace from appearing after the deletion and its verification.
 */
const AGENT_ANALYTICS_CLOSURE_QUIESCENCE_SECONDS = 25 * 60 * 60

/**
 * Seconds from the last deletion of a Workspace's analytics objects to the query-result boundary
 * (ADR 0118): longer than the 30-minute Athena DML query timeout, so a query that read the
 * Workspace's rows has written its result before the boundary, and any later result is unrelated.
 */
const AGENT_ANALYTICS_QUERY_RESULT_SETTLE_SECONDS = 35 * 60

/** Prefix of the tenant administration row that holds a closure's query-result boundary. */
const QUERY_RESULT_BOUNDARY_RECORD_PREFIX = 'CLOSURE_QUERY_RESULT_BOUNDARY#'

const TENANT_CURSOR_IV_BYTES = 12
const TENANT_CURSOR_AUTH_TAG_BYTES = 16

/** Environment-backed AWS resource names used by lifecycle resource owners. */
export type TenantOperationResourceOwnerConfig = {
  /** Tenant lifecycle state and evidence table. */
  tenantAdministrationTableName: string
  /** Dedicated private bucket containing export artifacts. */
  tenantExportBucketName: string
  /** Versioned tenant file bucket. */
  fileBucketName: string
  /** Versioned bucket containing transient Work Item import sources. */
  workItemImportBucketName: string
  /** Bucket containing asynchronous audit export jobs and NDJSON parts. */
  auditExportBucketName: string
  /** Agent telemetry analytics bucket (ADR 0118), when the deployment has it. */
  agentAnalyticsBucketName?: string
  /** Cognito user pool whose tenant sessions are revoked. */
  cognitoUserPoolId: string
  /** Canonical Work Item table. */
  workItemsTableName: string
  /** Work Item event table. */
  workItemEventsTableName: string
  /** Work Item configuration table. */
  workItemConfigurationTableName: string
  /** Automation table. */
  automationTableName: string
  /** Root Secrets Manager prefix for outbound Automation webhook credentials. */
  automationWebhookSecretPrefix: string
  /** Root Secrets Manager prefix for inbound Automation webhook credentials. */
  automationInboundWebhookSecretPrefix: string
  /** Planning table. */
  planningTableName: string
  /** Capacity-planning availability and assignment table. */
  capacityPlanningTableName: string
  /** Developer-platform table containing tenant credentials and state. */
  developerPlatformTableName: string
  /** Analytics table. */
  analyticsTableName: string
  /** Public request-intake table. */
  requestIntakeTableName: string
  /** Workspace-scoped Customer and Customer Request table. */
  customersTableName: string
  /** Workspace directory table. */
  projectDirectoryTableName: string
  /** Immutable audit event table retained after closure. */
  auditEventsTableName: string
  /** Workspace access table retained until final administrator verification. */
  workspaceAccessTableName: string
  /** Enterprise Identity table containing tenant credentials and state. */
  enterpriseIdentityTableName: string
  /** Collaborative Documents table. */
  documentsTableName: string
  /** Work Item collaboration table. */
  collaborationTableName: string
  /** Workspace search table. */
  workspaceSearchTableName: string
  /** Notification table. */
  notificationsTableName: string
  /** Focus queue state table. */
  focusTableName: string
  /** Web Push subscriptions and endpoint owners. */
  pushSubscriptionsTableName: string
  /** Agent Run table with run, claim, and Team Agent settings rows. */
  agentRunsTableName: string
  /** Realtime session table. */
  realtimeSessionsTableName: string
  /** File proofing metadata table. */
  fileProofingTableName: string
}

/** AWS clients and immutable capability identity used by one resource owner. */
export type TenantOperationAwsResourceOwnerInput = {
  /** Capability-isolated owner implementation to expose. */
  owner: TenantOperationResourceOwnerKind
  /** Shared DynamoDB DocumentClient. */
  documentClient: DynamoDBDocumentClient
  /** S3 client scoped by the Lambda role. */
  s3Client: S3Client
  /** Cognito client scoped by the Lambda role. */
  cognitoClient: CognitoIdentityProviderClient
  /** Secrets Manager client scoped by the Lambda role. */
  secretsManagerClient: SecretsManagerClient
  /** Exact resource names injected by CDK. */
  config: TenantOperationResourceOwnerConfig
  /** Stable HMAC key used for closure pseudonyms and encrypted queue cursors. */
  pseudonymKey: string
  /** Testable clock used only in immutable evidence metadata. */
  clock?: () => Date
}

/** One exact or delimiter-safe tenant locator used by a table target. */
type TenantSelector = {
  /** DynamoDB attribute path containing the tenant locator. */
  readonly path: readonly string[]
  /** Comparison applied by the generated query or filter expression. */
  readonly mode: 'equals' | 'prefix'
  /** Builds the canonical tenant locator for one Workspace. */
  readonly value: (workspaceId: string) => string
}

/** One DynamoDB table and its complete tenant-isolation key contract. */
type TenantDynamoTarget = {
  /** Stable resource identifier used in artifacts and evidence. */
  readonly id: string
  /** Deployed DynamoDB table name. */
  readonly tableName: string
  /** Physical partition-key attribute. */
  readonly partitionKey: string
  /** Optional physical sort-key attribute. */
  readonly sortKey?: string
  /** All supported tenant locators for rows in the table. */
  readonly selectors: readonly TenantSelector[]
  /**
   * Attribute that must still hold the Workspace ID when a row is deleted. Set for tables whose
   * keys are global, where another Workspace can take a row over after it was scanned, and for
   * key prefixes that can overlap another Workspace ID. Filtered scans also require it.
   */
  readonly ownerAttribute?: string
  /**
   * Rows a filtered scan evaluates per export or deletion job. Set for shared tables where the
   * tenant is a small fraction of the rows, so a job does not stop after a handful of unrelated rows.
   */
  readonly scanPageSize?: number
}

/** Opaque DynamoDB pagination state carried between queue jobs. */
type DynamoCursor = {
  /** Cursor discriminator. */
  readonly kind: 'dynamo'
  /** Last evaluated physical DynamoDB key. */
  readonly key: Record<string, unknown>
}

/** Opaque current-object pagination state carried between queue jobs. */
type ObjectCursor = {
  /** Cursor discriminator. */
  readonly kind: 'objects'
  /** S3 continuation token for the next object page. */
  readonly continuationToken?: string
}

/** Opaque versioned-object pagination state carried between queue jobs. */
type VersionCursor = {
  /** Cursor discriminator. */
  readonly kind: 'versions'
  /** S3 key marker for the next version page. */
  readonly keyMarker?: string
  /** S3 version marker paired with the key marker. */
  readonly versionIdMarker?: string
}

/** Opaque Secrets Manager pagination state carried between queue jobs. */
type SecretsCursor = {
  /** Cursor discriminator. */
  readonly kind: 'secrets'
  /** Provider continuation token for the next secret page. */
  readonly nextToken?: string
}

/** One deterministic tenant-owned Secrets Manager namespace. */
type TenantSecretNamespace = {
  /** Stable resource identifier stored in closure evidence. */
  readonly id: string
  /** Exact hashed Workspace prefix including its trailing delimiter. */
  readonly prefix: string
}

/** One deterministic tenant-owned S3 namespace. */
type TenantFileNamespace = {
  /** Stable resource identifier stored in export and closure evidence. */
  readonly id: string
  /** Exact source bucket containing this namespace. */
  readonly bucketName: string
  /** Exact source-bucket prefix including its trailing delimiter. */
  readonly prefix: string
  /** Relative directory used when copying current objects into an export. */
  readonly exportDirectory: string
  /**
   * Selects which objects an export copies, by key relative to the prefix. Omitted means every
   * object. Closure deletion and verification always cover the whole namespace.
   */
  readonly exportsObject?: (relativeKey: string) => boolean
  /**
   * When true, an export skips the namespace without listing it. Closure deletion and
   * verification still cover it.
   */
  readonly skippedByExport?: true
  /**
   * Role in the closure's query-result boundary (ADR 0118). `queried`: Athena reads these objects,
   * so deleting any moves the boundary later. `results`: Athena writes every query's result here;
   * deletion waits until the boundary, and verification flags only objects older than it.
   */
  readonly queryResultRole?: 'queried' | 'results'
  /**
   * Shared prefix that Firehose writes for every Workspace. Verification flags only objects from
   * before the closure quiescence ended, because the closing Workspace sends nothing after it.
   */
  readonly verifiedAfterQuiescence?: true
}

/** Every resource cursor accepted by a lifecycle resource owner. */
type ResourceCursor = DynamoCursor | ObjectCursor | VersionCursor | SecretsCursor

/** One normalized bounded DynamoDB page. */
type DynamoPage = {
  /** Valid record-shaped items returned by the page. */
  readonly items: Record<string, unknown>[]
  /** Physical continuation key when another page exists. */
  readonly lastEvaluatedKey?: Record<string, unknown>
}

/**
 * Executes bounded tenant export, revocation, anonymization, deletion, and verification pages.
 */
export class AwsTenantOperationResourceOwner implements TenantOperationResourceOwner {
  /** Capability-isolated owner kind. */
  private readonly owner: TenantOperationResourceOwnerKind
  /** DynamoDB client restricted by the owner Lambda role. */
  private readonly documentClient: DynamoDBDocumentClient
  /** S3 client restricted by the owner Lambda role. */
  private readonly s3Client: S3Client
  /** Cognito client restricted by the owner Lambda role. */
  private readonly cognitoClient: CognitoIdentityProviderClient
  /** Secrets Manager client restricted by the owner Lambda role. */
  private readonly secretsManagerClient: SecretsManagerClient
  /** Immutable deployed resource names. */
  private readonly config: TenantOperationResourceOwnerConfig
  /** Evidence timestamp source. */
  private readonly clock: () => Date
  /** Stable HMAC key used for retained identity aliases. */
  private readonly pseudonymKey: string
  /** Domain-separated AES-256 key used for continuation cursor protection. */
  private readonly cursorProtectionKey: Buffer

  /**
   * Creates one capability-isolated AWS resource owner.
   *
   * @param input - Owner identity, AWS clients, resources, and optional clock.
   */
  constructor(input: TenantOperationAwsResourceOwnerInput) {
    this.owner = input.owner
    this.documentClient = input.documentClient
    this.s3Client = input.s3Client
    this.cognitoClient = input.cognitoClient
    this.secretsManagerClient = input.secretsManagerClient
    this.config = input.config
    this.clock = input.clock ?? (() => new Date())
    this.pseudonymKey = validateTenantPseudonymKey(input.pseudonymKey)
    this.cursorProtectionKey = createHmac(
      'sha256',
      Buffer.from(this.pseudonymKey, 'hex'),
    ).update('mukuroji-tenant-operation-cursor-key-v1').digest()
  }

  /**
   * Processes one bounded page for the configured resource owner.
   *
   * @param job - Validated ID-only lifecycle job.
   * @param operation - Current strongly read operation.
   * @returns A continuation, terminal failure, or immutable evidence digest.
   */
  async execute(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<TenantOperationResourceOwnerResult> {
    if (operation.operationId !== job.operationId || operation.workspaceId !== job.workspaceId) {
      throw new TenantAdministrationError(
        503,
        'TenantOperationScopeMismatch',
        'Tenant operation resource-owner scope is inconsistent.',
      )
    }
    if (this.owner === 'export') return await this.executeExport(job, operation)
    if (this.owner === 'access') return await this.executeAccessRevocation(job, operation)
    if (this.owner === 'identity') return await this.executeMemberAnonymization(job, operation)
    if (this.owner === 'data') return await this.executeDataDeletion(job, operation)
    if (this.owner === 'secrets') return await this.executeSecretDeletion(job, operation)
    return await this.executeVerification(job, operation)
  }

  /** Returns every tenant-owned table included in export snapshots. */
  private exportTargets(): TenantDynamoTarget[] {
    return [
      delimitedPrefixTarget(
        'work-items',
        this.config.workItemsTableName,
        'directoryTeamId',
        'issueId',
      ),
      delimitedPrefixTarget(
        'work-item-events',
        this.config.workItemEventsTableName,
        'directoryTeamIssueId',
        'eventId',
      ),
      attributeTarget(
        'work-item-configuration',
        this.config.workItemConfigurationTableName,
        'scopeKey',
        'recordKey',
        [
          encodedWorkspaceSelector('scopeKey', 'equals', '', '#work-item-configuration'),
          encodedWorkspaceSelector('scopeKey', 'prefix', '', '#team#'),
        ],
      ),
      attributeTarget(
        'automation',
        this.config.automationTableName,
        'scopeKey',
        'recordKey',
        [
          workspaceSelector('workspaceId', 'equals'),
          encodedWorkspaceSelector('scopeKey', 'equals', '', '#automation'),
          encodedWorkspaceSelector('scopeKey', 'prefix', '', '#automation#'),
        ],
      ),
      exactTarget('planning', this.config.planningTableName, 'workspaceId', 'recordKey'),
      exactTarget(
        'capacity-planning',
        this.config.capacityPlanningTableName,
        'workspaceId',
        'recordKey',
      ),
      attributeTarget('developer-platform', this.config.developerPlatformTableName, 'workspaceId', 'recordKey', [
        workspaceSelector('workspaceId', 'equals'),
        nestedWorkspaceSelector(['value', 'targetWorkspaceId'], 'equals'),
      ]),
      exactTarget('analytics', this.config.analyticsTableName, 'workspaceId', 'recordKey'),
      exactTarget('customers', this.config.customersTableName, 'workspaceId', 'recordKey'),
      attributeTarget(
        'request-intake',
        this.config.requestIntakeTableName,
        'scopeKey',
        'recordKey',
        [
          workspaceSelector('workspaceId', 'equals'),
          workspaceSelector('scopeKey', 'equals', 'WORKSPACE#'),
        ],
      ),
      exactTarget('project-directory', this.config.projectDirectoryTableName, 'directoryId', 'entryKey'),
      exactTarget(AUDIT_EVENTS_EXPORT_TARGET_ID, this.config.auditEventsTableName, 'directoryId', 'eventId'),
      exactTarget('workspace-access', this.config.workspaceAccessTableName, 'workspaceId', 'recordKey'),
      attributeTarget('enterprise-identity', this.config.enterpriseIdentityTableName, 'scopeKey', 'recordKey', [
        workspaceSelector('workspaceId', 'equals'),
        workspaceSelector('scopeKey', 'equals', 'WORKSPACE#'),
        workspaceSelector('scopeKey', 'prefix', 'WORKSPACE_STATE#', '#'),
      ]),
      attributeTarget(
        'documents',
        this.config.documentsTableName,
        'workspaceId',
        'recordKey',
        [
          workspaceSelector('workspaceId', 'equals'),
          workspaceSelector('targetWorkspaceId', 'equals'),
        ],
      ),
      delimitedPrefixTarget(
        'collaboration',
        this.config.collaborationTableName,
        'entityKey',
        'recordKey',
      ),
      exactTarget('workspace-search', this.config.workspaceSearchTableName, 'workspaceId', 'recordKey'),
      delimitedPrefixTarget(
        'notifications',
        this.config.notificationsTableName,
        'recipientKey',
        'notificationKey',
      ),
      attributeTarget(
        'focus',
        this.config.focusTableName,
        'scopeKey',
        'recordKey',
        [encodedWorkspaceSelector('scopeKey', 'prefix', 'WORKSPACE#', '#')],
      ),
      attributeTarget('realtime', this.config.realtimeSessionsTableName, 'connectionId', undefined, [
        workspaceSelector('workspaceId', 'equals'),
      ]),
      attributeTarget(
        'file-proofing',
        this.config.fileProofingTableName,
        'scopeKey',
        'recordKey',
        [workspaceSelector('scopeKey', 'prefix', 'WORKSPACE#', '#')],
      ),
      exactTarget('tenant-administration', this.config.tenantAdministrationTableName, 'workspaceId', 'recordKey'),
    ]
  }

  /**
   * Returns tenant tables added after durable cursors existed. They run after the file
   * namespaces, so a job queued before they were added keeps its numeric cursor meaning: every
   * earlier table and namespace keeps its index, and the new tables follow the last namespace.
   */
  private trailingTargets(): TenantDynamoTarget[] {
    return [
      // Member subscriptions, endpoint owners, and registration versions all carry the Workspace ID.
      // Endpoint owner rows are keyed by endpoint alone, so deletion is fenced on that ID.
      {
        ...attributeTarget('push-subscriptions', this.config.pushSubscriptionsTableName, 'pk', 'sk', [
          workspaceSelector('workspaceId', 'equals'),
        ]),
        ownerAttribute: 'workspaceId',
        // Every Workspace's devices share this table, so each job evaluates a large window.
        scanPageSize: SHARED_TABLE_SCAN_PAGE_SIZE,
      },
      // Runs, claims, instance revocations, and Agent settings carry the Workspace ID next to the Team partition key.
      {
        ...attributeTarget('agent-runs', this.config.agentRunsTableName, 'directoryTeamId', 'recordKey', [
          workspaceSelector('workspaceId', 'equals'),
        ]),
        ownerAttribute: 'workspaceId',
        scanPageSize: SHARED_TABLE_SCAN_PAGE_SIZE,
      },
      // Project code and Project ID reservations live in one sidecar partition per Workspace.
      exactSidecarTarget(
        'project-code-reservations',
        this.config.projectDirectoryTableName,
        'directoryId',
        'entryKey',
        encodedWorkspaceSelector('directoryId', 'equals', 'PROJECT_CODE#'),
      ),
      exactSidecarTarget(
        'project-id-reservations',
        this.config.projectDirectoryTableName,
        'directoryId',
        'entryKey',
        encodedWorkspaceSelector('directoryId', 'equals', 'PROJECT_ID#'),
      ),
      // Member preferences and Webhook grant projections use one partition per member or Team.
      // The Webhook partitions embed the raw Workspace ID, whose prefix can overlap another
      // Workspace ID containing `#`, so rows are also matched and deleted by their owner.
      {
        ...attributeTarget(
          'project-directory-sidecars',
          this.config.projectDirectoryTableName,
          'directoryId',
          'entryKey',
          [
            encodedWorkspaceSelector('directoryId', 'prefix', 'PROJECT_QUICK_ACCESS#', '#'),
            encodedWorkspaceSelector('directoryId', 'prefix', 'MEMBER_PREFERENCES#', '#'),
            workspaceSelector('directoryId', 'prefix', 'WEBHOOK_TEAM_GRANT#', '#'),
            workspaceSelector('directoryId', 'prefix', 'WEBHOOK_GRANT_CLEANUP#', '#'),
          ],
        ),
        ownerAttribute: 'workspaceId',
        scanPageSize: SHARED_TABLE_SCAN_PAGE_SIZE,
      },
      // Planning keeps its revision fence in an isolated `FENCE#` partition (ADR 0012).
      exactSidecarTarget(
        'planning-revision-fence',
        this.config.planningTableName,
        'workspaceId',
        'recordKey',
        workspaceSelector('workspaceId', 'equals', 'FENCE#'),
      ),
      // Team administration receipts bind idempotency keys in one sidecar partition per Workspace
      // (ADR 0080). New targets go last so queued jobs keep their indexes.
      exactSidecarTarget(
        'team-grant-requests',
        this.config.projectDirectoryTableName,
        'directoryId',
        'entryKey',
        encodedWorkspaceSelector('directoryId', 'equals', 'TEAM_GRANT_REQUEST#'),
      ),
      // The OrgUnit structure is one sidecar row per Workspace (ADR 0097). New targets go last
      // so queued jobs keep their indexes.
      exactSidecarTarget(
        'org-structure',
        this.config.projectDirectoryTableName,
        'directoryId',
        'entryKey',
        encodedWorkspaceSelector('directoryId', 'equals', 'ORG_STRUCTURE#'),
      ),
    ]
  }

  /** Returns tables deleted before tenant secrets and control-plane evidence. */
  private dataDeletionTargets(): TenantDynamoTarget[] {
    const excluded = new Set([
      'audit-events',
      'developer-platform',
      'enterprise-identity',
      'tenant-administration',
      'workspace-access',
    ])
    return this.exportTargets().filter((target) => !excluded.has(target.id))
  }

  /** Returns tables whose tenant-scoped encrypted credentials are deleted separately. */
  private secretDeletionTargets(): TenantDynamoTarget[] {
    return this.exportTargets().filter((target) =>
      target.id === 'developer-platform' || target.id === 'enterprise-identity'
    )
  }

  /** Returns both deterministic Automation secret namespaces owned by one tenant. */
  private secretNamespaces(workspaceId: string): TenantSecretNamespace[] {
    return [
      {
        id: 'automation-webhook-secrets',
        prefix: createTenantSecretNamespacePrefix(
          this.config.automationWebhookSecretPrefix,
          workspaceId,
        ),
      },
      {
        id: 'automation-inbound-webhook-secrets',
        prefix: createTenantSecretNamespacePrefix(
          this.config.automationInboundWebhookSecretPrefix,
          workspaceId,
        ),
      },
    ]
  }

  /**
   * Returns every file namespace used by tenant-owned object storage.
   *
   * @param workspaceId - Workspace ID.
   * @returns The indexed namespaces followed by the agent analytics ones.
   */
  private fileNamespaces(workspaceId: string): TenantFileNamespace[] {
    return [...this.indexedFileNamespaces(workspaceId), ...this.lateFileNamespaces(workspaceId)]
  }

  /**
   * Returns the agent analytics namespaces (ADR 0118). Export and data deletion visit them after the
   * trailing tables, so enabling analytics does not move the target indexes that a persisted cursor
   * of a running operation already holds.
   *
   * @param workspaceId - Workspace ID.
   * @returns Namespaces, or none without the analytics bucket.
   */
  private lateFileNamespaces(workspaceId: string): TenantFileNamespace[] {
    return agentAnalyticsNamespaces(this.config.agentAnalyticsBucketName, workspaceId)
  }

  /**
   * Returns the file namespaces that export and data deletion visit between the tables and the
   * trailing tables.
   *
   * @param workspaceId - Workspace ID.
   * @returns Namespaces in cursor order.
   */
  private indexedFileNamespaces(workspaceId: string): TenantFileNamespace[] {
    const requestIntakeWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
      .slice(0, 32)
    const workItemImportWorkspaceDigest = createHash('sha256')
      .update(workspaceId)
      .digest('hex')
    return [
      {
        id: 'workspace-files',
        bucketName: this.config.fileBucketName,
        prefix: `workspaces/${encodeURIComponent(workspaceId)}/files/`,
        exportDirectory: 'files',
      },
      {
        id: 'request-intake-attachments',
        bucketName: this.config.fileBucketName,
        prefix: `workspaces/${requestIntakeWorkspaceDigest}/request-submissions/`,
        exportDirectory: 'request-intake-attachments',
      },
      {
        id: 'work-item-import-sources',
        bucketName: this.config.workItemImportBucketName,
        prefix: `work-item-imports/${workItemImportWorkspaceDigest}/`,
        exportDirectory: 'work-item-import-sources',
      },
      {
        id: 'audit-exports',
        bucketName: this.config.auditExportBucketName,
        prefix: createAuditExportWorkspacePrefix(workspaceId),
        exportDirectory: 'audit-exports',
        // Only the NDJSON parts hold the public audit event view. The job document carries the
        // request fingerprint and the index markers are bookkeeping, so neither is exported.
        exportsObject: isAuditExportPartKey,
      },
    ]
  }

  /** Processes export snapshot, manifest, and verification phases. */
  private async executeExport(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<TenantOperationResourceOwnerResult> {
    const phase = resolveExportPhase(job)
    if (phase === 'snapshot') {
      const quiescenceDelay = this.readClosureQuiescenceDelay(job, operation)
      if (quiescenceDelay !== undefined) {
        return {
          status: 'continuing',
          nextJob: createContinuation(job, {
            targetIndex: 0,
            phase: 'snapshot',
            processedCount: 0,
          }),
          delaySeconds: quiescenceDelay,
        }
      }
      const result = await this.processExportSnapshotPage(job, operation)
      if (!('processedCount' in result)) return result
      await this.writeExportSnapshotMarker(
        operation,
        result.processedCount,
        result.snapshotRunId,
      )
      if (job.step === 'export') {
        return {
          status: 'continuing',
          nextJob: createContinuation(job, {
            targetIndex: 0,
            phase: 'prepare',
            processedCount: result.processedCount,
          }),
        }
      }
      return await this.completeWithEvidence(job, {
        artifactPrefix: createExportPrefix(operation),
        phase: 'snapshot',
        processedCount: result.processedCount,
        snapshotRunId: result.snapshotRunId,
      }, operation.revision)
    }
    if (phase === 'prepare') {
      const marker = await this.readExportSnapshotMarker(operation)
      const manifest = JSON.stringify({
        schemaVersion: 2,
        operationId: operation.operationId,
        workspaceDigest: digestIdentifier(operation.workspaceId),
        format: operation.exportFormat ?? 'jsonl',
        requestedAt: operation.requestedAt,
        snapshotPrefix: `${createExportPrefix(operation)}/snapshot/`,
        // A marker written before snapshot runs existed keeps its pages under snapshot/data/.
        ...(marker.snapshotRunId === undefined
          ? {}
          : {
              snapshotRunId: marker.snapshotRunId,
              snapshotDataPrefix: createExportSnapshotDataPrefix(
                operation,
                marker.snapshotRunId,
              ),
            }),
        snapshotMarkerEtag: marker.etag,
      })
      await this.s3Client.send(new PutObjectCommand({
        Bucket: this.config.tenantExportBucketName,
        Key: `${createExportPrefix(operation)}/manifest.json`,
        Body: manifest,
        ContentType: 'application/json',
        ChecksumSHA256: checksumBase64(manifest),
        Metadata: {
          'operation-digest': digestIdentifier(operation.operationId),
          'workspace-digest': digestIdentifier(operation.workspaceId),
        },
      }))
      if (job.step === 'export') {
        return {
          status: 'continuing',
          nextJob: createContinuation(job, {
            targetIndex: 0,
            phase: 'verify',
            processedCount: job.cursor?.processedCount ?? 0,
          }),
        }
      }
      return await this.completeWithEvidence(job, {
        artifactPrefix: createExportPrefix(operation),
        manifestDigest: createHash('sha256').update(manifest).digest('hex'),
        phase: 'prepare',
      }, operation.revision)
    }
    const manifest = await this.requireExportObject(
      `${createExportPrefix(operation)}/manifest.json`,
    )
    const snapshot = await this.requireExportObject(
      `${createExportPrefix(operation)}/snapshot-complete.json`,
    )
    if (
      manifest.ContentLength === undefined ||
      manifest.ContentLength <= 0 ||
      snapshot.ContentLength === undefined ||
      snapshot.ContentLength <= 0
    ) {
      return { status: 'failed', failureCode: 'EXPORT_ARTIFACT_EMPTY' }
    }
    return await this.completeWithEvidence(job, {
      artifactPrefix: createExportPrefix(operation),
      manifestEtag: normalizeEtag(manifest.ETag),
      phase: 'verify',
      snapshotEtag: normalizeEtag(snapshot.ETag),
    }, operation.revision)
  }

  /**
   * Delays the first closure snapshot until admitted long-running writes drain.
   *
   * @param job - Current closure export queue job.
   * @param operation - Durable closure operation.
   * @returns Bounded SQS delay, or undefined after the quiescence barrier.
   */
  private readClosureQuiescenceDelay(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): number | undefined {
    if (
      job.step !== 'export' ||
      (job.cursor?.targetIndex !== undefined && job.cursor.targetIndex !== 0) ||
      (job.cursor?.processedCount !== undefined && job.cursor.processedCount !== 0) ||
      job.cursor?.position !== undefined
    ) {
      return undefined
    }
    const requestedAt = Date.parse(operation.requestedAt)
    const now = this.clock().getTime()
    if (!Number.isFinite(requestedAt) || !Number.isFinite(now)) {
      throw new TenantAdministrationError(
        503,
        'TenantClosureQuiescenceClockInvalid',
        'Tenant closure quiescence timestamp is invalid.',
      )
    }
    const quiescenceSeconds = this.config.agentAnalyticsBucketName === undefined
      ? TENANT_CLOSURE_QUIESCENCE_SECONDS
      : AGENT_ANALYTICS_CLOSURE_QUIESCENCE_SECONDS
    const remainingMilliseconds = requestedAt + quiescenceSeconds * 1_000 - now
    if (remainingMilliseconds <= 0) return undefined
    return Math.min(900, Math.max(1, Math.ceil(remainingMilliseconds / 1_000)))
  }

  /**
   * Processes one DynamoDB or file-object page of an export snapshot.
   *
   * Every lineage writes its data pages under its own snapshot run. A job without a run starts a
   * new run from the first target, so a resumed or re-dispatched snapshot never mixes its pages
   * with pages a stopped lineage left behind. Inside one run the page key depends only on the
   * decrypted DynamoDB start key, so a redelivered message overwrites the same object.
   */
  private async processExportSnapshotPage(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<
    | TenantOperationResourceOwnerResult
    | { processedCount: number, snapshotRunId: string }
  > {
    const targets = this.exportTargets()
    const fileNamespaces = this.indexedFileNamespaces(operation.workspaceId)
    const lateNamespaces = this.lateFileNamespaces(operation.workspaceId)
    const trailing = this.trailingTargets()
    const cursor: TenantOperationExecutionCursor =
      job.cursor?.snapshotRunId !== undefined
        ? job.cursor
        : {
            targetIndex: 0,
            phase: 'snapshot',
            processedCount: 0,
            snapshotRunId: createExportSnapshotRunId(),
          }
    const snapshotRunId = cursor.snapshotRunId
    if (snapshotRunId === undefined) {
      return { status: 'failed', failureCode: 'EXPORT_SNAPSHOT_RUN_INVALID' }
    }
    const trailingTarget = trailing[cursor.targetIndex - targets.length - fileNamespaces.length]
    if (cursor.targetIndex < targets.length || trailingTarget) {
      const target = targets[cursor.targetIndex] ?? trailingTarget
      if (!target) {
        throw new TenantAdministrationError(
          503,
          'TenantExportTargetInvalid',
          'Tenant export target is unavailable.',
        )
      }
      const startKey = this.decodeDynamoPosition(job, cursor.position)
      const page = await this.readDynamoPage(
        target,
        operation.workspaceId,
        startKey,
        false,
        target.scanPageSize,
      )
      const body = serializeExportPage(
        target.id,
        target.id === AUDIT_EVENTS_EXPORT_TARGET_ID
          ? page.items.map(toAuditEventExportRecord)
          : page.items,
        operation.exportFormat ?? 'jsonl',
      )
      if (page.items.length > 0) {
        const pageId = digestIdentifier(
          `${target.id}:${startKey === undefined ? 'start' : canonicalJson(startKey)}`,
        )
        await this.s3Client.send(new PutObjectCommand({
          Bucket: this.config.tenantExportBucketName,
          Key: `${createExportSnapshotDataPrefix(operation, snapshotRunId)}${target.id}/${pageId}.${operation.exportFormat ?? 'jsonl'}`,
          Body: body,
          ContentType: operation.exportFormat === 'csv'
            ? 'text/csv; charset=utf-8'
            : 'application/x-ndjson',
          ChecksumSHA256: checksumBase64(body),
        }))
      }
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: page.lastEvaluatedKey
            ? cursor.targetIndex
            : cursor.targetIndex + 1,
          ...(page.lastEvaluatedKey
            ? { position: this.encodeCursor(job, { kind: 'dynamo', key: page.lastEvaluatedKey }) }
            : {}),
          phase: 'snapshot',
          processedCount: cursor.processedCount + page.items.length,
          snapshotRunId,
        }),
      }
    }
    const namespaceIndex = cursor.targetIndex - targets.length
    const completionIndex = fileNamespaces.length + trailing.length + lateNamespaces.length
    if (namespaceIndex > completionIndex) {
      return { status: 'failed', failureCode: 'EXPORT_FILE_CURSOR_INVALID' }
    }
    if (namespaceIndex === completionIndex) {
      return { processedCount: cursor.processedCount, snapshotRunId }
    }
    const namespace = namespaceIndex < fileNamespaces.length
      ? fileNamespaces[namespaceIndex]
      : lateNamespaces[namespaceIndex - fileNamespaces.length - trailing.length]
    if (!namespace) {
      return { status: 'failed', failureCode: 'EXPORT_FILE_NAMESPACE_INVALID' }
    }
    if (namespace.skippedByExport) {
      // A shared namespace holds every Workspace's objects; listing it would only cost pages.
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: cursor.targetIndex + 1,
          phase: 'snapshot',
          processedCount: cursor.processedCount,
          snapshotRunId,
        }),
      }
    }
    const objectCursor = this.decodeObjectPosition(job, cursor.position)
    const response = await this.s3Client.send(new ListObjectsV2Command({
      Bucket: namespace.bucketName,
      Prefix: namespace.prefix,
      ContinuationToken: objectCursor?.continuationToken,
      MaxKeys: RESOURCE_PAGE_SIZE,
    }))
    let copied = 0
    for (const object of response.Contents ?? []) {
      const objectKey = requireTenantFileKey(namespace, object.Key)
      const relativeKey = objectKey.slice(namespace.prefix.length)
      if (namespace.exportsObject && !namespace.exportsObject(relativeKey)) continue
      await this.s3Client.send(new CopyObjectCommand({
        Bucket: this.config.tenantExportBucketName,
        Key: `${createExportPrefix(operation)}/snapshot/${namespace.exportDirectory}/${relativeKey}`,
        CopySource: encodeCopySource(namespace.bucketName, objectKey),
        MetadataDirective: 'COPY',
      }))
      copied += 1
    }
    if (response.IsTruncated && !response.NextContinuationToken) {
      throw new TenantAdministrationError(
        503,
        'TenantFilePaginationInvalid',
        'Tenant file pagination did not provide a continuation token.',
      )
    }
    if (response.IsTruncated && response.NextContinuationToken) {
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: cursor.targetIndex,
          position: this.encodeCursor(job, {
            kind: 'objects',
            continuationToken: response.NextContinuationToken,
          }),
          phase: 'snapshot',
          processedCount: cursor.processedCount + copied,
          snapshotRunId,
        }),
      }
    }
    return {
      status: 'continuing',
      nextJob: createContinuation(job, {
        targetIndex: cursor.targetIndex + 1,
        phase: 'snapshot',
        processedCount: cursor.processedCount + copied,
        snapshotRunId,
      }),
    }
  }

  /** Writes the durable marker consumed by artifact preparation and verification. */
  private async writeExportSnapshotMarker(
    operation: TenantOperation,
    processedCount: number,
    snapshotRunId: string,
  ): Promise<void> {
    const body = JSON.stringify({
      schemaVersion: 2,
      operationId: operation.operationId,
      workspaceDigest: digestIdentifier(operation.workspaceId),
      snapshotPrefix: `${createExportPrefix(operation)}/snapshot/`,
      snapshotRunId,
      snapshotDataPrefix: createExportSnapshotDataPrefix(operation, snapshotRunId),
      processedCount,
    })
    await this.s3Client.send(new PutObjectCommand({
      Bucket: this.config.tenantExportBucketName,
      Key: `${createExportPrefix(operation)}/snapshot-complete.json`,
      Body: body,
      ContentType: 'application/json',
      ChecksumSHA256: checksumBase64(body),
    }))
  }

  /**
   * Reads the completed snapshot run recorded by the snapshot marker.
   *
   * @param operation - Export or closure operation owning the marker.
   * @returns The marker ETag and the run whose data pages belong to the artifact. The run is
   * undefined for a schema-version-1 marker written before snapshot runs existed, whose single
   * lineage wrote its pages under snapshot/data/.
   */
  private async readExportSnapshotMarker(
    operation: TenantOperation,
  ): Promise<{ etag: string, snapshotRunId?: string }> {
    let response
    try {
      response = await this.s3Client.send(new GetObjectCommand({
        Bucket: this.config.tenantExportBucketName,
        Key: `${createExportPrefix(operation)}/snapshot-complete.json`,
      }))
    } catch (error) {
      if (isAwsNamedError(error, 'NotFound') || isAwsNamedError(error, 'NoSuchKey')) {
        throw new TenantAdministrationError(
          503,
          'TenantExportArtifactMissing',
          'Tenant export artifact is missing.',
        )
      }
      throw error
    }
    let marker: unknown
    try {
      marker = JSON.parse(await response.Body?.transformToString('utf-8') ?? '')
    } catch {
      marker = undefined
    }
    const isLegacyMarker = isRecord(marker) &&
      marker.schemaVersion === 1 &&
      marker.snapshotRunId === undefined
    if (isLegacyMarker) return { etag: normalizeEtag(response.ETag) }
    if (
      !isRecord(marker) ||
      typeof marker.snapshotRunId !== 'string' ||
      !TENANT_EXPORT_SNAPSHOT_RUN_ID_PATTERN.test(marker.snapshotRunId)
    ) {
      throw new TenantAdministrationError(
        503,
        'TenantExportSnapshotMarkerInvalid',
        'Tenant export snapshot marker does not identify a completed snapshot run.',
      )
    }
    return {
      etag: normalizeEtag(response.ETag),
      snapshotRunId: marker.snapshotRunId,
    }
  }

  /** Requires one private export object to exist before lifecycle advancement. */
  private async requireExportObject(key: string) {
    try {
      return await this.s3Client.send(new HeadObjectCommand({
        Bucket: this.config.tenantExportBucketName,
        Key: key,
      }))
    } catch (error) {
      if (isAwsNamedError(error, 'NotFound') || isAwsNamedError(error, 'NoSuchKey')) {
        throw new TenantAdministrationError(
          503,
          'TenantExportArtifactMissing',
          'Tenant export artifact is missing.',
        )
      }
      throw error
    }
  }

  /** Revokes non-requester Cognito sessions and deletes active realtime sessions. */
  private async executeAccessRevocation(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<TenantOperationResourceOwnerResult> {
    const cursor = job.cursor ?? { targetIndex: 0, processedCount: 0 }
    if (cursor.targetIndex === 0) {
      const target = exactTarget(
        'workspace-access',
        this.config.workspaceAccessTableName,
        'workspaceId',
        'recordKey',
      )
      const page = await this.readDynamoPage(
        target,
        operation.workspaceId,
        this.decodeDynamoPosition(job, cursor.position),
        false,
      )
      let revoked = 0
      for (const item of page.items) {
        if (
          item.entryType !== 'workspace-member' ||
          typeof item.memberKey !== 'string' ||
          item.memberKey === operation.requestedBy
        ) {
          continue
        }
        try {
          await this.cognitoClient.send(new AdminUserGlobalSignOutCommand({
            UserPoolId: this.config.cognitoUserPoolId,
            Username: item.memberKey,
          }))
        } catch (error) {
          if (!isAwsNamedError(error, 'UserNotFoundException')) throw error
        }
        revoked += 1
      }
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: page.lastEvaluatedKey ? 0 : 1,
          ...(page.lastEvaluatedKey
            ? { position: this.encodeCursor(job, { kind: 'dynamo', key: page.lastEvaluatedKey }) }
            : {}),
          processedCount: cursor.processedCount + revoked,
        }),
      }
    }
    if (cursor.targetIndex === 1) {
      const target = attributeTarget(
        'realtime',
        this.config.realtimeSessionsTableName,
        'connectionId',
        undefined,
        [
          workspaceSelector('workspaceId', 'equals'),
        ],
      )
      const page = await this.readDynamoPage(
        target,
        operation.workspaceId,
        this.decodeDynamoPosition(job, cursor.position),
        true,
      )
      const deleted = await this.deleteDynamoItems(target, page.items, operation.workspaceId)
      if (page.lastEvaluatedKey) {
        return {
          status: 'continuing',
          nextJob: createContinuation(job, {
            targetIndex: 1,
            position: this.encodeCursor(job, { kind: 'dynamo', key: page.lastEvaluatedKey }),
            processedCount: cursor.processedCount + deleted,
          }),
        }
      }
      return await this.completeWithEvidence(job, {
        processedCount: cursor.processedCount + deleted,
        sessionsDeleted: deleted,
      }, operation.revision)
    }
    return { status: 'failed', failureCode: 'ACCESS_REVOCATION_CURSOR_INVALID' }
  }

  /** Replaces non-requester membership PII with deterministic closure tombstones. */
  private async executeMemberAnonymization(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<TenantOperationResourceOwnerResult> {
    const cursor = job.cursor ?? { targetIndex: 0, processedCount: 0 }
    if (cursor.targetIndex === 1) {
      return await this.executeTenantAdministrationAnonymization(
        job,
        operation,
        cursor,
      )
    }
    if (cursor.targetIndex !== 0) {
      return { status: 'failed', failureCode: 'IDENTITY_CURSOR_INVALID' }
    }
    const target = exactTarget(
      'workspace-access',
      this.config.workspaceAccessTableName,
      'workspaceId',
      'recordKey',
    )
    const page = await this.readDynamoPage(
      target,
      operation.workspaceId,
      this.decodeDynamoPosition(job, cursor.position),
      false,
      IDENTITY_PAGE_SIZE,
    )
    let anonymized = 0
    for (const item of page.items) {
      const recordKey = item.recordKey
      if (typeof recordKey !== 'string') continue
      if (item.entryType === 'workspace-invitation') {
        await this.documentClient.send(new DeleteCommand({
          TableName: target.tableName,
          Key: { workspaceId: operation.workspaceId, recordKey },
        }))
        anonymized += 1
        continue
      }
      if (
        item.entryType !== 'workspace-member' ||
        typeof item.memberKey !== 'string' ||
        item.memberKey === operation.requestedBy ||
        item.anonymizedByOperationId === operation.operationId
      ) {
        continue
      }
      const alias = createTenantDeletedMemberAlias(
        operation.workspaceId,
        operation.operationId,
        item.memberKey,
        this.pseudonymKey,
      )
      const aliasRecordKey = `MEMBER#${alias}`
      const tombstone = {
        workspaceId: operation.workspaceId,
        recordKey: aliasRecordKey,
        entryType: 'workspace-member',
        id: alias,
        memberKey: alias,
        email: alias,
        role: normalizeStoredRole(item.role),
        status: 'deactivated',
        version: normalizeRevision(item.version) + 1,
        createdAt: normalizeTimestamp(item.createdAt, operation.requestedAt),
        updatedAt: this.clock().toISOString(),
        deactivatedAt: this.clock().toISOString(),
        anonymizedByOperationId: operation.operationId,
      }
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: target.tableName,
              Key: { workspaceId: operation.workspaceId, recordKey },
              ConditionExpression: 'memberKey = :memberKey',
              ExpressionAttributeValues: { ':memberKey': item.memberKey },
            },
          },
          {
            Put: {
              TableName: target.tableName,
              Item: tombstone,
              ConditionExpression: 'attribute_not_exists(recordKey)',
            },
          },
        ],
      }))
      anonymized += 1
    }
    if (page.lastEvaluatedKey) {
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: 0,
          position: this.encodeCursor(job, { kind: 'dynamo', key: page.lastEvaluatedKey }),
          processedCount: cursor.processedCount + anonymized,
        }),
      }
    }
    return {
      status: 'continuing',
      nextJob: createContinuation(job, {
        targetIndex: 1,
        processedCount: cursor.processedCount + anonymized,
      }),
    }
  }

  /** Anonymizes retained control-plane actor fields before destructive deletion starts. */
  private async executeTenantAdministrationAnonymization(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
    cursor: TenantOperationExecutionCursor,
  ): Promise<TenantOperationResourceOwnerResult> {
    const target = exactTarget(
      'tenant-administration',
      this.config.tenantAdministrationTableName,
      'workspaceId',
      'recordKey',
    )
    const page = await this.readDynamoPage(
      target,
      operation.workspaceId,
      this.decodeDynamoPosition(job, cursor.position),
      false,
      IDENTITY_PAGE_SIZE,
    )
    let anonymized = 0
    for (const item of page.items) {
      const payload = item.payload
      if (typeof payload !== 'string') {
        // Rows stored as attributes, such as Team and Project work calendars, keep their actor on the row.
        const updatedBy = item.updatedBy
        if (typeof updatedBy !== 'string' || !isPersonalMemberIdentity(updatedBy)) continue
        await this.documentClient.send(new PutCommand({
          TableName: target.tableName,
          Item: {
            ...item,
            updatedBy: createTenantDeletedMemberAlias(
              operation.workspaceId,
              operation.operationId,
              updatedBy,
              this.pseudonymKey,
            ),
          },
          ConditionExpression: 'updatedBy = :expectedUpdatedBy',
          ExpressionAttributeValues: { ':expectedUpdatedBy': updatedBy },
        }))
        anonymized += 1
        continue
      }
      const anonymizedPayload = anonymizeTenantAdministrationPayload(
        payload,
        operation,
        this.pseudonymKey,
      )
      if (anonymizedPayload === payload) continue
      await this.documentClient.send(new PutCommand({
        TableName: target.tableName,
        Item: { ...item, payload: anonymizedPayload },
        ConditionExpression: 'payload = :expectedPayload',
        ExpressionAttributeValues: { ':expectedPayload': payload },
      }))
      anonymized += 1
    }
    if (page.lastEvaluatedKey) {
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: 1,
          position: this.encodeCursor(job, { kind: 'dynamo', key: page.lastEvaluatedKey }),
          processedCount: cursor.processedCount + anonymized,
        }),
      }
    }
    return await this.completeWithEvidence(job, {
      anonymizedRecords: cursor.processedCount + anonymized,
      requesterRetainedForVerification: true,
    }, operation.revision)
  }

  /** Deletes one bounded page of tenant business data or versioned files. */
  private async executeDataDeletion(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<TenantOperationResourceOwnerResult> {
    const targets = this.dataDeletionTargets()
    const indexedNamespaces = this.indexedFileNamespaces(operation.workspaceId)
    const lateNamespaces = this.lateFileNamespaces(operation.workspaceId)
    const trailing = this.trailingTargets()
    const cursor = job.cursor ?? { targetIndex: 0, processedCount: 0 }
    const trailingTarget = trailing[cursor.targetIndex - targets.length - indexedNamespaces.length]
    if (cursor.targetIndex < targets.length || trailingTarget) {
      const target = targets[cursor.targetIndex] ?? trailingTarget
      if (!target) return { status: 'failed', failureCode: 'DATA_TARGET_INVALID' }
      const page = await this.readDynamoPage(
        target,
        operation.workspaceId,
        this.decodeDynamoPosition(job, cursor.position),
        true,
        target.scanPageSize,
      )
      const deleted = await this.deleteDynamoItems(target, page.items, operation.workspaceId)
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: page.lastEvaluatedKey
            ? cursor.targetIndex
            : cursor.targetIndex + 1,
          ...(page.lastEvaluatedKey
            ? { position: this.encodeCursor(job, { kind: 'dynamo', key: page.lastEvaluatedKey }) }
            : {}),
          processedCount: cursor.processedCount + deleted,
        }),
      }
    }
    const namespaceIndex = cursor.targetIndex - targets.length
    const lateIndex = namespaceIndex - indexedNamespaces.length - trailing.length
    const completionIndex = indexedNamespaces.length + trailing.length + lateNamespaces.length
    if (namespaceIndex < indexedNamespaces.length || (lateIndex >= 0 && lateIndex < lateNamespaces.length)) {
      const namespace = namespaceIndex < indexedNamespaces.length
        ? indexedNamespaces[namespaceIndex]
        : lateNamespaces[lateIndex]
      if (!namespace) {
        return { status: 'failed', failureCode: 'DATA_FILE_NAMESPACE_INVALID' }
      }
      if (namespace.queryResultRole === 'results' && cursor.position === undefined) {
        const delay = await this.readQueryResultDeletionDelay(job, cursor)
        if (delay) return delay
      }
      const versionCursor = this.decodeVersionPosition(job, cursor.position)
      const response = await this.s3Client.send(new ListObjectVersionsCommand({
        Bucket: namespace.bucketName,
        Prefix: namespace.prefix,
        KeyMarker: versionCursor?.keyMarker,
        VersionIdMarker: versionCursor?.versionIdMarker,
        MaxKeys: RESOURCE_PAGE_SIZE,
      }))
      const objects: Array<{ Key: string; VersionId: string }> = []
      for (const version of [
        ...(response.Versions ?? []),
        ...(response.DeleteMarkers ?? []),
      ]) {
        const objectKey = requireTenantFileKey(namespace, version.Key)
        if (!version.VersionId) {
          throw new TenantAdministrationError(
            503,
            'TenantFileResponseInvalid',
            'Tenant file version response is incomplete.',
          )
        }
        objects.push({ Key: objectKey, VersionId: version.VersionId })
      }
      if (objects.length > 0 && namespace.queryResultRole === 'queried') {
        // A query that starts before this deletion can read these rows, so the boundary moves first.
        await this.raiseQueryResultBoundary(job, this.readClockMilliseconds() + AGENT_ANALYTICS_QUERY_RESULT_SETTLE_SECONDS * 1_000)
      }
      if (objects.length > 0) {
        const deletion = await this.s3Client.send(new DeleteObjectsCommand({
          Bucket: namespace.bucketName,
          Delete: { Objects: objects, Quiet: true },
        }))
        if ((deletion.Errors?.length ?? 0) > 0) {
          throw new TenantAdministrationError(
            503,
            'TenantOperationObjectDeleteIncomplete',
            'Tenant file deletion page was incomplete and must be retried.',
          )
        }
      }
      if (response.IsTruncated && response.NextKeyMarker) {
        return {
          status: 'continuing',
          nextJob: createContinuation(job, {
            targetIndex: cursor.targetIndex,
            position: this.encodeCursor(job, {
              kind: 'versions',
              keyMarker: response.NextKeyMarker,
              ...(response.NextVersionIdMarker
                ? { versionIdMarker: response.NextVersionIdMarker }
                : {}),
            }),
            processedCount: cursor.processedCount + objects.length,
          }),
        }
      }
      if (response.IsTruncated) {
        throw new TenantAdministrationError(
          503,
          'TenantFilePaginationInvalid',
          'Tenant file version pagination did not provide a key marker.',
        )
      }
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: cursor.targetIndex + 1,
          processedCount: cursor.processedCount + objects.length,
        }),
      }
    }
    if (namespaceIndex === completionIndex) {
      return await this.completeWithEvidence(job, {
        deletedResources: cursor.processedCount,
        fileNamespaces: [...indexedNamespaces, ...lateNamespaces].map((namespace) => namespace.id),
      }, operation.revision)
    }
    return { status: 'failed', failureCode: 'DATA_DELETION_CURSOR_INVALID' }
  }

  /** Deletes one bounded page of tenant-scoped credentials and authorization state. */
  private async executeSecretDeletion(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<TenantOperationResourceOwnerResult> {
    const targets = this.secretDeletionTargets()
    const namespaces = this.secretNamespaces(operation.workspaceId)
    const cursor = job.cursor ?? { targetIndex: 0, processedCount: 0 }
    if (cursor.targetIndex < targets.length) {
      const target = targets[cursor.targetIndex]
      if (!target) return { status: 'failed', failureCode: 'DELETION_TARGET_INVALID' }
      const page = await this.readDynamoPage(
        target,
        operation.workspaceId,
        this.decodeDynamoPosition(job, cursor.position),
        true,
      )
      const deleted = await this.deleteDynamoItems(target, page.items, operation.workspaceId)
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: page.lastEvaluatedKey
            ? cursor.targetIndex
            : cursor.targetIndex + 1,
          ...(page.lastEvaluatedKey
            ? { position: this.encodeCursor(job, { kind: 'dynamo', key: page.lastEvaluatedKey }) }
            : {}),
          processedCount: cursor.processedCount + deleted,
        }),
      }
    }
    const namespaceIndex = cursor.targetIndex - targets.length
    if (namespaceIndex < namespaces.length) {
      const namespace = namespaces[namespaceIndex]
      if (!namespace) {
        return { status: 'failed', failureCode: 'SECRET_NAMESPACE_INVALID' }
      }
      const secretsCursor = this.decodeSecretsPosition(job, cursor.position)
      const response = await this.secretsManagerClient.send(new ListSecretsCommand({
        Filters: [{ Key: 'name', Values: [namespace.prefix] }],
        MaxResults: RESOURCE_PAGE_SIZE,
        NextToken: secretsCursor?.nextToken,
      }))
      let deleted = 0
      for (const secret of response.SecretList ?? []) {
        if (!secret.Name || !secret.Name.startsWith(namespace.prefix)) {
          throw new TenantAdministrationError(
            503,
            'TenantSecretScopeMismatch',
            'Tenant secret deletion returned a resource outside its Workspace namespace.',
          )
        }
        try {
          await this.secretsManagerClient.send(new DeleteSecretCommand({
            SecretId: secret.Name,
            ForceDeleteWithoutRecovery: true,
          }))
          deleted += 1
        } catch (error) {
          if (!isNamedError(error, 'ResourceNotFoundException')) throw error
        }
      }
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: response.NextToken
            ? cursor.targetIndex
            : cursor.targetIndex + 1,
          ...(response.NextToken
            ? {
                position: this.encodeCursor(job, {
                  kind: 'secrets',
                  nextToken: response.NextToken,
                }),
              }
            : {}),
          processedCount: cursor.processedCount + deleted,
        }),
      }
    }
    if (namespaceIndex > namespaces.length) {
      return { status: 'failed', failureCode: 'SECRET_DELETION_CURSOR_INVALID' }
    }
    return await this.completeWithEvidence(job, {
      deletedSecretRecords: cursor.processedCount,
      secretNamespaces: namespaces.map((namespace) => namespace.id),
    }, operation.revision)
  }

  /** Verifies that every data, secret, and object namespace is empty. */
  private async executeVerification(
    job: TenantOperationExecutionJob,
    operation: TenantOperation,
  ): Promise<TenantOperationResourceOwnerResult> {
    const dataTargets = this.dataDeletionTargets()
    const secretTargets = this.secretDeletionTargets()
    // Trailing tables follow the secret tables. Every earlier index keeps its meaning; only the
    // final namespace check moves after them. Its only continuation position is the version
    // marker of a shared analytics prefix.
    const targets = [
      ...dataTargets,
      ...secretTargets,
      ...this.trailingTargets(),
    ]
    const cursor = job.cursor ?? { targetIndex: 0, processedCount: 0 }
    if (cursor.targetIndex < targets.length) {
      const target = targets[cursor.targetIndex]
      if (!target) {
        return { status: 'failed', failureCode: 'VERIFICATION_TARGET_INVALID' }
      }
      const page = await this.readDynamoPage(
        target,
        operation.workspaceId,
        this.decodeDynamoPosition(job, cursor.position),
        true,
        // A filtered scan applies its limit before the filter, so one evaluated row per job would
        // walk a shared table one job per unrelated row; a partition query needs only one match.
        findPartitionSelector(target) ? 1 : VERIFICATION_SCAN_PAGE_SIZE,
      )
      if (page.items.length > 0) {
        return {
          status: 'repair',
          step: cursor.targetIndex < dataTargets.length ||
              cursor.targetIndex >= dataTargets.length + secretTargets.length
            ? 'delete-data'
            : 'delete-secrets',
        }
      }
      return {
        status: 'continuing',
        nextJob: createContinuation(job, {
          targetIndex: page.lastEvaluatedKey
            ? cursor.targetIndex
            : cursor.targetIndex + 1,
          ...(page.lastEvaluatedKey
            ? {
                position: this.encodeCursor(job, {
                  kind: 'dynamo',
                  key: page.lastEvaluatedKey,
                }),
              }
            : {}),
          processedCount: cursor.processedCount + 1,
        }),
      }
    }
    if (cursor.targetIndex > targets.length) {
      return { status: 'failed', failureCode: 'VERIFICATION_CURSOR_INVALID' }
    }
    const secretNamespaces = this.secretNamespaces(operation.workspaceId)
    for (const namespace of secretNamespaces) {
      const response = await this.secretsManagerClient.send(new ListSecretsCommand({
        Filters: [{ Key: 'name', Values: [namespace.prefix] }],
        MaxResults: 1,
      }))
      const secret = response.SecretList?.[0]
      if (secret) {
        if (!secret.Name || !secret.Name.startsWith(namespace.prefix)) {
          throw new TenantAdministrationError(
            503,
            'TenantSecretScopeMismatch',
            'Tenant secret verification returned a resource outside its Workspace namespace.',
          )
        }
        return { status: 'repair', step: 'delete-secrets' }
      }
    }
    const fileNamespaces = this.fileNamespaces(operation.workspaceId)
    const resume = this.decodeVersionPosition(job, cursor.position)
    // A stored marker belongs to the shared namespace whose prefix it starts with; the shared
    // namespaces before that one were already found clear.
    const resumeIndex = resume?.keyMarker === undefined
      ? -1
      : fileNamespaces.findIndex((namespace) => isPagedSharedNamespace(namespace) && resume.keyMarker?.startsWith(namespace.prefix))
    for (const [index, namespace] of fileNamespaces.entries()) {
      if (isPagedSharedNamespace(namespace)) {
        if (index < resumeIndex) continue
        const boundary = namespace.queryResultRole === 'results'
          ? await this.readQueryResultBoundary(job)
          : this.readClosureQuiescenceEnd(operation)
        if (boundary === undefined) return { status: 'repair', step: 'delete-data' }
        const shared = await this.readSharedObjectsBeforeBoundary(
          namespace,
          index === resumeIndex ? resume : undefined,
          boundary,
        )
        if (shared === 'repair') return { status: 'repair', step: 'delete-data' }
        if (shared !== 'clear') {
          return {
            status: 'continuing',
            nextJob: createContinuation(job, {
              targetIndex: cursor.targetIndex,
              position: this.encodeCursor(job, shared),
              processedCount: cursor.processedCount + 1,
            }),
          }
        }
        continue
      }
      const files = await this.s3Client.send(new ListObjectVersionsCommand({
        Bucket: namespace.bucketName,
        Prefix: namespace.prefix,
        MaxKeys: 1,
      }))
      for (const file of [
        ...(files.Versions ?? []),
        ...(files.DeleteMarkers ?? []),
      ]) {
        requireTenantFileKey(namespace, file.Key)
        return { status: 'repair', step: 'delete-data' }
      }
      if (files.IsTruncated) {
        return { status: 'repair', step: 'delete-data' }
      }
    }
    return await this.completeWithEvidence(job, {
      checkedTargets: [
        ...targets.map((target) => target.id),
        ...secretNamespaces.map((namespace) => namespace.id),
        ...fileNamespaces.map((namespace) => namespace.id),
      ],
      versionedFileNamespacesEmpty: true,
    }, operation.revision)
  }

  /** Encrypts one continuation cursor and binds it to the exact tenant job scope. */
  private encodeCursor(
    job: TenantOperationExecutionJob,
    cursor: ResourceCursor,
  ): string {
    const initializationVector = randomBytes(TENANT_CURSOR_IV_BYTES)
    const cipher = createCipheriv(
      'aes-256-gcm',
      this.cursorProtectionKey,
      initializationVector,
    )
    cipher.setAAD(createCursorAdditionalAuthenticatedData(job))
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(cursor), 'utf8'),
      cipher.final(),
    ])
    return Buffer.concat([
      Buffer.from([1]),
      initializationVector,
      cipher.getAuthTag(),
      ciphertext,
    ]).toString('base64url')
  }

  /** Decrypts one job-bound cursor and rejects tampering or cross-scope replay. */
  private decodeCursor(
    job: TenantOperationExecutionJob,
    value: string | undefined,
  ): ResourceCursor | undefined {
    if (value === undefined) return undefined
    if (!/^[a-zA-Z0-9_-]+$/u.test(value)) throw invalidCursor()
    try {
      const envelope = Buffer.from(value, 'base64url')
      const minimumLength = 1 + TENANT_CURSOR_IV_BYTES +
        TENANT_CURSOR_AUTH_TAG_BYTES + 1
      if (envelope.length < minimumLength || envelope[0] !== 1) {
        throw invalidCursor()
      }
      const ivStart = 1
      const tagStart = ivStart + TENANT_CURSOR_IV_BYTES
      const ciphertextStart = tagStart + TENANT_CURSOR_AUTH_TAG_BYTES
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.cursorProtectionKey,
        envelope.subarray(ivStart, tagStart),
      )
      decipher.setAAD(createCursorAdditionalAuthenticatedData(job))
      decipher.setAuthTag(envelope.subarray(tagStart, ciphertextStart))
      const plaintext = Buffer.concat([
        decipher.update(envelope.subarray(ciphertextStart)),
        decipher.final(),
      ]).toString('utf8')
      return readResourceCursor(JSON.parse(plaintext))
    } catch (error) {
      if (
        error instanceof TenantAdministrationError &&
        error.code === 'TenantOperationCursorInvalid'
      ) {
        throw error
      }
      throw invalidCursor()
    }
  }

  /** Decodes a DynamoDB continuation key for the current job scope. */
  private decodeDynamoPosition(
    job: TenantOperationExecutionJob,
    value: string | undefined,
  ): Record<string, unknown> | undefined {
    const cursor = this.decodeCursor(job, value)
    return cursor?.kind === 'dynamo' ? cursor.key : undefined
  }

  /** Decodes an S3 object-list continuation for the current job scope. */
  private decodeObjectPosition(
    job: TenantOperationExecutionJob,
    value: string | undefined,
  ): ObjectCursor | undefined {
    const cursor = this.decodeCursor(job, value)
    return cursor?.kind === 'objects' ? cursor : undefined
  }

  /** Decodes an S3 version-list continuation for the current job scope. */
  private decodeVersionPosition(
    job: TenantOperationExecutionJob,
    value: string | undefined,
  ): VersionCursor | undefined {
    const cursor = this.decodeCursor(job, value)
    return cursor?.kind === 'versions' ? cursor : undefined
  }

  /**
   * Holds the deletion of the shared query results until the closure's query-result boundary. The
   * first job sets the boundary when no analytics object was deleted yet, so the wait also covers a
   * query that read rows Firehose delivered before the closure started.
   *
   * @param job - Current data deletion queue job.
   * @param cursor - Current cursor, at the first page of the query results.
   * @returns The delayed continuation, or undefined when the query results may be deleted now.
   */
  private async readQueryResultDeletionDelay(
    job: TenantOperationExecutionJob,
    cursor: TenantOperationExecutionCursor,
  ): Promise<TenantOperationResourceOwnerResult | undefined> {
    const now = this.readClockMilliseconds()
    let boundary = await this.readQueryResultBoundary(job)
    if (boundary === undefined) {
      boundary = now + AGENT_ANALYTICS_QUERY_RESULT_SETTLE_SECONDS * 1_000
      await this.raiseQueryResultBoundary(job, boundary)
    }
    const remainingMilliseconds = boundary - now
    if (remainingMilliseconds <= 0) return undefined
    return {
      status: 'continuing',
      nextJob: createContinuation(job, {
        targetIndex: cursor.targetIndex,
        processedCount: cursor.processedCount,
      }),
      delaySeconds: Math.min(900, Math.max(1, Math.ceil(remainingMilliseconds / 1_000))),
    }
  }

  /**
   * Returns when the closure quiescence ended: after it, Firehose writes nothing more for the
   * closing Workspace, including delivery errors.
   *
   * @param operation - Durable closure operation.
   * @returns Epoch milliseconds.
   */
  private readClosureQuiescenceEnd(operation: TenantOperation): number {
    const requestedAt = Date.parse(operation.requestedAt)
    if (!Number.isFinite(requestedAt)) {
      throw new TenantAdministrationError(
        503,
        'TenantClosureQuiescenceClockInvalid',
        'Tenant closure quiescence timestamp is invalid.',
      )
    }
    return requestedAt + AGENT_ANALYTICS_CLOSURE_QUIESCENCE_SECONDS * 1_000
  }

  /**
   * Reads the closure's query-result boundary: epoch milliseconds after which a result in the shared
   * query-result prefix cannot hold the closing Workspace's rows.
   *
   * @param job - Current queue job.
   * @returns The boundary, or undefined before the deletion set it.
   */
  private async readQueryResultBoundary(job: TenantOperationExecutionJob): Promise<number | undefined> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.config.tenantAdministrationTableName,
      Key: { workspaceId: job.workspaceId, recordKey: `${QUERY_RESULT_BOUNDARY_RECORD_PREFIX}${job.operationId}` },
      ConsistentRead: true,
    }))
    const value: unknown = response.Item?.notBeforeMs
    if (response.Item === undefined) return undefined
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TenantAdministrationError(
        503,
        'TenantClosureQueryResultBoundaryInvalid',
        'Tenant closure query-result boundary is invalid.',
      )
    }
    return value
  }

  /**
   * Moves the closure's query-result boundary to the given time unless it is already later. The
   * row lives in the tenant administration table, which closure keeps, so a repair pass keeps it.
   *
   * @param job - Current queue job.
   * @param notBeforeMs - Epoch milliseconds of the new boundary.
   */
  private async raiseQueryResultBoundary(job: TenantOperationExecutionJob, notBeforeMs: number): Promise<void> {
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.config.tenantAdministrationTableName,
        Item: {
          workspaceId: job.workspaceId,
          recordKey: `${QUERY_RESULT_BOUNDARY_RECORD_PREFIX}${job.operationId}`,
          kind: 'closure-query-result-boundary',
          operationId: job.operationId,
          notBeforeMs,
        },
        ConditionExpression: 'attribute_not_exists(recordKey) OR notBeforeMs < :notBeforeMs',
        ExpressionAttributeValues: { ':notBeforeMs': notBeforeMs },
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
    }
  }

  /**
   * Reads the owner clock as epoch milliseconds.
   *
   * @returns Current time.
   */
  private readClockMilliseconds(): number {
    const now = this.clock().getTime()
    if (!Number.isFinite(now)) {
      throw new TenantAdministrationError(
        503,
        'TenantClosureQuiescenceClockInvalid',
        'Tenant closure quiescence timestamp is invalid.',
      )
    }
    return now
  }

  /**
   * Reads one page of a shared analytics prefix and tells whether it holds an object from before the
   * given boundary, which may copy the closing Workspace's rows. Later objects come from other
   * Workspaces (query results of queries that started after the Workspace's objects were gone, or
   * delivery errors after the closure quiescence), so their use of analytics cannot hold the
   * closure. A long listing continues in the next job from the returned marker; objects written
   * after that are later than the boundary, so resuming is safe.
   *
   * @param namespace - Shared namespace.
   * @param start - Version marker to continue from, or undefined for the first page.
   * @param boundary - Epoch milliseconds after which an object cannot hold the Workspace's rows.
   * @returns `repair` when deletion must run again, `clear` when no earlier object remains, or the
   *   marker of the next page.
   */
  private async readSharedObjectsBeforeBoundary(
    namespace: TenantFileNamespace,
    start: VersionCursor | undefined,
    boundary: number,
  ): Promise<'repair' | 'clear' | VersionCursor> {
    const response = await this.s3Client.send(new ListObjectVersionsCommand({
      Bucket: namespace.bucketName,
      Prefix: namespace.prefix,
      KeyMarker: start?.keyMarker,
      VersionIdMarker: start?.versionIdMarker,
    }))
    for (const version of [...(response.Versions ?? []), ...(response.DeleteMarkers ?? [])]) {
      requireTenantFileKey(namespace, version.Key)
      const modified = version.LastModified?.getTime()
      if (modified === undefined || !(modified > boundary)) return 'repair'
    }
    if (!response.IsTruncated) return 'clear'
    if (!response.NextKeyMarker) {
      throw new TenantAdministrationError(
        503,
        'TenantFilePaginationInvalid',
        'Tenant file version pagination did not provide a key marker.',
      )
    }
    return {
      kind: 'versions',
      keyMarker: response.NextKeyMarker,
      ...(response.NextVersionIdMarker ? { versionIdMarker: response.NextVersionIdMarker } : {}),
    }
  }

  /** Decodes a Secrets Manager continuation token for the current job scope. */
  private decodeSecretsPosition(
    job: TenantOperationExecutionJob,
    value: string | undefined,
  ): SecretsCursor | undefined {
    const cursor = this.decodeCursor(job, value)
    return cursor?.kind === 'secrets' ? cursor : undefined
  }

  /** Reads one strongly consistent bounded DynamoDB page using tenant-owned keys only. */
  private async readDynamoPage(
    target: TenantDynamoTarget,
    workspaceId: string,
    exclusiveStartKey: Record<string, unknown> | undefined,
    keysOnly: boolean,
    limit = RESOURCE_PAGE_SIZE,
  ): Promise<DynamoPage> {
    const directSelector = findPartitionSelector(target)
    const projection = keysOnly
      ? createKeyProjection(target)
      : undefined
    if (directSelector) {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: target.tableName,
        KeyConditionExpression: '#partitionKey = :tenantValue',
        ExpressionAttributeNames: {
          '#partitionKey': target.partitionKey,
          ...projection?.names,
        },
        ExpressionAttributeValues: {
          ':tenantValue': directSelector.value(workspaceId),
        },
        ...(projection && { ProjectionExpression: projection.expression }),
        ExclusiveStartKey: exclusiveStartKey,
        ConsistentRead: true,
        Limit: limit,
      }))
      return {
        items: normalizeItems(response.Items),
        ...(response.LastEvaluatedKey && {
          lastEvaluatedKey: response.LastEvaluatedKey,
        }),
      }
    }
    const names: Record<string, string> = { ...projection?.names }
    const values: Record<string, unknown> = {}
    const filters = target.selectors.map((tenantSelector, index) => {
      const namesForPath = tenantSelector.path.map((segment, segmentIndex) => {
        const name = segmentIndex === 0
          ? `#tenant${String(index)}`
          : `#tenant${String(index)}_${String(segmentIndex)}`
        names[name] = segment
        return name
      })
      const value = `:tenant${String(index)}`
      values[value] = tenantSelector.value(workspaceId)
      const path = namesForPath.join('.')
      return tenantSelector.mode === 'equals'
        ? `${path} = ${value}`
        : `begins_with(${path}, ${value})`
    })
    // A key prefix can also match another Workspace whose ID extends this one, so a target with an
    // owner attribute keeps only rows the Workspace owns. Tables already located by that attribute
    // need no second clause.
    const ownerAttribute = target.ownerAttribute
    const ownerClause = ownerAttribute !== undefined &&
        !target.selectors.some((tenantSelector) =>
          tenantSelector.mode === 'equals' &&
          tenantSelector.path.length === 1 &&
          tenantSelector.path[0] === ownerAttribute &&
          tenantSelector.value(workspaceId) === workspaceId
        )
      ? ' AND #tenantOwner = :tenantOwner'
      : ''
    if (ownerClause && ownerAttribute !== undefined) {
      names['#tenantOwner'] = ownerAttribute
      values[':tenantOwner'] = workspaceId
    }
    const response = await this.documentClient.send(new ScanCommand({
      TableName: target.tableName,
      FilterExpression: `(${filters.join(' OR ')})${ownerClause}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ...(projection ? { ProjectionExpression: projection.expression } : {}),
      ExclusiveStartKey: exclusiveStartKey,
      ConsistentRead: true,
      Limit: limit,
    }))
    return {
      items: normalizeItems(response.Items),
      ...(response.LastEvaluatedKey
        ? { lastEvaluatedKey: response.LastEvaluatedKey }
        : {}),
    }
  }

  /**
   * Deletes one bounded DynamoDB page and rejects unprocessed writes for retry.
   *
   * Rows of a target with an owner attribute are deleted one by one, each conditioned on still
   * belonging to the Workspace; a row another Workspace took over since the scan is kept.
   *
   * @param target - Table the page was read from.
   * @param items - Scanned rows to delete.
   * @param workspaceId - Workspace whose data is being deleted.
   * @returns Number of rows deleted, leaving out rows kept because another Workspace owns them,
   * so completion evidence never counts them as deleted.
   */
  private async deleteDynamoItems(
    target: TenantDynamoTarget,
    items: readonly Record<string, unknown>[],
    workspaceId: string,
  ): Promise<number> {
    let deleted = 0
    // A wide scan page can match more rows than one batch holds, so deletes go in batches.
    for (let start = 0; start < items.length; start += DELETE_BATCH_SIZE) {
      const batch = items.slice(start, start + DELETE_BATCH_SIZE)
      const ownerAttribute = target.ownerAttribute
      if (ownerAttribute) {
        const results = await Promise.all(batch.map(async (item) => {
          try {
            await this.documentClient.send(new DeleteCommand({
              TableName: target.tableName,
              Key: createItemKey(target, item),
              ConditionExpression: '#owner = :workspaceId',
              ExpressionAttributeNames: { '#owner': ownerAttribute },
              ExpressionAttributeValues: { ':workspaceId': workspaceId },
            }))
            return 1
          } catch (error: unknown) {
            if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
            return 0
          }
        }))
        deleted += results.reduce<number>((total, result) => total + result, 0)
        continue
      }
      const response = await this.documentClient.send(new BatchWriteCommand({
        RequestItems: {
          [target.tableName]: batch.map((item) => ({ DeleteRequest: { Key: createItemKey(target, item) } })),
        },
      }))
      if ((response.UnprocessedItems?.[target.tableName]?.length ?? 0) > 0) {
        throw new TenantAdministrationError(
          503,
          'TenantOperationDeleteThrottled',
          'Tenant deletion page was throttled and must be retried.',
        )
      }
      deleted += batch.length
    }
    return deleted
  }

  /** Writes or reuses one immutable, content-addressed evidence row. */
  private async completeWithEvidence(
    job: TenantOperationExecutionJob,
    summary: Readonly<Record<string, unknown>>,
    operationRevision: number,
  ): Promise<TenantOperationResourceOwnerResult> {
    const recordKey = createTenantOperationEvidenceRecordKey(
      job.operationId,
      job.step,
      operationRevision,
    )
    const existing = await this.documentClient.send(new GetCommand({
      TableName: this.config.tenantAdministrationTableName,
      Key: { workspaceId: job.workspaceId, recordKey },
      ConsistentRead: true,
    }))
    const existingDigest = readEvidenceDigest(
      existing.Item,
      job,
      recordKey,
      operationRevision,
    )
    if (existingDigest) return { status: 'completed', evidenceDigest: existingDigest }
    const evidencePayload = {
      schemaVersion: 1,
      workspaceDigest: digestIdentifier(job.workspaceId),
      operationId: job.operationId,
      operationRevision,
      step: job.step,
      owner: this.owner,
      summary,
      completedAt: this.clock().toISOString(),
    }
    const evidenceDigest = createTenantOperationEvidenceDigest(evidencePayload)
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.config.tenantAdministrationTableName,
        Item: {
          workspaceId: job.workspaceId,
          recordKey,
          kind: 'operation-evidence',
          operationId: job.operationId,
          operationRevision,
          step: job.step,
          evidenceDigest,
          payload: JSON.stringify(evidencePayload),
          createdAt: evidencePayload.completedAt,
        },
        ConditionExpression: 'attribute_not_exists(recordKey)',
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) throw error
      const replay = await this.documentClient.send(new GetCommand({
        TableName: this.config.tenantAdministrationTableName,
        Key: { workspaceId: job.workspaceId, recordKey },
        ConsistentRead: true,
      }))
      const replayDigest = readEvidenceDigest(
        replay.Item,
        job,
        recordKey,
        operationRevision,
      )
      if (!replayDigest) {
        throw new TenantAdministrationError(
          503,
          'TenantOperationEvidenceConflict',
          'Tenant operation evidence conflicted with an invalid record.',
        )
      }
      return { status: 'completed', evidenceDigest: replayDigest }
    }
    return { status: 'completed', evidenceDigest }
  }
}

/** Creates a selector from a literal prefix, Workspace ID, and delimiter-safe suffix. */
function workspaceSelector(
  attribute: string,
  mode: TenantSelector['mode'],
  prefix = '',
  suffix = '',
): TenantSelector {
  return {
    path: [attribute],
    mode,
    value: (workspaceId) => `${prefix}${workspaceId}${suffix}`,
  }
}

/** Creates a selector for a nested tenant locator in a DynamoDB document value. */
function nestedWorkspaceSelector(
  path: readonly string[],
  mode: TenantSelector['mode'],
): TenantSelector {
  return {
    path,
    mode,
    value: (workspaceId) => workspaceId,
  }
}

/** Creates a selector for modules that URI-encode the Workspace key component. */
function encodedWorkspaceSelector(
  attribute: string,
  mode: TenantSelector['mode'],
  prefix = '',
  suffix = '',
): TenantSelector {
  return {
    path: [attribute],
    mode,
    value: (workspaceId) => `${prefix}${encodeURIComponent(workspaceId)}${suffix}`,
  }
}

/** Creates a directly queryable tenant partition target. */
function exactTarget(
  id: string,
  tableName: string,
  partitionKey: string,
  sortKey: string | undefined,
): TenantDynamoTarget {
  return {
    id,
    tableName,
    partitionKey,
    ...(sortKey ? { sortKey } : {}),
    selectors: [workspaceSelector(partitionKey, 'equals')],
  }
}

/**
 * Creates a directly queryable target for one Workspace sidecar partition whose key wraps the
 * Workspace ID in a literal prefix.
 *
 * @param id - Stable resource identifier used in artifacts and evidence.
 * @param tableName - Deployed DynamoDB table name.
 * @param partitionKey - Physical partition-key attribute.
 * @param sortKey - Physical sort-key attribute.
 * @param selector - Exact partition selector for the sidecar key.
 * @returns A target read with a partition query.
 */
function exactSidecarTarget(
  id: string,
  tableName: string,
  partitionKey: string,
  sortKey: string,
  selector: TenantSelector,
): TenantDynamoTarget {
  return { id, tableName, partitionKey, sortKey, selectors: [selector] }
}

/** Creates a delimiter-safe prefix-filtered tenant partition target. */
function delimitedPrefixTarget(
  id: string,
  tableName: string,
  partitionKey: string,
  sortKey: string | undefined,
): TenantDynamoTarget {
  return {
    id,
    tableName,
    partitionKey,
    ...(sortKey ? { sortKey } : {}),
    selectors: [workspaceSelector(partitionKey, 'prefix', '', '#')],
  }
}

/**
 * Returns the selector that locates the tenant by the whole partition key, so the target can be
 * read with a query instead of a filtered scan.
 *
 * @param target - Tenant table target.
 * @returns The partition selector, or `undefined` when the target needs a filtered scan.
 */
function findPartitionSelector(target: TenantDynamoTarget): TenantSelector | undefined {
  const [selector] = target.selectors
  return target.selectors.length === 1 &&
    selector?.path.length === 1 &&
    selector.path[0] === target.partitionKey &&
    selector.mode === 'equals'
    ? selector
    : undefined
}

/** Creates a scan target whose tenant locator may differ from its primary key. */
function attributeTarget(
  id: string,
  tableName: string,
  partitionKey: string,
  sortKey: string | undefined,
  selectors: readonly TenantSelector[],
): TenantDynamoTarget {
  return {
    id,
    tableName,
    partitionKey,
    ...(sortKey ? { sortKey } : {}),
    selectors,
  }
}

/** Creates a collision-free key projection for deletion and verification reads. */
function createKeyProjection(target: TenantDynamoTarget): {
  readonly expression: string
  readonly names: Record<string, string>
} {
  return {
    expression: target.sortKey ? '#itemPk, #itemSk' : '#itemPk',
    names: {
      '#itemPk': target.partitionKey,
      ...(target.sortKey ? { '#itemSk': target.sortKey } : {}),
    },
  }
}

/** Extracts a complete primary key from a validated DynamoDB page item. */
function createItemKey(
  target: TenantDynamoTarget,
  item: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const partitionValue = item[target.partitionKey]
  if (partitionValue === undefined) {
    throw new TenantAdministrationError(
      503,
      'TenantOperationItemKeyInvalid',
      'Tenant operation item partition key is missing.',
    )
  }
  if (!target.sortKey) return { [target.partitionKey]: partitionValue }
  const sortValue = item[target.sortKey]
  if (sortValue === undefined) {
    throw new TenantAdministrationError(
      503,
      'TenantOperationItemKeyInvalid',
      'Tenant operation item sort key is missing.',
    )
  }
  return {
    [target.partitionKey]: partitionValue,
    [target.sortKey]: sortValue,
  }
}

/** Normalizes SDK item arrays without trusting non-record values. */
function normalizeItems(
  values: Record<string, unknown>[] | undefined,
): Record<string, unknown>[] {
  return (values ?? []).filter(isRecord)
}

/**
 * Returns whether a key relative to the audit export namespace names an NDJSON export part.
 *
 * @param relativeKey - Object key relative to the Workspace audit export prefix.
 * @returns True for `<exportId>/part-<n>-<sha256>.ndjson` keys.
 */
function isAuditExportPartKey(relativeKey: string): boolean {
  return /^[0-9a-f]{32}\/part-\d{5}-[0-9a-f]{64}\.ndjson$/u.test(relativeKey)
}

/** Export target ID of the immutable audit event table. */
const AUDIT_EVENTS_EXPORT_TARGET_ID = 'audit-events'

/**
 * Projects one stored audit event row onto the public audit event view.
 *
 * The stored row also holds the caller IP address and User-Agent, the request fingerprint, the
 * idempotency key digest, and index keys, which the audit API and audit export never return. A
 * tenant export must not reveal more of the audit log than those do. A row that is not a valid
 * audit event fails the export instead of being skipped, so the export never completes with
 * audit history silently missing.
 *
 * @param item - Stored audit event row.
 * @returns The exported audit event record.
 * @throws TenantAdministrationError with status 503 when the row is not a valid audit event.
 */
function toAuditEventExportRecord(item: Record<string, unknown>): Record<string, unknown> {
  try {
    return toAuditEventView(item)
  } catch (error) {
    throw new TenantAdministrationError(
      503,
      'TenantExportAuditEventInvalid',
      `A stored audit event could not be exported: ${error instanceof Error ? error.message : 'invalid row'}`,
    )
  }
}

/** Serializes one tenant export page while redacting credential-bearing fields. */
function serializeExportPage(
  resource: string,
  items: readonly Record<string, unknown>[],
  format: 'jsonl' | 'csv',
): string {
  if (format === 'csv') {
    const rows = items.map((item) => [
      resource,
      JSON.stringify(redactExportValue(item)),
    ].map(escapeCsvCell).join(','))
    return `resource,record\n${rows.join('\n')}${rows.length > 0 ? '\n' : ''}`
  }
  return items.map((item) => JSON.stringify({
    resource,
    record: redactExportValue(item),
  })).join('\n') + (items.length > 0 ? '\n' : '')
}

/** Recursively removes secrets while preserving tenant-owned business data. */
function redactExportValue(value: unknown, fieldName = ''): unknown {
  if (isSensitiveField(fieldName)) return '[REDACTED]'
  if (Array.isArray(value)) {
    return value.map((entry) => redactExportValue(entry))
  }
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      redactExportValue(entry, key),
    ]))
  }
  return value
}

/** Returns true for fields that may carry reusable credentials or protected plaintext. */
function isSensitiveField(value: string): boolean {
  const normalized = value.replaceAll(/[^a-z0-9]/giu, '')
  // A Web Push `auth` secret lets anyone holding the endpoint encrypt messages to the device.
  return normalized.toLowerCase() === 'auth'
    || /(?:authorization|ciphertext|clientsecret|cookie|credential|password|privatekey|refreshtoken|secret|token)$/iu
    .test(normalized)
    || /(?:apikey|authorization|cookie|credential|password|privatekey|secret|signingkey|token)(?:digest|hash)$/iu
      .test(normalized)
}

/** Escapes one RFC 4180-compatible CSV cell. */
function escapeCsvCell(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

/** Resolves the export sub-phase for normal export and closure aggregate steps. */
function resolveExportPhase(
  job: TenantOperationExecutionJob,
): 'snapshot' | 'prepare' | 'verify' {
  if (job.step === 'snapshot') return 'snapshot'
  if (job.step === 'prepare-artifact') return 'prepare'
  if (job.step === 'verify-artifact') return 'verify'
  return job.cursor?.phase ?? 'snapshot'
}

/** Creates the private object prefix holding one snapshot run's data pages. */
function createExportSnapshotDataPrefix(
  operation: TenantOperation,
  snapshotRunId: string,
): string {
  return `${createExportPrefix(operation)}/snapshot-runs/${snapshotRunId}/data/`
}

/** Creates one random export snapshot run identifier. */
function createExportSnapshotRunId(): string {
  return randomBytes(16).toString('hex')
}

/**
 * Serializes a DynamoDB key with sorted object fields, so equal keys give equal page IDs.
 *
 * @param value - Decrypted DynamoDB exclusive start key or one of its values.
 * @returns Deterministic JSON text.
 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value instanceof Uint8Array) {
    return JSON.stringify({ binary: Buffer.from(value).toString('base64') })
  }
  if (value instanceof Set) {
    return `{"set":${canonicalJson([...value].map(canonicalJson).sort())}}`
  }
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    ).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Creates a continuation that cannot change the current job scope. */
function createContinuation(
  job: TenantOperationExecutionJob,
  cursor: TenantOperationExecutionCursor,
): TenantOperationExecutionJob {
  return { ...job, cursor }
}

/** Parses one decrypted bounded resource cursor. */
function readResourceCursor(value: unknown): ResourceCursor {
  if (!isRecord(value) || typeof value.kind !== 'string') throw invalidCursor()
  if (value.kind === 'dynamo' && isRecord(value.key)) {
    return { kind: 'dynamo', key: value.key }
  }
  if (
    value.kind === 'objects' &&
    (value.continuationToken === undefined || typeof value.continuationToken === 'string')
  ) {
    return {
      kind: 'objects',
      ...(typeof value.continuationToken === 'string'
        ? { continuationToken: value.continuationToken }
        : {}),
    }
  }
  if (
    value.kind === 'versions' &&
    (value.keyMarker === undefined || typeof value.keyMarker === 'string') &&
    (value.versionIdMarker === undefined || typeof value.versionIdMarker === 'string')
  ) {
    return {
      kind: 'versions',
      ...(typeof value.keyMarker === 'string' ? { keyMarker: value.keyMarker } : {}),
      ...(typeof value.versionIdMarker === 'string'
        ? { versionIdMarker: value.versionIdMarker }
        : {}),
    }
  }
  if (
    value.kind === 'secrets' &&
    (value.nextToken === undefined || typeof value.nextToken === 'string')
  ) {
    return {
      kind: 'secrets',
      ...(typeof value.nextToken === 'string'
        ? { nextToken: value.nextToken }
        : {}),
    }
  }
  throw invalidCursor()
}

/** Creates the exact hashed Workspace namespace shared by Automation secret IDs. */
function createTenantSecretNamespacePrefix(
  rootPrefix: string,
  workspaceId: string,
): string {
  const normalizedRoot = rootPrefix.trim().replace(/^\/+|\/+$/gu, '')
  if (!normalizedRoot) {
    throw new TenantAdministrationError(
      503,
      'TenantSecretNamespaceInvalid',
      'Tenant secret namespace configuration is invalid.',
    )
  }
  const workspaceHash = createHash('sha256')
    .update(workspaceId.trim())
    .digest('hex')
  return `${normalizedRoot}/${workspaceHash}/`
}

/** Rejects an S3 response that escapes the selected tenant file namespace. */
function assertTenantFileKey(
  namespace: TenantFileNamespace,
  key: string,
): void {
  if (!key.startsWith(namespace.prefix)) {
    throw new TenantAdministrationError(
      503,
      'TenantFileScopeMismatch',
      'Tenant file operation returned an object outside its Workspace namespace.',
    )
  }
}

/** Reads one required S3 key and preserves the selected tenant namespace. */
function requireTenantFileKey(
  namespace: TenantFileNamespace,
  key: string | undefined,
): string {
  if (!key) {
    throw new TenantAdministrationError(
      503,
      'TenantFileResponseInvalid',
      'Tenant file operation returned an incomplete object record.',
    )
  }
  assertTenantFileKey(namespace, key)
  return key
}

/** Tests an unknown provider error name without retaining its payload. */
function isNamedError(error: unknown, name: string): boolean {
  return isRecord(error) && error.name === name
}

/** Creates additional authenticated data that forbids cross-job cursor replay. */
function createCursorAdditionalAuthenticatedData(
  job: TenantOperationExecutionJob,
): Buffer {
  return Buffer.from(
    `mukuroji-tenant-operation-cursor-v1\0${job.workspaceId}\0${job.operationId}\0${job.step}`,
    'utf8',
  )
}

/** Creates a stable invalid-cursor failure. */
function invalidCursor(): TenantAdministrationError {
  return new TenantAdministrationError(
    400,
    'TenantOperationCursorInvalid',
    'Tenant operation continuation cursor is invalid.',
  )
}

/** Creates an opaque deterministic S3 prefix without exposing tenant identifiers. */
function createExportPrefix(operation: TenantOperation): string {
  return `tenant-exports/${digestIdentifier(operation.workspaceId)}/${digestIdentifier(operation.operationId)}`
}

/** Creates one deterministic lowercase SHA-256 identifier digest. */
function digestIdentifier(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Creates an S3 checksum value from UTF-8 content. */
function checksumBase64(value: string): string {
  return createHash('sha256').update(value).digest('base64')
}

/** Encodes an S3 copy source without changing slash separators. */
function encodeCopySource(bucketName: string, objectKey: string): string {
  return `${bucketName}/${objectKey.split('/').map(encodeURIComponent).join('/')}`
}

/** Normalizes an optional quoted S3 entity tag. */
function normalizeEtag(value: string | undefined): string {
  return value?.replaceAll('"', '') ?? ''
}

/** Normalizes a stored role without retaining unknown values. */
function normalizeStoredRole(value: unknown): 'owner' | 'admin' | 'member' | 'guest' {
  if (value === 'owner' || value === 'admin' || value === 'member' || value === 'guest') {
    return value
  }
  return 'member'
}

/** Normalizes a stored optimistic revision. */
function normalizeRevision(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0
}

/** Normalizes a stored timestamp without propagating malformed values. */
function normalizeTimestamp(value: unknown, fallback: string): string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
    ? value
    : fallback
}

/**
 * Replaces retained top-level member identity fields in one control-plane payload.
 *
 * @param payload - Serialized tenant control-plane value.
 * @param operation - Closure operation that scopes deterministic aliases.
 * @param pseudonymKey - Stable validated HMAC key.
 * @returns Original or anonymized serialized payload.
 */
function anonymizeTenantAdministrationPayload(
  payload: string,
  operation: TenantOperation,
  pseudonymKey: string,
): string {
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    throw new TenantAdministrationError(
      503,
      'TenantAdministrationPayloadInvalid',
      'Tenant administration payload is invalid during anonymization.',
    )
  }
  if (!isRecord(value)) {
    throw new TenantAdministrationError(
      503,
      'TenantAdministrationPayloadInvalid',
      'Tenant administration payload is invalid during anonymization.',
    )
  }
  if (value.operationId === operation.operationId) {
    return payload
  }
  let changed = false
  const anonymized = Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    if (
      (key === 'ownerMemberKey' || key === 'requestedBy' || key === 'updatedBy') &&
      typeof entry === 'string' &&
      isPersonalMemberIdentity(entry)
    ) {
      changed = true
      return [
        key,
        createTenantDeletedMemberAlias(
          operation.workspaceId,
          operation.operationId,
          entry,
          pseudonymKey,
        ),
      ]
    }
    return [key, entry]
  }))
  return changed ? JSON.stringify(anonymized) : payload
}

/** Returns whether one actor field contains a user identity rather than a service identity. */
function isPersonalMemberIdentity(value: string): boolean {
  return !/^(?:executor:|meter:|system:)/u.test(value)
}

/**
 * Reads one evidence digest only when all immutable attempt metadata matches.
 *
 * @param value - Candidate tenant-administration evidence item.
 * @param job - Exact tenant, operation, and step scope.
 * @param recordKey - Revision-scoped evidence record key.
 * @param operationRevision - Operation revision held by this attempt.
 * @returns Validated content digest, or undefined for corrupt state.
 */
function readEvidenceDigest(
  value: unknown,
  job: TenantOperationExecutionJob,
  recordKey: string,
  operationRevision: number,
): string | undefined {
  if (
    !isRecord(value) ||
    value.workspaceId !== job.workspaceId ||
    value.recordKey !== recordKey ||
    value.kind !== 'operation-evidence' ||
    value.operationId !== job.operationId ||
    value.operationRevision !== operationRevision ||
    value.step !== job.step ||
    typeof value.evidenceDigest !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.evidenceDigest)
  ) {
    return undefined
  }
  return value.evidenceDigest
}

/** Returns true for one AWS error name without exposing its message. */
function isAwsNamedError(error: unknown, name: string): boolean {
  return isRecord(error) && error.name === name
}

/** Returns true for a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Tells whether verification pages a shared analytics prefix and compares its objects to a
 * boundary instead of requiring it to be empty.
 *
 * @param namespace - File namespace.
 * @returns True for the shared delivery errors and query results.
 */
function isPagedSharedNamespace(namespace: TenantFileNamespace): boolean {
  return namespace.queryResultRole === 'results' || namespace.verifiedAfterQuiescence === true
}

/** Tables of the agent telemetry analytics store, each under its own prefix (ADR 0118). */
const AGENT_ANALYTICS_TABLE_PREFIXES = ['events', 'runs', 'work-items'] as const

/**
 * Lists a Workspace's namespaces in the agent telemetry analytics bucket: one prefix per table,
 * partitioned by the SHA-256 of the Workspace ID, and the shared prefixes of failed deliveries and
 * Athena query results, which closure deletes but never exports.
 *
 * @param bucketName - Analytics bucket, when the deployment has it.
 * @param workspaceId - Workspace ID.
 * @returns Namespaces, or none without the bucket.
 */
function agentAnalyticsNamespaces(bucketName: string | undefined, workspaceId: string): TenantFileNamespace[] {
  if (bucketName === undefined) return []
  const workspaceKey = createHash('sha256').update(workspaceId).digest('hex')
  return [
    ...AGENT_ANALYTICS_TABLE_PREFIXES.map((table) => ({
      id: `agent-analytics-${table}`,
      bucketName,
      prefix: `agent-analytics/${table}/workspace_key=${workspaceKey}/`,
      exportDirectory: `agent-analytics/${table}`,
      queryResultRole: 'queried' as const,
    })),
    {
      // Firehose writes records it could not convert here without a Workspace partition, so the
      // objects can hold any Workspace's rows. Closure deletes them all and never exports them.
      id: 'agent-analytics-errors',
      bucketName,
      prefix: 'agent-analytics-errors/',
      exportDirectory: 'agent-analytics-errors',
      skippedByExport: true,
      verifiedAfterQuiescence: true,
    },
    {
      // Athena writes each query's result under one shared prefix, so a result can copy any
      // Workspace's rows. Closure deletes them all and never exports them.
      id: 'agent-analytics-query-results',
      bucketName,
      prefix: 'athena-results/',
      exportDirectory: 'agent-analytics-query-results',
      skippedByExport: true,
      // A query that read the Workspace's rows before their deletion can finish and write its
      // result later, so deletion waits until the query-result boundary before it deletes this prefix.
      queryResultRole: 'results',
    },
  ]
}
