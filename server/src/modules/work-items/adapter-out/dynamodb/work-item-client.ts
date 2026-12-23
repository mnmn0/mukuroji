import {
  loadServerConfig,
} from '../../../../infrastructure/config/server-config'
import {
  createDynamoDbClient as createConfiguredDynamoDbClient,
  createPlanningRevisionFenceWriterDynamoDbDocumentClient,
  shouldBootstrapLocalDynamoDb as shouldBootstrapConfiguredLocalDynamoDb,
} from '../../../../infrastructure/aws/dynamodb-client'
import {
  createAuditFieldChanges,
  createMutationAuditEventPut,
  ensureLocalAuditEventsTable,
  getConfiguredAuditRetentionDays,
  getConfiguredAuditTableName,
} from '../../../audit'
import type {
  MutationAuditContext,
} from '../../../audit'
import {
  normalizeCognitoUserId,
} from '../../../authentication'
import {
  PUBLIC_API_MAX_PAGE_SIZE,
} from '../../../developer-platform'
import type {
  IdempotencyCompletionTransactWrite,
} from '../../../developer-platform'
import {
  createDirectoryProjectId,
  createOrgStructureKey,
  normalizeProjectMemberKey,
  ORG_STRUCTURE_ENTRY_TYPE,
  ProjectDataError,
} from '../../../directory'
import {
  createRequestRequesterNotificationTransactItems,
  createRequestSubmissionEventProjection,
  type RequestRequesterNotificationKind,
} from '../../../request-intake'
import {
  isCanonicalWorkItemArchiveWindow,
  isCanonicalWorkItemRecord,
} from '../../canonical-work-item'
import { isStoredContributorAssignmentList } from '../../domain/contributor-assignments'
import { isStoredAcceptanceCriterionList } from '../../domain/acceptance-criteria'
import {
  WORK_ITEM_CUSTOMER_COMPLETION_PREPARATION_INDEX_NAME,
  WORK_ITEM_NOTIFICATION_DUE_INDEX_NAME,
  WORK_ITEM_TEAM_STARTED_INDEX_NAME,
  createWorkItemNotificationScheduleAttributes,
  createWorkItemNotificationScheduleUpdate,
} from '../../work-item-notification-schedule-index'
import {
  createWorkItemMemberIndexPartitionKey,
  createWorkItemMemberIndexTransactItems,
  isWorkItemMemberIndexRecord,
  type WorkItemMemberIndexReference,
} from '../../work-item-member-index'
import { createResourceId } from '../../domain/resource-id'
import {
  WORK_ITEM_ACTUAL_DATE_FIELDS,
  WorkItemActualDateError,
  applyWorkItemStatusTransitionToActualDates,
  correctWorkItemActualDates,
  type WorkItemActualDateCorrection,
  type WorkItemActualDates,
} from '../../domain/actual-dates'
import {
  allocateWorkItemKey,
  createWorkItemKeyReservationPut,
  changeTeamWorkItemKeyPrefix,
  listWorkItemKeyPrefixes,
  readTeamWorkItemKeyPrefixState,
  readWorkItemKeyLocation,
  type ChangeTeamWorkItemKeyPrefixInput,
  type TeamWorkItemKeyPrefixState,
  type WorkItemKeyLocation,
  type WorkItemKeyPrefixAssignment,
} from './work-item-key-registry'
import {
  deriveWorkItemScheduleDueDate,
  normalizeWorkItemSchedule,
  workItemScheduleInstantToLocalDate,
  WorkItemScheduleError,
} from '../../domain/work-item-schedule'
import {
  WORK_ITEM_SCHEDULE_CASCADE_LIMIT,
} from '../../domain/work-item-schedule-dependencies'
import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb'
import type {
  TableDescription,
} from '@aws-sdk/client-dynamodb'
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import type {
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  createSearchWorkItemTypeKey,
  deriveApiTextChangeWorkItemOrigin,
  deriveConnectorSyncWorkItemOrigin,
  crossesWorkItemBaselineSlipThreshold,
  DEFAULT_WORK_ITEM_TYPE_ID,
  deriveWorkItemBaselineSlipChange,
  WORK_ITEM_BASELINE_SLIP_NOTIFICATION_DAYS,
  createDefaultWorkItemHierarchyRank,
  isCanonicalWorkItemKey,
  isWorkItemEffortMinutes,
  isWorkItemProgressPercent,
  parseWorkItemKey,
  readSearchWorkItemTypeKey,
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  WORK_ITEM_SCHEMA_VERSION,
  WORK_ITEM_TITLE_MAX_LENGTH,
  createNotificationMessage,
  formatNotificationMessage,
  type NotificationMessage,
  type ParsedWorkItemKey,
} from '@mukuroji/contracts'
import { PLANNING_STORAGE_SCHEMA_VERSION } from '../../../planning'
import type {
  CanonicalWorkItem,
  ConfirmedWorkItemSchedule,
  CustomFieldValue,
  CustomerImpactSignal,
  RequestSubmissionEvent,
  ResolvedWorkItemConfiguration,
  TriageEntry,
  TriageEntryEvent,
  WorkflowStatusCategory,
  WorkItemPriority,
  WorkItemAcceptanceCriterion,
  WorkItemCompletionGateOverrideRecord,
  WorkItemContributorAssignment,
  WorkItemRelation,
  WorkItemSchedule,
  WorkItemTriageContextEventSnapshot,
  WorkItemBaselineSlipChange,
  WorkItemTriageContextSnapshot,
  ExternalWorkItemOrigin,
  WorkItemOrigin,
  WorkItemOriginReview,
} from '@mukuroji/contracts'
import type { ActiveProjectScheduleBaseline } from '../../application/use-cases/project-schedule-baseline'
import { DynamoDbProjectScheduleBaselineStore } from './schedule-baseline-store'

/** Physical Planning META key that serializes canonical Work Item projections. */
const PLANNING_META_RECORD_KEY = 'META'

/**
 * Rows one hierarchy read may evaluate for each Work Item it may return, so archived rows cannot
 * make the read unbounded.
 */
const TEAM_HIERARCHY_EVALUATED_ROWS_PER_ITEM = 10

/** Keys tried for a new Work Item before giving up on IDs taken by older title-based IDs. */
const CREATED_WORK_ITEM_ID_ATTEMPT_LIMIT = 5

/**
 * Creates the Planning META update shared by canonical Work Item mutations.
 *
 * The Planning revision is also the bounded source-version fence for roll-ups. Updating it
 * in the same transaction as every canonical Work Item mutation lets a Planning publish use
 * one condition instead of one condition per source Work Item. `sourceRevisionCount` counts
 * these advances so Planning edits that do not depend on Work Items can tell them apart from
 * Planning changes and are not rejected by them.
 *
 * @param planningTableName - Optional Planning table configured for the runtime.
 * @param workspaceId - Workspace whose canonical Work Item projection changes.
 * @param updatedAt - Mutation timestamp written to Planning META.
 * @returns A transaction update, or undefined when Planning storage is not configured.
 */
function createPlanningRevisionIncrementTransactionItem(
  planningTableName: string | undefined,
  workspaceId: string,
  updatedAt: string,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] | undefined {
  if (!planningTableName) return undefined
  return {
    Update: {
      TableName: planningTableName,
      Key: { workspaceId: `FENCE#${workspaceId}`, recordKey: PLANNING_META_RECORD_KEY },
      UpdateExpression:
        'SET #entryType = if_not_exists(#entryType, :entryType), ' +
        '#schemaVersion = if_not_exists(#schemaVersion, :schemaVersion), ' +
        '#updatedAt = :updatedAt ADD #revision :increment, #sourceRevisionCount :increment',
      ConditionExpression:
        '(attribute_not_exists(#entryType) AND ' +
        'attribute_not_exists(#schemaVersion) AND attribute_not_exists(#revision)) OR (' +
        '#entryType = :entryType AND #schemaVersion = :schemaVersion AND ' +
        'attribute_exists(#revision))',
      ExpressionAttributeNames: {
        '#entryType': 'entryType',
        '#schemaVersion': 'schemaVersion',
        '#updatedAt': 'updatedAt',
        '#revision': 'revision',
        '#sourceRevisionCount': 'sourceRevisionCount',
      },
      ExpressionAttributeValues: {
        ':entryType': 'planning-meta',
        ':schemaVersion': PLANNING_STORAGE_SCHEMA_VERSION,
        ':updatedAt': updatedAt,
        ':increment': 1,
      },
    },
  }
}

/**
 * Adds a Planning authorization fence to the Planning revision increment of the same transaction.
 *
 * DynamoDB allows one operation per item in a transaction, so the fence cannot stay a separate
 * ConditionCheck on the row that the increment updates. Both conditions must hold for the write.
 *
 * @param increment - Planning revision increment, when Planning is configured.
 * @param fence - Planning fence observed during authorization, if any.
 * @returns The increment, guarded by the fence when one is given.
 */
function withPlanningFenceCondition(
  increment: NonNullable<TransactWriteCommandInput['TransactItems']>[number] | undefined,
  fence: WorkItemAuthorizationConditionEntry | undefined,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] | undefined {
  const update = increment?.Update
  const check = fence?.transactWriteItem.ConditionCheck
  if (!update || !check) return increment
  return {
    Update: {
      ...update,
      ConditionExpression: `(${update.ConditionExpression}) AND (${check.ConditionExpression})`,
      ExpressionAttributeNames: { ...update.ExpressionAttributeNames, ...check.ExpressionAttributeNames },
      ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ...check.ExpressionAttributeValues },
    },
  }
}

/**
 * Takes the Planning fence out of the authorization checks of a transaction that also increments
 * the Planning revision, so that it can join the increment through {@link withPlanningFenceCondition}.
 *
 * @param entries - Named authorization checks of the transaction.
 * @param planningTableName - Planning table the increment writes, when Planning is configured.
 * @returns The Planning fence on that table, if any, and the remaining checks.
 */
function separatePlanningFenceEntry(
  entries: readonly WorkItemAuthorizationConditionEntry[],
  planningTableName: string | undefined,
): { planningFenceEntry?: WorkItemAuthorizationConditionEntry; otherEntries: WorkItemAuthorizationConditionEntry[] } {
  const planningFenceEntry = planningTableName
    ? entries.find((entry) =>
      entry.kind === 'planning' && entry.transactWriteItem.ConditionCheck?.TableName === planningTableName)
    : undefined
  return {
    ...(planningFenceEntry ? { planningFenceEntry } : {}),
    otherEntries: entries.filter((entry) => entry !== planningFenceEntry),
  }
}

/** Authorization generations observed before a canonical Work Item mutation. */
export type WorkItemAuthorizationSnapshot = {
  /** Owning Workspace identifier. */
  workspaceId: string
  /** Authenticated Workspace member key. */
  memberKey: string
  /** Workspace membership version observed during authorization. */
  workspaceMemberVersion: number
  /** Planning authorization revision observed during authorization. */
  planningRevision: number
  /** Enterprise Identity control revision observed during authorization. */
  enterpriseControlRevision?: number
  /** OrgUnit structure revision that expanded the caller's OrgUnit scopes (ADR 0097). */
  orgStructureRevision?: number
}

/** Result of measuring one Work Item change against its Project's active schedule baseline. */
type WorkItemBaselineSlipRead = {
  /** Slip to record on the audit event, when the change moved the item further behind. */
  slip?: WorkItemBaselineSlipChange
  /** Check that the active baseline the slip was measured against is unchanged at commit. */
  fence?: {
    /** Team and Project the check guards, so one transaction adds it once. */
    key: string
    /** ConditionCheck on the active baseline row. */
    transactWriteItem: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
  }
}

/**
 * Creates the error reported when a Project's active baseline changed while a Work Item edit was
 * measured against it.
 *
 * @returns Retryable conflict error.
 */
function createScheduleBaselineChangedConflictError() {
  return new ProjectDataError(
    409,
    'ScheduleBaselineChanged',
    'The Project schedule baseline changed during the update. Reload and try again.',
  )
}

/** Source-of-truth row converted only inside the DynamoDB adapter. */
type WorkItemAuthorizationGenerationGuard = {
  /** Stable semantic purpose used to classify transaction cancellations safely. */
  kind: 'workspace-member' | 'planning' | 'enterprise-control' | 'org-structure'
  /** DynamoDB table containing the authorization row. */
  tableName: string
  /** Complete primary key of the authorization row. */
  key: Readonly<Record<string, string | undefined>>
  /** Attribute containing the monotonic authorization generation. */
  generationAttribute: string
  /** Generation observed while authorizing the operation. */
  expectedGeneration: string | number
  /** Allows an absent row when the expected generation is zero. */
  allowMissingWhenExpectedZero?: boolean
  /** Additional scalar attributes that must remain unchanged. */
  requiredAttributes?: Readonly<Record<string, string | number | boolean>>
}

/**
 * Converts authorization generation guards into DynamoDB transaction checks.
 *
 * @param guards - Source-of-truth rows observed during authorization.
 * @returns Condition checks ready to prepend to a Work Item transaction.
 */
function createDynamoDbWorkItemAuthorizationConditionChecks(
  guards: readonly WorkItemAuthorizationGenerationGuard[],
): NonNullable<TransactWriteCommandInput['TransactItems']> {
  return guards.map((guard) => {
    const expectedAttributes = {
      [guard.generationAttribute]: guard.expectedGeneration,
      ...guard.requiredAttributes,
    }
    const entries = Object.entries(expectedAttributes)
      .sort(([left], [right]) => left.localeCompare(right))
    const expressionAttributeNames = Object.fromEntries(
      entries.map(([attribute], index) => [`#authorization${index}`, attribute]),
    )
    const expressionAttributeValues = Object.fromEntries(
      entries.map(([, value], index) => [`:authorization${index}`, value]),
    )
    const expectedExpression = entries
      .map((_, index) => `#authorization${index} = :authorization${index}`)
      .join(' AND ')
    const missingKeyAttribute = Object.keys(guard.key).sort()[0]
    if (guard.allowMissingWhenExpectedZero && missingKeyAttribute) {
      expressionAttributeNames['#authorizationKey'] = missingKeyAttribute
    }
    return {
      ConditionCheck: {
        TableName: guard.tableName,
        Key: { ...guard.key },
        ConditionExpression: guard.allowMissingWhenExpectedZero
          ? `(attribute_not_exists(#authorizationKey) OR (${expectedExpression}))`
          : expectedExpression,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
      },
    }
  })
}

/**
 * Creates physical authorization checks from an application-level snapshot.
 *
 * @param snapshot - Authorization generations observed by the application layer.
 * @returns DynamoDB condition checks for the canonical mutation transaction.
 */
export function createAuthorizationSnapshotConditionChecks(
  snapshot: WorkItemAuthorizationSnapshot | undefined,
): NonNullable<TransactWriteCommandInput['TransactItems']> {
  return createAuthorizationSnapshotConditionEntries(snapshot)
    .map((entry) => entry.transactWriteItem)
}

/**
 * Creates the app-owned Planning META fence used by Automation schedule updates.
 *
 * @param workspaceId - Workspace whose Planning state was checked.
 * @param fence - Exact Planning revision observed before the mutation.
 * @returns A single Planning META condition check, or no check when absent.
 */
function createPlanningRevisionFenceConditionEntries(
  workspaceId: string,
  fence: UpdateTeamIssueRequestBody['planningRevisionFence'],
): WorkItemAuthorizationConditionEntry[] {
  if (!fence) return []
  if (!Number.isSafeInteger(fence.expectedRevision) || fence.expectedRevision < 0) {
    throw new ProjectDataError(
      500,
      'InvalidWorkItemAuthorizationFence',
      'Planning revision fence is invalid.',
    )
  }
  const environment = loadServerConfig().environment
  const guard: WorkItemAuthorizationGenerationGuard = {
    kind: 'planning',
    tableName: environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
    key: {
      workspaceId: `FENCE#${workspaceId}`,
      recordKey: 'META',
    },
    generationAttribute: 'revision',
    expectedGeneration: fence.expectedRevision,
    requiredAttributes: {
      entryType: 'planning-meta',
      schemaVersion: PLANNING_STORAGE_SCHEMA_VERSION,
    },
    ...(fence.expectedRevision === 0
      ? { allowMissingWhenExpectedZero: true }
      : {}),
  }
  const [transactWriteItem] = createDynamoDbWorkItemAuthorizationConditionChecks([guard])
  return transactWriteItem
    ? [{ kind: guard.kind, transactWriteItem }]
    : []
}

/** One named authorization check in a canonical Work Item transaction. */
type WorkItemAuthorizationConditionEntry = {
  /** Authorization source guarded by this transaction item. */
  kind: WorkItemAuthorizationGenerationGuard['kind']
  /** DynamoDB condition check for the source-of-truth authorization row. */
  transactWriteItem: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
}

/**
 * Creates named physical authorization checks from an application-level snapshot.
 *
 * @param snapshot - Authorization generations observed by the application layer.
 * @returns Ordered checks whose semantic kinds remain available for error classification.
 */
function createAuthorizationSnapshotConditionEntries(
  snapshot: WorkItemAuthorizationSnapshot | undefined,
): WorkItemAuthorizationConditionEntry[] {
  if (!snapshot) return []
  const environment = loadServerConfig().environment
  const enterpriseTableName = environment.ENTERPRISE_IDENTITY_TABLE_NAME?.trim()
  const guards: WorkItemAuthorizationGenerationGuard[] = [
    {
      kind: 'workspace-member',
      tableName:
        environment.WORKSPACE_ACCESS_TABLE_NAME ??
        'mukuroji-workspace-access-local',
      key: {
        workspaceId: snapshot.workspaceId,
        recordKey: `MEMBER#${normalizeProjectMemberKey(snapshot.memberKey)}`,
      },
      generationAttribute: 'version',
      expectedGeneration: snapshot.workspaceMemberVersion,
      requiredAttributes: {
        entryType: 'workspace-member',
        status: 'active',
      },
    },
    {
      kind: 'planning',
      tableName: environment.PLANNING_TABLE_NAME ?? 'mukuroji-planning-local',
      key: {
        workspaceId: `FENCE#${snapshot.workspaceId}`,
        recordKey: 'META',
      },
      generationAttribute: 'revision',
      expectedGeneration: snapshot.planningRevision,
      requiredAttributes: {
        entryType: 'planning-meta',
        schemaVersion: PLANNING_STORAGE_SCHEMA_VERSION,
      },
      ...(snapshot.planningRevision === 0
        ? { allowMissingWhenExpectedZero: true }
        : {}),
    },
    ...(enterpriseTableName &&
        snapshot.enterpriseControlRevision !== undefined &&
        Number.isSafeInteger(snapshot.enterpriseControlRevision) &&
        snapshot.enterpriseControlRevision >= 0
      ? [{
          kind: 'enterprise-control',
          tableName: enterpriseTableName,
          key: {
            scopeKey: `WORKSPACE#${snapshot.workspaceId}`,
            recordKey: 'CONTROL',
          },
          generationAttribute: 'controlRevision',
          expectedGeneration: snapshot.enterpriseControlRevision,
          requiredAttributes: {
            entryType: 'enterprise-identity-control',
          },
          ...(snapshot.enterpriseControlRevision === 0
            ? { allowMissingWhenExpectedZero: true }
            : {}),
        } satisfies WorkItemAuthorizationGenerationGuard]
      : []),
    ...(snapshot.orgStructureRevision !== undefined &&
        Number.isSafeInteger(snapshot.orgStructureRevision) &&
        snapshot.orgStructureRevision >= 0
      ? [{
          kind: 'org-structure',
          tableName: environment.PROJECT_DIRECTORY_TABLE_NAME ?? 'mukuroji-project-directory-local',
          key: createOrgStructureKey(snapshot.workspaceId),
          generationAttribute: 'revision',
          expectedGeneration: snapshot.orgStructureRevision,
          requiredAttributes: { entryType: ORG_STRUCTURE_ENTRY_TYPE },
          ...(snapshot.orgStructureRevision === 0
            ? { allowMissingWhenExpectedZero: true }
            : {}),
        } satisfies WorkItemAuthorizationGenerationGuard]
      : []),
  ]
  const transactWriteItems = createDynamoDbWorkItemAuthorizationConditionChecks(guards)
  return guards.flatMap((guard, index) => {
    const transactWriteItem = transactWriteItems[index]
    return transactWriteItem
      ? [{ kind: guard.kind, transactWriteItem }]
      : []
  })
}

/**
 * Names caller-provided authorization checks so transaction failures remain classifiable.
 *
 * @param checks - Existing authorization checks supplied by a trusted application caller.
 * @returns Named authorization entries preserving their transaction order.
 */
function createCallerAuthorizationConditionEntries(
  checks: NonNullable<TransactWriteCommandInput['TransactItems']> | undefined,
): WorkItemAuthorizationConditionEntry[] {
  return (checks ?? []).map((transactWriteItem) => ({
    kind: 'workspace-member',
    transactWriteItem,
  }))
}

/**
 * Combines caller authorization checks with the adapter-built fences, one check per row.
 *
 * DynamoDB rejects a transaction that names one item twice. That happens when the actor
 * adds themselves as a contributor while an authorization snapshot already fences their
 * membership row. The snapshot check wins: it pins the membership version observed at
 * authorization, so a membership change after that still fails the write. Because every
 * membership change bumps the version, pinning it also keeps the status and role that
 * the caller's check validated at that version.
 *
 * @param callerEntries - Checks supplied by the application caller, in transaction order.
 * @param fenceEntries - Snapshot and Planning fences built by the adapter, in transaction order.
 * @returns Caller checks for rows no fence covers, followed by every fence.
 */
function mergeAuthorizationConditionEntries(
  callerEntries: readonly WorkItemAuthorizationConditionEntry[],
  fenceEntries: readonly WorkItemAuthorizationConditionEntry[],
): WorkItemAuthorizationConditionEntry[] {
  const seen = new Set(fenceEntries.flatMap((entry) => {
    const key = readConditionCheckRowKey(entry)
    return key === undefined ? [] : [key]
  }))
  const keptCallerEntries = callerEntries.filter((entry) => {
    const key = readConditionCheckRowKey(entry)
    if (key === undefined) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return [...keptCallerEntries, ...fenceEntries]
}

/**
 * Identifies the row a ConditionCheck guards.
 *
 * @param entry - Named authorization check.
 * @returns A stable table-and-key string, or undefined when the item is not a keyed ConditionCheck.
 */
function readConditionCheckRowKey(entry: WorkItemAuthorizationConditionEntry): string | undefined {
  const condition = entry.transactWriteItem.ConditionCheck
  if (!condition?.TableName || !condition.Key) return undefined
  return JSON.stringify([condition.TableName, condition.Key])
}

/**
 * Raises a stable domain error for a failed named authorization transaction check.
 *
 * @param error - DynamoDB transaction failure candidate.
 * @param startIndex - Index of the first authorization check in the transaction.
 * @param entries - Ordered named authorization checks included in the transaction.
 */
function throwAuthorizationConditionFailureIfPresent(
  error: unknown,
  startIndex: number,
  entries: readonly WorkItemAuthorizationConditionEntry[],
): void {
  const failureKinds = new Set(entries.flatMap((entry, index) =>
    isTransactionConditionalFailureAt(error, startIndex + index)
      ? [entry.kind]
      : []
  ))
  if (
    failureKinds.has('workspace-member') ||
    failureKinds.has('enterprise-control') ||
    failureKinds.has('org-structure')
  ) {
    throw createWorkItemAuthorizationChangedError()
  }
  if (failureKinds.has('planning')) {
    throw new ProjectDataError(
      409,
      'PlanningRevisionConflict',
      'Planning changed. Reload and try again.',
    )
  }
}

/**
 * チーム所有 Issue の活動種別です。
 */
type TeamIssueActivityType =
  | 'created'
  | 'updated'
  | 'commented'
  | 'triage-context-merged'

/**
 * Team Issue item persisted in DynamoDB.
 */
type TeamIssueItem = {
  /**
   * canonical Work Item contract の schema version です。
   */
  schemaVersion: typeof WORK_ITEM_SCHEMA_VERSION
  /**
   * optimistic concurrency に使う単調増加 revision です。
   */
  revision: number
  /**
   * Workflow / custom-field 拡張値の schema version です。
   */
  workflowSchemaVersion: typeof WORK_ITEM_CONFIGURATION_SCHEMA_VERSION
  /**
   * ユーザーごとの directory partition key です。
   */
  directoryId: string
  /**
   * Issue 一覧 query に使う directory/team 複合 partition key です。
   */
  directoryTeamId: string
  /**
   * アサイン先 project 一覧 query に使う directory/project 複合 key です。
   */
  directoryProjectId?: string
  /**
   * Issue 所有元チーム ID です。
   */
  teamId: string
  /**
   * 遂行先 project ID です。未アサイン Issue では未設定です。
   */
  assignedProjectId?: string
  /**
   * チーム内の Issue ID です。
   */
  issueId: string
  /** Immutable Workspace-unique key such as `ABC-123`; absent on Work Items created before keys. */
  key?: string
  /**
   * 冪等作成時に payload 一致を検証する digest です。
   */
  importRequestDigest?: string
  /**
   * チーム内の表示順です。
   */
  sortOrder: number
  /** Sibling order rank under the parent; absent until the Work Item is reordered. */
  hierarchyRank?: string
  /**
   * Issue タイトルです。
   */
  title: string
  /**
   * Issue 詳細説明です。
   */
  description?: string
  /**
   * Cognito user を参照する担当者 ID です。
   */
  assigneeUserId: string
  /** Contributors carrying out the work, separate from the accountable owner; absent when none. */
  contributorAssignments?: WorkItemContributorAssignment[]
  /** Acceptance criteria; absent when none. */
  acceptanceCriteria?: WorkItemAcceptanceCriterion[]
  /** Recorded remaining effort in minutes; absent until recorded. */
  remainingEffortMinutes?: number
  /** Manually recorded progress percentage; absent until recorded. */
  progressPercent?: number
  /**
   * Issue 作成者の Workspace member key です。
   */
  creatorMemberKey: string
  /** Request intake から作成された場合の source submission ID です。 */
  sourceRequestId?: string
  /** Member who sent the source request, kept to tell them when the Work Item is completed. */
  sourceRequester?: WorkItemSourceRequester
  /** Team Triage から作成された場合の source Entry ID です。 */
  sourceTriageEntryId?: string
  /** Origin of text written outside the Workspace; absent when a member wrote it. */
  origin?: ExternalWorkItemOrigin
  /** Relation Graph から同期する search/backfill 用の派生 relation ID 一覧です。 */
  relationIds: string[]
  /**
   * 設定済み workflow 内の status ID です。
   */
  workflowStatusId: string
  /** Stable Work Item Type identifier. Legacy rows are read as the built-in type. */
  workItemTypeId?: string
  /**
   * 横断集計に使う workflow status category です。
   */
  statusCategory: WorkflowStatusCategory
  /**
   * Custom field ID ごとの型付き値です。
   */
  customFieldValues: Record<string, CustomFieldValue>
  /**
   * 期限日として表示する文字列です。
   */
  dueDate: string
  /** Canonical schedule shared by every Work Item planning surface. */
  schedule: WorkItemSchedule
  /** Priority of the Work Item. */
  priority: WorkItemPriority
  /** Priority value の直近変更時刻です。 */
  priorityUpdatedAt?: string
  /** Derived due date の直近変更時刻です。 */
  dueDateUpdatedAt?: string
  /** Local date when the Work Item first entered the started or completed category. */
  actualStartDate?: string
  /** Local date of the latest effective completion; present only while completed. */
  actualEndDate?: string
  /** Time the item last returned to open work from completed, canceled, or archived. */
  reopenedAt?: string
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
  /**
   * 更新日時の ISO 8601 timestamp です。
   */
  updatedAt: string
  /** Reversible archive を適用した ISO 8601 timestamp です。 */
  archivedAt?: string
  /** Archive mutation を実行した Workspace member key です。 */
  archivedBy?: string
  /** Durable marker timestamp for Customer completion notification preparation. */
  customerCompletionPreparationAt?: string
  /** Work Item revision captured by the Customer completion preparation marker. */
  customerCompletionPreparationRevision?: number
  /** Stable shard of the notification schedule indexes. */
  notificationScheduleShard?: string
  /** Due-index sort key; present only while the notification schedule must evaluate the row. */
  notificationDueKey?: string
}

/**
 * DynamoDB に保存する team issue event item です。
 */
type TeamIssueEventItem = {
  /**
   * Issue event 一覧 query に使う directory/team/issue 複合 partition key です。
   */
  directoryTeamIssueId: string
  /**
   * event ID です。
   */
  eventId: string
  /**
   * ユーザーごとの directory partition key です。
   */
  directoryId: string
  /**
   * Issue 所有元チーム ID です。
   */
  teamId: string
  /**
   * チーム内の Issue ID です。
   */
  issueId: string
  /**
   * event 種別です。
   */
  eventType: TeamIssueActivityType
  /**
   * event を起こした actor user key です。
   */
  actorUserId: string
  /**
   * コメント本文です。comment event のみ設定します。
   */
  body?: string
  /** Permission-safe source provenance retained by a duplicate Triage merge event. */
  triageContextSnapshot?: WorkItemTriageContextSnapshot
  /**
   * 活動履歴に表示する概要です。
   */
  summary: string
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
}

/**
 * チーム Issue 一覧と詳細で表示する Issue 行です。
 */
export type TeamIssueResponseItem = CanonicalWorkItem & {
  /**
   * チーム内の Issue ID です。
   */
  id: string
  /**
   * Issue 所有元チーム ID です。
   */
  teamId: string
  /**
   * 遂行先 project ID です。未アサイン Issue では未設定です。
   */
  assignedProjectId?: string
  /**
   * Issue 作成者の Workspace member key です。
   */
  creatorMemberKey: string
}

/** One Work Item read for the Team hierarchy read model. */
export type TeamWorkItemHierarchyEntry = {
  /** Canonical Work Item. */
  issue: TeamIssueResponseItem
  /** Stored rank, or the rank derived from the Team creation order when none is stored. */
  hierarchyRank: string
}

/** Work Item 一覧 client の読み込み量を制御します。 */
export type WorkItemListReadOptions = {
  /** DynamoDB から読み込む最大 item 数です。 */
  limit?: number
  /** Base table から強整合 read するかどうかです。 */
  consistentRead?: boolean
  /** Archive 済み Work Item を内部管理 read に含めます。 */
  includeArchived?: boolean
  /** Stable Work Item Type filter. */
  workItemTypeId?: string
  /**
   * Resumes a strongly consistent base-table read after this Work Item ID.
   *
   * Only valid with `consistentRead`, because the base table is ordered by Work Item ID.
   */
  startAfterIssueId?: string
  /**
   * Makes `limit` bound the rows DynamoDB evaluates instead of the rows returned.
   *
   * Archived or other-type rows dropped by the filters still count, so a partition full of
   * filtered rows cannot turn one read into a full partition scan. The response reports
   * `evaluatedCount` and continues after the last evaluated row. Only valid with
   * `consistentRead` and a finite `limit`.
   */
  limitEvaluatedRows?: boolean
}

/** Read options of one page of a Team's started Work Item IDs. */
export type StartedWorkItemPageReadOptions = {
  /** Most rows the index Query reads, from 1 to 100. */
  limit: number
  /** Opaque cursor of the previous page, bound to the Team. */
  cursor?: string
}

/** One page of a Team's started Work Item IDs. */
export type StartedWorkItemIdPage = {
  /** Work Item IDs, most recently updated first. */
  workItemIds: string[]
  /** Opaque cursor of the next page; absent once the index has no more rows. */
  nextCursor?: string
}

/** Public Work Item の DynamoDB-backed bounded page read options です。 */
export type PublicWorkItemPageReadOptions = {
  /** DynamoDB が一度の Query で評価する最大 item 数です。 */
  limit: number
  /** 前 page の LastEvaluatedKey を表す opaque cursor です。 */
  cursor?: string
  /** 指定 Project に割り当てられた Work Item だけを返します。 */
  assignedProjectId?: string
  /** 指定 assignee の Work Item だけを返します。 */
  assigneeUserId?: string
  /** 指定 workflow status の Work Item だけを返します。 */
  workflowStatusId?: string
  /** 指定 Work Item Type の Work Item だけを返します。 */
  workItemTypeId?: string
  /** この timestamp より新しく更新された Work Item だけを返します。 */
  updatedAfter?: string
  /** Current RBAC で参照できる assigned Project IDs です。 */
  accessibleProjectIds?: readonly string[]
}

/**
 * Where a Team or Project page resumes in a sort-order index.
 *
 * A position never names a Work Item the page did not return, so a continuation cannot reveal
 * a filtered or unreadable Work Item. The adapter rebuilds the DynamoDB key with the caller's
 * own directory, so a position cannot reach another Workspace.
 */
export type SortedWorkItemPagePosition =
  | {
      /** Resumes right after a Work Item the previous page returned. */
      kind: 'after-item'
      /** Sort-order index key of that Work Item. */
      sortOrder: number
      /** Team that owns that Work Item. */
      teamId: string
      /** Team-local ID of that Work Item. */
      issueId: string
    }
  | {
      /** Resumes after every row whose sort order is at most `sortOrder`. */
      kind: 'after-sort-order'
      /** Largest sort-order key the previous page fully evaluated. */
      sortOrder: number
    }

/** Bounded read options of one Team or Project Work Item page in sort order. */
export type SortedWorkItemPageReadOptions = {
  /** Largest number of Work Items the page returns. */
  limit: number
  /**
   * Rows DynamoDB evaluates before the page stops early, including rows the filters drop.
   *
   * Up to 100 rows of it (at most half) are reserved: when the rest of the bound ends on a
   * dropped row, the read finishes the rows that share its sort order within the reserve, so
   * the next page can resume without naming the dropped row.
   */
  maxEvaluatedRows: number
  /** Where to resume. Omit for the first page. */
  startAfter?: SortedWorkItemPagePosition
  /** Whether archived Work Items are returned. */
  includeArchived?: boolean
  /** Stable Work Item Type filter. */
  workItemTypeId?: string
  /** Drops Work Items the caller may not read. Dropped rows never become a resume position. */
  isReadable?: (issue: TeamIssueResponseItem) => boolean
}

/** One Team or Project Work Item page read in sort order. */
export type SortedWorkItemPage = {
  /** Work Items of the page, in sort order. */
  issues: TeamIssueResponseItem[]
  /** Where the next page starts. Absent once the index has no more rows. */
  nextPosition?: SortedWorkItemPagePosition
}

/** TeamIssueUpdatedAtIndex の page cursor payload です。 */
type PublicWorkItemPageCursor = {
  /** Cursor schema version です。 */
  version: 1
  /** Cursor を束縛する Team partition key です。 */
  directoryTeamId: string
  /** GSI sort key の更新 timestamp です。 */
  updatedAt: string
  /** Base table sort key の Work Item ID です。 */
  issueId: string
}

/**
 * チーム Issue 活動履歴レスポンスです。
 */
type TeamIssueActivityResponseItem = {
  /**
   * 活動履歴 ID です。
   */
  id: string
  /**
   * 活動種別です。
   */
  type: TeamIssueActivityType
  /**
   * actor user key です。
   */
  actorUserId: string
  /**
   * 活動概要です。
   */
  summary: string
  /**
   * 作成日時の ISO 8601 timestamp です。
   */
  createdAt: string
}

/**
 * チーム Issue 一覧 API が返す response body です。
 */
export type TeamIssuesResponse = {
  /**
   * 取得対象の team ID です。
   */
  teamId: string
  /**
   * チームに紐づく Issue 一覧です。
   */
  issues: TeamIssueResponseItem[]
  /**
   * Work Item ID to pass as `startAfterIssueId` when `limit` stopped a consistent read early.
   */
  nextStartAfterIssueId?: string
  /**
   * Rows DynamoDB evaluated, including filtered-out rows. Set only for `limitEvaluatedRows` reads.
   */
  evaluatedCount?: number
}

/**
 * プロジェクトにアサインされた Issue 一覧 API が返す response body です。
 */
export type ProjectIssuesResponse = {
  /**
   * 取得対象の project ID です。
   */
  projectId: string
  /**
   * プロジェクトにアサインされた Issue 一覧です。
   */
  issues: TeamIssueResponseItem[]
  /** Whether the caller may request Customer impact for this Project resource. */
  canReadCustomerImpact?: boolean
}

/**
 * チーム Issue 詳細 API が返す response body です。
 */
export type TeamIssueDetailResponse = {
  /**
   * Issue 本体です。
   */
  issue: TeamIssueResponseItem
  /**
   * Issue 活動履歴一覧です。
   */
  activity: TeamIssueActivityResponseItem[]
  /** De-identified duplicate-source context committed with this canonical Work Item. */
  triageContextSnapshots?: WorkItemTriageContextSnapshot[]
  /** Work Item に適用される解決済み workflow/custom field 定義です。 */
  resolvedConfiguration?: ResolvedWorkItemConfiguration
  /** Work Item から見た reciprocal relation 一覧です。 */
  relations?: WorkItemRelation[]
  /** Relation mutation の optimistic concurrency に使う graph revision です。 */
  relationGraphRevision?: number
  /** Customer Requests aggregated onto this Work Item. */
  customerImpact?: CustomerImpactSignal
}

/**
 * Client が Work Item 作成 API に送れる公開 field だけの request body です。
 */
export type PublicCreateTeamIssueRequestBody = {
  /**
   * Issue タイトルです。
   */
  title?: unknown
  /**
   * Issue 詳細説明です。
   */
  description?: unknown
  /**
   * 遂行先 project ID です。空文字または null で未アサインです。
   */
  assignedProjectId?: unknown
  /**
   * Cognito user を参照する担当者 ID です。
   */
  assigneeUserId?: unknown
  /** Contributor assignments already normalized by the API handler. */
  contributorAssignments?: unknown
  /**
   * Acceptance criteria. The API handler replaces client input with the normalized list (server
   * IDs included) before it reaches the adapter.
   */
  acceptanceCriteria?: unknown
  /** Explicit canonical schedule required for every new Work Item. */
  schedule: unknown
  /**
   * 優先度です。
   */
  priority?: unknown
  /**
   * 設定済み workflow 内の status ID です。
   */
  workflowStatusId?: unknown
  /** Stable Work Item Type identifier. */
  workItemTypeId?: unknown
  /**
   * Custom field ID ごとの型付き値です。
   */
  customFieldValues?: unknown
  /** Quick capture では required custom field の入力を後回しにします。 */
  quickCapture?: unknown
}

/**
 * 検証済みの設定値と内部 adapter 専用 field を含むチーム Issue 作成入力です。
 */
export type CreateTeamIssueRequestBody = PublicCreateTeamIssueRequestBody & {
  /** Internal automation create action が再配送間で固定する resource ID です。 */
  idempotencyResourceId?: unknown
  /** API handler が検証後に付与する workflow extension schema version です。 */
  workflowSchemaVersion?: unknown
  /** API handler が検証後に付与する workflow status category です。 */
  statusCategory?: unknown
  /** API handler が definition の同時変更を検出するために付与する ConditionCheck です。 */
  configurationConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>
  /** API handler が認可 snapshot の同時変更を検出するために付与する ConditionCheck です。 */
  authorizationConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>
  /** Application layer が認可時に読み込んだ source-of-truth generations です。 */
  authorizationSnapshot?: WorkItemAuthorizationSnapshot
  /**
   * Proves at commit time that the assigned Project still accepts new Work Items, so a Project
   * closed after the directory read cannot receive one.
   */
  newWorkItemProjectConditionCheck?: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
  /** Import worker または public API の冪等作成で固定する Work Item ID です。 */
  idempotentIssueId?: string
  /** 既存 row と同一 request か検証する SHA-256 digest です。 */
  idempotentRequestDigest?: string
  /**
   * External origin an import row carried over from another Team's export, stored without a check
   * because the importing credential cannot check text for a person (ADR 0148).
   */
  importedOrigin?: ExternalWorkItemOrigin
  /**
   * Reservation of the Document element the Work Item is made from, first, then the creator's
   * Document access guards (ADR 0151). A failed reservation is reported as
   * `DocumentWorkItemSourceConverted` so the caller can return the Work Item reserved first.
   */
  documentConversionTransactItems?: NonNullable<TransactWriteCommandInput['TransactItems']>
  /**
   * Condition check, written right after the Document element reservation items, that this Work
   * Item ID was never deleted. Its failure is reported as 404 `DocumentWorkItemDeleted`.
   */
  documentConversionDeletedWorkItemGuard?: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
}

/**
 * Creation generation of a canonical Work Item as a caller's strong read observed it: the pair that
 * names one creation under a reusable Work Item ID (ADR 0149). A Work Item created again under a deleted
 * one's ID can carry the same `createdAt`, stamped in the same millisecond, so the key is what tells the
 * two apart; a Work Item created before keys existed has none, and then the creation time stands alone.
 */
export type ExpectedWorkItemGeneration = {
  /** `createdAt` observed on the canonical row. */
  createdAt: string
  /** `key` observed on the same row, absent when the Work Item has none. */
  key?: string
}

/**
 * Builds the condition fragment that holds while the canonical Work Item row carries one generation.
 *
 * @param generation - Generation the caller read.
 * @returns The fragment over `createdAt` and `#key`, with the values it reads.
 */
function createWorkItemGenerationCondition(generation: ExpectedWorkItemGeneration): {
  /** Condition fragment. */
  expression: string
  /** Attribute name placeholders the fragment uses. */
  names: Record<string, string>
  /** Values the fragment reads. */
  values: Record<string, string>
} {
  const createdAt = readRequiredString(generation.createdAt, 'Work Item createdAt is invalid.')
  if (generation.key === undefined) {
    return {
      expression: 'createdAt = :expectedCreatedAt AND attribute_not_exists(#key)',
      names: { '#key': 'key' },
      values: { ':expectedCreatedAt': createdAt },
    }
  }
  if (!isCanonicalWorkItemKey(generation.key)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Work Item key is invalid.')
  }
  return {
    expression: 'createdAt = :expectedCreatedAt AND #key = :expectedKey',
    names: { '#key': 'key' },
    values: { ':expectedCreatedAt': createdAt, ':expectedKey': generation.key },
  }
}

/**
 * Validates the creation generation an untrusted update body fences on (ADR 0149).
 *
 * @param value - Value the caller sent.
 * @returns The generation, or undefined when the caller fences none.
 * @throws ProjectDataError 400 when the value is not a creation time with an optional canonical key.
 */
function readExpectedWorkItemGeneration(value: unknown): ExpectedWorkItemGeneration | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Work Item generation is invalid.')
  }
  const key = Reflect.get(value, 'key')
  if (key !== undefined && !isCanonicalWorkItemKey(key)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Work Item key is invalid.')
  }
  return {
    createdAt: readRequiredString(Reflect.get(value, 'createdAt'), 'Work Item createdAt is invalid.'),
    ...(typeof key === 'string' ? { key } : {}),
  }
}

/** Creates a revision fence for an existing canonical Work Item reference.
 *
 * A Work Item ID is reusable, and a Work Item created again under a deleted one's ID starts at
 * revision 1, so the revision alone does not say that the row is still the Work Item that was read.
 * A caller whose write must not land on a successor passes the generation it read as well; the check
 * then names the Work Item's creation too (ADR 0149).
 *
 * @param tableName - Canonical Work Item table name.
 * @param directoryId - Owning Workspace directory identifier.
 * @param teamId - Work Item Team identifier.
 * @param workItemId - Canonical Work Item identifier.
 * @param expectedRevision - Revision observed by the caller's strong read.
 * @param expectedGeneration - Creation generation observed by the same read, for a caller that also
 * fences it; omitted, only the revision is checked.
 * @returns A DynamoDB condition check composable with a larger transaction.
 */
export function createWorkItemRevisionConditionCheck(
  tableName: string,
  directoryId: string,
  teamId: string,
  workItemId: string,
  expectedRevision: number,
  expectedGeneration?: ExpectedWorkItemGeneration,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Work Item revision is invalid.',
    )
  }
  const generation = expectedGeneration === undefined ? undefined : createWorkItemGenerationCondition(expectedGeneration)
  return {
    ConditionCheck: {
      ...createWorkItemConditionCheckTarget(tableName, directoryId, teamId, workItemId),
      ConditionExpression: generation === undefined
        ? 'revision = :expectedRevision'
        : `revision = :expectedRevision AND ${generation.expression}`,
      ...(generation === undefined ? {} : { ExpressionAttributeNames: generation.names }),
      ExpressionAttributeValues: {
        ':expectedRevision': expectedRevision,
        ...generation?.values,
      },
    },
  }
}

/**
 * Creates a fence on the creation generation of a canonical Work Item alone, for a write whose caller
 * read the Work Item's generation but not its revision (ADR 0149). The AI cost limit writes its mark and
 * its saved reading progress with one of these when they land on the row of another generation, so a
 * Work Item deleted and created again under the same ID while a check ran keeps that check out of its
 * successor's rows.
 *
 * @param tableName - Canonical Work Item table name.
 * @param directoryId - Owning Workspace directory identifier.
 * @param teamId - Work Item Team identifier.
 * @param workItemId - Canonical Work Item identifier.
 * @param expectedGeneration - Creation generation the caller read.
 * @returns A DynamoDB condition check composable with a larger transaction.
 */
export function createWorkItemGenerationConditionCheck(
  tableName: string,
  directoryId: string,
  teamId: string,
  workItemId: string,
  expectedGeneration: ExpectedWorkItemGeneration,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  const generation = createWorkItemGenerationCondition(expectedGeneration)
  return {
    ConditionCheck: {
      ...createWorkItemConditionCheckTarget(tableName, directoryId, teamId, workItemId),
      ConditionExpression: generation.expression,
      ExpressionAttributeNames: generation.names,
      ExpressionAttributeValues: generation.values,
    },
  }
}

/**
 * Validates the table and the canonical key a Work Item condition check names.
 *
 * @param tableName - Canonical Work Item table name.
 * @param directoryId - Owning Workspace directory identifier.
 * @param teamId - Work Item Team identifier.
 * @param workItemId - Canonical Work Item identifier.
 * @returns The table name and key of the check.
 */
function createWorkItemConditionCheckTarget(
  tableName: string,
  directoryId: string,
  teamId: string,
  workItemId: string,
): {
  /** Canonical Work Item table name. */
  TableName: string
  /** Primary key of the canonical row. */
  Key: Record<string, string>
} {
  const normalizedDirectoryId = readRequiredString(directoryId, 'Workspace ID is required.')
  const normalizedTeamId = readRequiredString(teamId, 'Team ID is required.')
  return {
    TableName: readRequiredString(tableName, 'Work Item table name is required.'),
    Key: {
      directoryTeamId: createDirectoryTeamId(normalizedDirectoryId, normalizedTeamId),
      issueId: readRequiredString(workItemId, 'Work Item ID is required.'),
    },
  }
}

/**
 * Builds a condition check that fails when a Work Item left the Project it was read with.
 *
 * A Work Item ID is reusable, so the Project alone does not say that the row is still the Work Item
 * that was read: a Work Item deleted and created again in the same Project passes it. A caller whose
 * write was authorized for one creation passes the generation it read as well; the check then names
 * that creation too (ADR 0149).
 *
 * @param tableName - Work Item table name.
 * @param directoryId - Workspace ID.
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param projectId - Project the Work Item was read with, or undefined for a Team-only Work Item.
 * @param expectedGeneration - Creation generation observed by the same read, for a caller that also
 * fences it; omitted, only the Project is checked.
 * @returns Condition check for the same transaction.
 */
export function createWorkItemProjectConditionCheck(
  tableName: string,
  directoryId: string,
  teamId: string,
  workItemId: string,
  projectId: string | undefined,
  expectedGeneration?: ExpectedWorkItemGeneration,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  const normalizedTableName = readRequiredString(tableName, 'Work Item table name is required.')
  const normalizedDirectoryId = readRequiredString(directoryId, 'Workspace ID is required.')
  const normalizedTeamId = readRequiredString(teamId, 'Team ID is required.')
  const normalizedWorkItemId = readRequiredString(workItemId, 'Work Item ID is required.')
  const generation = expectedGeneration === undefined ? undefined : createWorkItemGenerationCondition(expectedGeneration)
  const projectExpression = projectId === undefined
    ? 'attribute_exists(issueId) AND attribute_not_exists(assignedProjectId)'
    : 'attribute_exists(issueId) AND assignedProjectId = :assignedProjectId'
  const values: Record<string, string> = {
    ...(projectId === undefined ? {} : { ':assignedProjectId': readRequiredString(projectId, 'Project ID is required.') }),
    ...generation?.values,
  }
  return {
    ConditionCheck: {
      TableName: normalizedTableName,
      Key: {
        directoryTeamId: createDirectoryTeamId(normalizedDirectoryId, normalizedTeamId),
        issueId: normalizedWorkItemId,
      },
      ConditionExpression: generation === undefined ? projectExpression : `${projectExpression} AND ${generation.expression}`,
      ...(generation === undefined ? {} : { ExpressionAttributeNames: generation.names }),
      ...(Object.keys(values).length === 0 ? {} : { ExpressionAttributeValues: values }),
    },
  }
}

/**
 * Creates a fence proving at commit time that a Work Item still exists and is still assigned to a
 * Project, for writes that reference the Work Item from that Project.
 *
 * @param tableName - Canonical Work Item table name.
 * @param directoryId - Owning Workspace directory identifier.
 * @param teamId - Work Item Team identifier.
 * @param workItemId - Canonical Work Item identifier.
 * @param projectId - Project the Work Item must belong to.
 * @returns A DynamoDB condition check composable with a larger transaction.
 */
export function createWorkItemProjectAssignmentConditionCheck(
  tableName: string,
  directoryId: string,
  teamId: string,
  workItemId: string,
  projectId: string,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    ConditionCheck: {
      TableName: readRequiredString(tableName, 'Work Item table name is required.'),
      Key: {
        directoryTeamId: createDirectoryTeamId(
          readRequiredString(directoryId, 'Workspace ID is required.'),
          readRequiredString(teamId, 'Team ID is required.'),
        ),
        issueId: readRequiredString(workItemId, 'Work Item ID is required.'),
      },
      ConditionExpression: 'attribute_exists(issueId) AND #assignedProjectId = :projectId',
      ExpressionAttributeNames: { '#assignedProjectId': 'assignedProjectId' },
      ExpressionAttributeValues: { ':projectId': readRequiredString(projectId, 'Project ID is required.') },
    },
  }
}

/** Trusted request conversion handler が Work Item transactionへ追加する narrow projection です。 */
export type RequestConversionTransactionInput = {
  /** Request intake table 名です。 */
  tableName: string
  /** Submission の Workspace partition key です。 */
  scopeKey: string
  /** Submission row sort key です。 */
  recordKey: string
  /** 読み込み時点の submission revision です。 */
  expectedRevision: number
  /** Conversion event の actor member ID です。 */
  actorId: string
  /** Work Item に保存する source submission ID です。 */
  submissionId: string
  /** Mutation 前に読み込んだ append-only event 履歴です。 */
  events: readonly RequestSubmissionEvent[]
  /** Member who sent the request through an authenticated link; absent for anonymous requests. */
  requester?: WorkItemSourceRequester
}

/** The member who sent the request a Work Item was made from. Never returned by the API. */
export type WorkItemSourceRequester = {
  /** Member key of the requester. */
  memberKey: string
  /** Form title used as the requester's notification title. */
  formTitle: string
}

/** Triage compositionが Work Item 作成 transaction へ追加する受入更新です。 */
export type TriageAcceptanceTransactionInput = {
  /** Work Item から追跡する source Triage Entry ID です。 */
  entryId: string
  /** Triage Entry、Work Item、audit で共有する canonical mutation instant です。 */
  occurredAt: string
  /** Revision guard、association、event、receipt を含む transaction item です。 */
  transactItems: NonNullable<TransactWriteCommandInput['TransactItems']>
  /** Origin of the entry's text, which the new Work Item keeps (ADR 0148). */
  origin: WorkItemOrigin
}

/** Input used to prepare canonical Work Item provenance for a duplicate Triage merge. */
export type CreateTriageDuplicateContextTransactionItemsInput = {
  /** Owning Workspace directory identifier. */
  directoryId: string
  /** Team that owns the canonical Work Item. */
  teamId: string
  /** Canonical Work Item receiving the duplicate context. */
  workItemId: string
  /** Strongly read Work Item revision guarded by the combined transaction. */
  expectedWorkItemRevision: number
  /** Workspace member performing the duplicate merge. */
  actorUserId: string
  /** Strongly read Triage Entry supplying permission and retained metadata. */
  entry: TriageEntry
  /** Canonical ISO 8601 instant shared with the Triage mutation. */
  mergedAt: string
}

/** Prepared Work Item provenance and unexecuted transaction actions. */
export type TriageDuplicateContextTransactionContribution = {
  /** De-identified context snapshot written to the Work Item event partition. */
  snapshot: WorkItemTriageContextSnapshot
  /** Work Item revision guard and immutable context event Put. */
  transactItems: NonNullable<TransactWriteCommandInput['TransactItems']>
}

/**
 * 公開チーム Issue 更新 API が受け取る request body です。
 */
export type PublicUpdateTeamIssueRequestBody = {
  /**
   * optimistic concurrency に使う読み込み時点の revision です。
   */
  expectedRevision?: unknown
  /**
   * Issue タイトルです。
   */
  title?: unknown
  /**
   * Issue 詳細説明です。
   */
  description?: unknown
  /**
   * 遂行先 project ID です。空文字または null で未アサインへ戻します。
   */
  assignedProjectId?: unknown
  /**
   * Cognito user を参照する担当者 ID です。
   */
  assigneeUserId?: unknown
  /** Complete replacement contributor list already normalized by the API handler. */
  contributorAssignments?: unknown
  /** Complete replacement acceptance criteria list already normalized by the API handler. */
  acceptanceCriteria?: unknown
  /** Complete replacement schedule shared by every task view. */
  schedule?: unknown
  /** Recorded remaining effort in minutes; null clears it. */
  remainingEffortMinutes?: unknown
  /** Manually recorded progress percentage; null clears it. */
  progressPercent?: unknown
  /**
   * 優先度です。
   */
  priority?: unknown
  /**
   * 設定済み workflow 内の status ID です。
   */
  workflowStatusId?: unknown
  /** Stable Work Item Type identifier. */
  workItemTypeId?: unknown
  /**
   * Custom field ID ごとの型付き値です。null は保存済み値の削除を表します。
   */
  customFieldValues?: unknown
  /** Explicit acknowledgement for data affected by changing the Work Item Type. */
  typeChangeResolution?: unknown
  /** Manager correction of the actual start date; the API handler moves it to `actualDateCorrection`. */
  actualStartDate?: unknown
  /** Manager correction of the actual end date; the API handler moves it to `actualDateCorrection`. */
  actualEndDate?: unknown
  /**
   * Team manager override of an unmet completion Gate; the API handler authorizes it and records
   * it as `completionGateOverridden`.
   */
  completionGateOverride?: unknown
}

/**
 * 検証済みの設定値と内部 adapter 専用フィールドを含むチーム Issue 更新入力です。
 */
export type UpdateTeamIssueRequestBody = PublicUpdateTeamIssueRequestBody & {
  /** API handler が検証後に付与する workflow extension schema version です。 */
  workflowSchemaVersion?: unknown
  /** API handler が検証後に付与する workflow status category です。 */
  statusCategory?: unknown
  /** API handler が definition の同時変更を検出するために付与する ConditionCheck です。 */
  configurationConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>
  /** API handler が認可 snapshot の同時変更を検出するために付与する ConditionCheck です。 */
  authorizationConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>
  /** Application layer が認可時に読み込んだ source-of-truth generations です。 */
  authorizationSnapshot?: WorkItemAuthorizationSnapshot
  /** App-owned Automation が schedule 検証時に読み込んだ Planning META revision です。 */
  planningRevisionFence?: {
    /** Mutation transaction が一致を要求する Planning revision です。 */
    expectedRevision: number
  }
  /** Internal bulk operation が設定または解除する archive timestamp です。 */
  archivedAt?: unknown
  /** Internal bulk operation が記録する archive actor member key です。 */
  archivedBy?: unknown
  /** Team manager correction of the actual dates, authorized by the API handler. */
  actualDateCorrection?: WorkItemActualDateCorrection
  /** Completion Gate override a Team manager used for this update, authorized by the API handler. */
  completionGateOverridden?: WorkItemCompletionGateOverrideRecord
  /**
   * A person's check of externally written text, authorized by the Web API handler. It is kept only
   * on a Work Item whose origin is external and not yet checked (ADR 0148).
   */
  originReview?: WorkItemOriginReview
  /**
   * Who wrote the new title and description when not a person in the Web. `connector`: a connector
   * sync from a linked resource outside the Workspace; when it changes either, the Work Item becomes
   * external text again without a check. `credential`: a Public API caller, a service account, or an
   * Automation rule, none of which can check text for a person; when it changes either, an earlier check of external text
   * lapses (ADR 0148).
   */
  textSource?: 'connector' | 'credential'
  /**
   * ISO instant that dates the status transition, set by an internal caller that predicted the
   * resulting actual dates at that instant. Defaults to the update time.
   */
  actualDateTransitionAt?: string
  /**
   * Agent Run claim, fence, and lease writes committed in the same transaction as the update.
   * A conditional failure in these items is reported as an Agent Run fence conflict.
   */
  agentRunTransactItems?: NonNullable<TransactWriteCommandInput['TransactItems']>
  /**
   * Creation generation the caller read, added to the canonical row's condition by a caller whose write
   * must not land on a Work Item created again under the same ID. A recreated Work Item starts at
   * revision 1 and may carry the same `createdAt`, stamped in the same millisecond, so neither the
   * revision nor the creation time alone tells it from the Work Item that was read (ADR 0149).
   */
  expectedGeneration?: unknown
}

/**
 * チーム Issue コメント作成 API が受け取る request body です。
 */
export type CreateTeamIssueCommentRequestBody = {
  /**
   * Markdown source として保存するコメント本文です。
   */
  bodyMarkdown?: unknown
  /**
   * reply 先の comment ID です。
   */
  parentCommentId?: unknown
  /**
   * Composer が解決した安定した Workspace member key です。
   */
  mentionMemberKeys?: unknown
}

/**
 * チーム Issue 作成 API が返す response body です。
 */
export type CreateTeamIssueResponse = {
  /**
   * 作成した Issue 行です。
   */
  issue: TeamIssueResponseItem
}

/**
 * チーム Issue 更新 API が返す response body です。
 */
export type UpdateTeamIssueResponse = {
  /**
   * 更新した Issue 行です。
   */
  issue: TeamIssueResponseItem
}

/** One revision-bound schedule write in an atomic dependency cascade. */
export type WorkItemScheduleCascadeUpdate = {
  /** Team that owns the affected Work Item. */
  teamId: string
  /** Team-local Work Item identifier. */
  workItemId: string
  /** Revision observed while recomputing the confirmed preview. */
  expectedRevision: number
  /** Complete canonical replacement schedule. */
  schedule: WorkItemSchedule
}

/** One non-mutated Work Item revision that contributed to cascade recomputation. */
export type WorkItemScheduleCascadeGuard = {
  /** Team that owns the guarded Work Item. */
  teamId: string
  /** Team-local Work Item identifier. */
  workItemId: string
  /** Revision used by dependency schedule arithmetic. */
  expectedRevision: number
}

/** Result of atomically persisting a Work Item schedule cascade. */
export type WorkItemScheduleCascadeResponse = {
  /** Updated canonical Work Items in the requested deterministic order. */
  issues: TeamIssueResponseItem[]
  /** Compact schedule results safe to persist in the atomic replay receipt. */
  confirmedSchedules: ConfirmedWorkItemSchedule[]
}

/** Work Item domain write と public response receipt を同じ transaction に追加する境界です。 */
export type WorkItemIdempotencyTransaction = {
  /** Exact HTTP response を encrypted receipt transaction item に変換します。 */
  prepare(
    response: { /** HTTP status です。 */ status: 200 | 201 | 204; /** Replay body です。 */ body: unknown },
  ): Promise<IdempotencyCompletionTransactWrite | undefined>
}

/** Canonical Work Item delete transaction に含める参照整合性 fence の種別です。 */
type WorkItemDeletionFenceKind =
  | 'external-links'
  | 'document-backlinks'
  | 'agent-runs'
  | 'relations'
  | 'collections'

/** Cancellation reason を安定した domain conflict に分類する名前付き fence です。 */
export type NamedWorkItemDeletionFence = {
  /** Fence が保護する参照種別です。 */
  kind: WorkItemDeletionFenceKind
  /** Canonical delete と同じ DynamoDB transaction に追加する write です。 */
  transactWriteItem: NonNullable<TransactWriteCommandInput['TransactItems']>[number]
}

/**
 * API handler から利用する team issue client の最小 interface です。
 */
/** Input for the source requester's completion notification written by another module. */
export type CreateSourceRequesterCompletionTransactionItemsInput = {
  /** Workspace that owns the Work Item. */
  directoryId: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item being completed. */
  issueId: string
  /** Work Item revision the completion writes. */
  nextRevision: number
  /** Member who completed the Work Item. */
  actorUserId: string
  /** When the completion happens. */
  occurredAt: string
  /** Correlation ID of the mutation that completes the Work Item, when known. */
  correlationId?: string
}

/** Result of creating a Work Item, telling whether it was stored by an earlier send. */
export type CreateTeamIssueResult = CreateTeamIssueResponse & {
  /**
   * True when a concurrent send with the same idempotency key stored the Work Item first and
   * this create returned that stored row instead of writing one.
   */
  idempotentReplay?: boolean
}

export type TeamIssuesClient = {
  /** Prepares de-identified duplicate-source context for an atomic Triage merge.
   *
   * @param input - Strongly read Work Item and permission-safe Triage context.
   * @returns The snapshot and unexecuted Work Item transaction actions.
   */
  createTriageDuplicateContextTransactionItems?(
    input: CreateTriageDuplicateContextTransactionItemsInput,
  ): TriageDuplicateContextTransactionContribution
  /**
   * Builds the source requester's completion notification for a completion that another module
   * writes in its own transaction, such as an approval decision.
   *
   * @param input - Work Item, actor, and the revision the completion writes.
   * @returns Audit outbox items, or none when the Work Item has no signed-in requester.
   */
  createSourceRequesterCompletionTransactionItems?(
    input: CreateSourceRequesterCompletionTransactionItemsInput,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>>
  /**
   * DynamoDB から指定 team ID の Issue 一覧を取得します。
   */
  getTeamIssues(
    directoryId: string,
    teamId: string,
    options?: WorkItemListReadOptions,
  ): Promise<TeamIssuesResponse>
  /**
   * Strongly reads the member index rows of one member (ADR 0038). The rows are candidates:
   * callers must re-read each Work Item and decide involvement from it.
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member key; normalized before use.
   * @param limit - Most references to return; more fail with 413.
   * @returns Team-qualified Work Item references in Team, then Work Item order.
   */
  listMemberWorkItemReferences?(
    directoryId: string,
    memberKey: string,
    limit: number,
  ): Promise<WorkItemMemberIndexReference[]>
  /**
   * Strongly reads canonical Work Items by Team-qualified reference, archived ones included.
   *
   * @param directoryId - Workspace ID.
   * @param references - Work Items to read; duplicates are read once.
   * @returns Existing Work Items in Team, then Work Item order; missing ones are left out.
   */
  getTeamIssuesByReferences?(
    directoryId: string,
    references: readonly WorkItemMemberIndexReference[],
  ): Promise<TeamIssueResponseItem[]>
  /**
   * Strongly reads a Team's non-archived Work Items with their effective sibling order ranks for
   * the hierarchy read model.
   *
   * @param directoryId - Workspace directory ID.
   * @param teamId - Team whose Work Items are read.
   * @param limit - Most Work Items to read; one more is read to detect a larger Team.
   * @returns Up to `limit + 1` Work Items with their ranks.
   */
  getTeamHierarchyEntries?(
    directoryId: string,
    teamId: string,
    limit: number,
  ): Promise<TeamWorkItemHierarchyEntry[]>
  /**
   * Resolves a Work Item key to the Team and Work Item that hold it, without authorizing them.
   *
   * @param directoryId - Workspace ID.
   * @param key - Untrusted key text.
   * @returns The location, or `undefined` when the text is not a key or no Work Item holds it.
   */
  getWorkItemKeyLocation(
    directoryId: string,
    key: string,
  ): Promise<WorkItemKeyLocation | undefined>
  /**
   * Lists the key prefixes reserved in a Workspace with their Teams, without authorizing them.
   *
   * @param directoryId - Workspace ID.
   * @returns Every prefix reservation of the Workspace.
   */
  listWorkItemKeyPrefixes(directoryId: string): Promise<WorkItemKeyPrefixAssignment[]>
  /**
   * Reads a Team's current key prefix and earlier prefixes, without authorizing them.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @returns The Team's prefix state.
   */
  getTeamWorkItemKeyPrefix(directoryId: string, teamId: string): Promise<TeamWorkItemKeyPrefixState>
  /**
   * Sets the key prefix of a Team's new Work Items; the caller authorizes the Team first.
   *
   * @param input - Team, prefixes, time, and the authorization and audit transaction items.
   * @returns The Team's prefix state after the change.
   */
  changeTeamWorkItemKeyPrefix(input: ChangeTeamWorkItemKeyPrefixInput): Promise<TeamWorkItemKeyPrefixState>
  /**
   * Lists one page of a Team's started, unarchived Work Item IDs, most recently updated first,
   * from the sparse started index (ADR 0098). The index is eventually consistent, so callers read
   * each Work Item again before they show it.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param options - Page size and the cursor of the previous page.
   * @returns Work Item IDs and the cursor of the next page.
   */
  listStartedWorkItemIds(
    directoryId: string,
    teamId: string,
    options: StartedWorkItemPageReadOptions,
  ): Promise<StartedWorkItemIdPage>
  /** Public API 用の bounded canonical Work Item page を取得します。 */
  getPublicWorkItemPage(
    directoryId: string,
    teamId: string,
    options: PublicWorkItemPageReadOptions,
  ): Promise<{
    /** Current page の canonical Work Items です。 */
    issues: TeamIssueResponseItem[]
    /** 次 page の opaque cursor です。 */
    nextCursor?: string
  }>
  /**
   * DynamoDB から指定 project ID にアサインされた Issue 一覧を取得します。
   */
  getProjectIssues(
    directoryId: string,
    projectId: string,
    options?: WorkItemListReadOptions,
  ): Promise<ProjectIssuesResponse>
  /**
   * Reads one bounded page of a Team's Work Items in the Team's manual sort order.
   *
   * @param directoryId - Workspace directory that owns the Team.
   * @param teamId - Team whose Work Items are read.
   * @param options - Page size, evaluated-row bound, start position, and filters.
   * @returns The page and where the next page starts.
   */
  getTeamIssuePage(
    directoryId: string,
    teamId: string,
    options: SortedWorkItemPageReadOptions,
  ): Promise<SortedWorkItemPage>
  /**
   * Reads one bounded page of the Work Items assigned to a Project in sort order.
   *
   * @param directoryId - Workspace directory that owns the Project.
   * @param projectId - Project whose assigned Work Items are read.
   * @param options - Page size, evaluated-row bound, start position, and filters.
   * @returns The page and where the next page starts.
   */
  getProjectIssuePage(
    directoryId: string,
    projectId: string,
    options: SortedWorkItemPageReadOptions,
  ): Promise<SortedWorkItemPage>
  /**
   * DynamoDB から Issue 詳細と活動履歴を取得します。
   */
  getTeamIssueDetail(
    directoryId: string,
    teamId: string,
    issueId: string,
    options?: TeamIssueDetailReadOptions,
  ): Promise<TeamIssueDetailResponse>
  /**
   * Returns the Work Item an earlier create with the same deterministic ID already stored, so a
   * retry gets it back before the current settings are validated again.
   *
   * @param directoryId - Workspace directory that owns the Team partition.
   * @param teamId - Team the create targets.
   * @param issueId - Deterministic Work Item ID derived from the Idempotency-Key.
   * @param requestDigest - Digest of the create body sent with that key.
   * @returns The stored Work Item, or undefined when no create with that ID was stored.
   */
  findIdempotentTeamIssueCreate?(
    directoryId: string,
    teamId: string,
    issueId: string,
    requestDigest: string,
  ): Promise<CreateTeamIssueResponse | undefined>
  /**
   * DynamoDB に team issue を作成します。
   */
  createTeamIssue(
    directoryId: string,
    teamId: string,
    input: CreateTeamIssueRequestBody,
    actorUserId: string,
    auditContext?: MutationAuditContext,
    requestConversion?: RequestConversionTransactionInput,
    triageAcceptance?: TriageAcceptanceTransactionInput,
  ): Promise<CreateTeamIssueResult>
  /**
   * DynamoDB の team issue を更新します。
   */
  updateTeamIssue(
    directoryId: string,
    teamId: string,
    issueId: string,
    input: UpdateTeamIssueRequestBody,
    actorUserId: string,
    auditContext?: MutationAuditContext,
    idempotency?: WorkItemIdempotencyTransaction,
  ): Promise<UpdateTeamIssueResponse>
  /**
   * Atomically updates every revision-bound Work Item schedule in one dependency cascade.
   */
  updateTeamIssueSchedules?(
    directoryId: string,
    updates: readonly WorkItemScheduleCascadeUpdate[],
    guardedRevisions: readonly WorkItemScheduleCascadeGuard[],
    actorUserId: string,
    auditContext?: MutationAuditContext,
    relationGraphConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>,
    authorizationSnapshot?: WorkItemAuthorizationSnapshot,
    idempotency?: WorkItemIdempotencyTransaction,
  ): Promise<WorkItemScheduleCascadeResponse>
  /**
   * DynamoDB の canonical Work Item を revision 条件付きで削除します。
   */
  deleteTeamIssue?(
    directoryId: string,
    teamId: string,
    issueId: string,
    expectedRevision: number,
    actorUserId: string,
    auditContext?: MutationAuditContext,
    idempotency?: WorkItemIdempotencyTransaction,
    deletionFences?: readonly NamedWorkItemDeletionFence[],
    authorizationConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>,
    authorizationSnapshot?: WorkItemAuthorizationSnapshot,
  ): Promise<{ issue: TeamIssueResponseItem }>
}

/** Team Issue detail の読み込み方法を制御します。 */
export type TeamIssueDetailReadOptions = {
  /** Issue 本体を strongly consistent read で認可へ使う場合は true です。 */
  consistentIssueRead?: boolean
  /** false の場合は event partition を読みません。省略時は全 event を古い順に読みます。 */
  includeEvents?: boolean
}

/**
 * Validates the requester passed with a request conversion.
 *
 * @param value - Requester from the conversion input.
 * @returns The normalized requester, or undefined when the request was anonymous.
 */
function readWorkItemSourceRequester(
  value: WorkItemSourceRequester | undefined,
): WorkItemSourceRequester | undefined {
  if (value === undefined) return undefined
  const memberKey = value.memberKey.trim().toLowerCase()
  if (!memberKey || memberKey.length > 320 || typeof value.formTitle !== 'string') {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Request conversion requester is invalid.')
  }
  return { memberKey, formTitle: value.formTitle.slice(0, 500) }
}

function createRequestConversionTransactionItems(
  input: RequestConversionTransactionInput,
  teamId: string,
  workItemId: string,
  projectId: string | undefined,
  now: string,
): NonNullable<TransactWriteCommandInput['TransactItems']> {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Request conversion revision is invalid.',
    )
  }
  const workItem = {
    teamId,
    workItemId,
    ...(projectId ? { projectId } : {}),
  }
  const event = {
    id: `event_${now.replace(/[-:.TZ]/gu, '')}_${workItemId}`,
    type: 'converted',
    actorId: input.actorId,
    summary: 'Request was converted to a Work Item.',
    createdAt: now,
  } satisfies RequestSubmissionEvent
  return [
    {
      Update: {
        TableName: input.tableName,
        Key: { scopeKey: input.scopeKey, recordKey: input.recordKey },
        UpdateExpression:
          'SET #status = :converted, #revision = :nextRevision, workItem = :workItem, updatedAt = :updatedAt, capabilities = :capabilities, events = :events',
        ConditionExpression:
          '#revision = :expectedRevision AND (#status = :received OR #status = :triaging OR #status = :needsMoreInfo)',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#revision': 'revision',
        },
        ExpressionAttributeValues: {
          ':converted': 'converted',
          ':nextRevision': input.expectedRevision + 1,
          ':workItem': workItem,
          ':updatedAt': now,
          ':capabilities': {
            canAssign: false,
            canRequestMoreInfo: false,
            canReject: false,
            canMarkDuplicate: false,
            canConvert: false,
          },
          ':events': createRequestSubmissionEventProjection(input.events, event),
          ':expectedRevision': input.expectedRevision,
          ':received': 'received',
          ':triaging': 'triaging',
          ':needsMoreInfo': 'needs-more-info',
        },
      },
    },
    createRequestConversionEventTransactionPut(input, event),
  ]
}

/**
 * Creates the immutable Request Intake event row owned by a conversion transaction.
 *
 * @param input - Request submission storage identity already validated by Request Intake.
 * @param event - Canonical conversion event written with the Work Item mutation.
 * @returns A DynamoDB transaction item that inserts the immutable event once.
 */
function createRequestConversionEventTransactionPut(
  input: RequestConversionTransactionInput,
  event: RequestSubmissionEvent,
): NonNullable<TransactWriteCommandInput['TransactItems']>[number] {
  return {
    Put: {
      TableName: input.tableName,
      Item: {
        entryType: 'submission-event',
        scopeKey: input.scopeKey,
        recordKey:
          `SUBMISSION_EVENT#${input.submissionId}#${event.createdAt}#${event.id}`,
        submissionId: input.submissionId,
        ...event,
      },
      ConditionExpression:
        'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
    },
  }
}

async function ensureConfiguredAuditTable(
  tableName: string | undefined,
  dynamoDbClient: DynamoDBClient,
  bootstrapLocalTables: boolean,
) {
  if (tableName && bootstrapLocalTables) {
    await ensureLocalAuditEventsTable(tableName, dynamoDbClient)
  }
}

function normalizeWorkItemListReadLimit(value: number | undefined) {
  if (value === undefined) {
    return undefined
  }

  return Math.max(0, Math.floor(value))
}

function normalizePublicWorkItemPageLimit(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > PUBLIC_API_MAX_PAGE_SIZE) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemPageLimit',
      `Work Item page limit must be between 1 and ${PUBLIC_API_MAX_PAGE_SIZE}.`,
    )
  }
  return value
}

/**
 * DynamoDB の team issue item と event item を読み書きする client です。
 */
export class DynamoDbTeamIssuesClient {
  /**
   * team issue item を保存する DynamoDB table 名です。
   */
  private readonly issueTableName: string
  /**
   * team issue event item を保存する DynamoDB table 名です。
   */
  private readonly eventTableName: string
  /**
   * DynamoDB DocumentClient です。
   */
  private readonly documentClient: DynamoDBDocumentClient
  /**
   * table 初期化に使う低レベル DynamoDB client です。
   */
  private readonly dynamoDbClient: DynamoDBClient
  /**
   * ローカル DynamoDB の table 欠落を自動復旧するかどうかです。
   */
  private readonly bootstrapLocalTables: boolean
  /**
   * immutable audit event を保存する DynamoDB table 名です。
   */
  private readonly auditTableName?: string
  /** Planning table whose META revision fences canonical Work Item roll-ups. */
  private readonly planningTableName?: string
  constructor(
    issueTableName =
      getEnv('WORK_ITEMS_TABLE_NAME') ??
      'mukuroji-team-issues-local',
    eventTableName =
      getEnv('TEAM_ISSUE_EVENTS_TABLE_NAME') ??
      'mukuroji-team-issue-events-local',
    documentClient = createDynamoDbDocumentClient(),
    dynamoDbClient?: DynamoDBClient,
    bootstrapLocalTables = dynamoDbClient === undefined && shouldBootstrapLocalDynamoDb(),
    auditTableName = getConfiguredAuditTableName(),
    planningTableName = getEnv('PLANNING_TABLE_NAME'),
  ) {
    this.issueTableName = issueTableName
    this.eventTableName = eventTableName
    this.documentClient = documentClient
    this.dynamoDbClient = dynamoDbClient ?? createDynamoDbClient()
    this.bootstrapLocalTables = bootstrapLocalTables
    this.auditTableName = auditTableName
    this.planningTableName = planningTableName?.trim() || undefined
  }

  /**
   * Builds the source requester's completion notification for a completion that another module
   * writes, reading the stored requester copy that the API never returns.
   *
   * @param input - Work Item, actor, and the revision the completion writes.
   * @returns Audit outbox items, or none when the Work Item has no signed-in requester.
   */
  async createSourceRequesterCompletionTransactionItems(
    input: CreateSourceRequesterCompletionTransactionItemsInput,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>> {
    if (!this.auditTableName) return []
    await this.ensureLocalTables()
    const item = await this.getRequiredTeamIssueItem(input.directoryId, input.teamId, input.issueId, true)
    return this.createSourceRequesterNotificationItems(
      input.directoryId,
      item,
      'completed',
      input.actorUserId,
      input.occurredAt,
      `${input.teamId}:${input.issueId}:${input.nextRevision}`,
      input.correlationId,
    )
  }

  /**
   * Builds the Inbox notification for the member who sent the request a Work Item was made
   * from. The notification names only the form, never the Work Item.
   *
   * @param directoryId - Workspace that owns the Work Item.
   * @param item - Work Item after the change.
   * @param kind - Whether the request was accepted or its Work Item completed.
   * @param actorUserId - Member who made the change.
   * @param occurredAt - When the change happened.
   * @param occurrenceId - ID that makes this notification unique.
   * @param correlationId - Correlation ID of the mutation that made the change, when known.
   * @returns Audit outbox items, or none when the Work Item has no signed-in requester.
   */
  private createSourceRequesterNotificationItems(
    directoryId: string,
    item: TeamIssueItem,
    kind: Extract<RequestRequesterNotificationKind, 'accepted' | 'completed'>,
    actorUserId: string,
    occurredAt: string,
    occurrenceId: string,
    correlationId?: string,
  ): NonNullable<TransactWriteCommandInput['TransactItems']> {
    if (!this.auditTableName || !item.sourceRequestId || !item.sourceRequester) return []
    return createRequestRequesterNotificationTransactItems({
      auditTableName: this.auditTableName,
      auditRetentionDays: getConfiguredAuditRetentionDays(),
      workspaceId: directoryId,
      submissionId: item.sourceRequestId,
      requesterUserId: item.sourceRequester.memberKey,
      formTitle: item.sourceRequester.formTitle,
      kind,
      actorId: actorUserId,
      occurredAt,
      occurrenceId,
      ...(correlationId ? { correlationId } : {}),
    })
  }

  /**
   * Measures how much one change moved a Project Work Item further behind its active baseline.
   *
   * The baseline is read only when the change can move the measured end: a new schedule, a move
   * to another Project, or a reopen. A temporarily unavailable read is logged and leaves the
   * change unannotated, so a storage outage never blocks Work Item edits; a corrupt baseline row
   * is rethrown and fails the edit closed.
   *
   * @param directoryId - Workspace directory ID.
   * @param teamId - Team that owns the Work Item and its Project.
   * @param issueId - Work Item ID.
   * @param before - Stored Work Item before the change.
   * @param after - Work Item the change writes.
   * @param baselineReads - Reads shared by the Work Items of one cascade, keyed by Team and Project,
   *   so a cascade reads each Project's baseline once.
   * @returns The slip to record on the audit event, or `undefined` when there is none, and, when
   *   the baseline was read, a check that keeps the transaction from committing after the active
   *   baseline was captured or switched. The check is keyed by Team and Project so a cascade adds
   *   it once per Project.
   */
  private async readWorkItemBaselineSlip(
    directoryId: string,
    teamId: string,
    issueId: string,
    before: TeamIssueItem,
    after: TeamIssueItem,
    baselineReads: Map<string, Promise<ActiveProjectScheduleBaseline | null>> = new Map(),
  ): Promise<WorkItemBaselineSlipRead> {
    const projectId = after.assignedProjectId
    if (!this.planningTableName || !projectId || after.archivedAt) return {}
    // Only a reopen changes the measured end among status changes: a completed or canceled item
    // is measured by its actual end, while moves between open statuses keep the planned end.
    const reopened = (before.statusCategory === 'completed' || before.statusCategory === 'canceled') &&
      before.statusCategory !== after.statusCategory
    if (
      workItemSchedulesEqual(before.schedule, after.schedule) &&
      before.assignedProjectId === projectId &&
      !reopened
    ) return {}
    const readKey = `${teamId}\0${projectId}`
    const store = new DynamoDbProjectScheduleBaselineStore(this.planningTableName, this.documentClient)
    let read = baselineReads.get(readKey)
    if (!read) {
      read = store.get(directoryId, teamId, projectId)
      baselineReads.set(readKey, read)
    }
    let baseline
    try {
      baseline = await read
    } catch (error) {
      // Only a temporary storage outage is skipped; a corrupt or out-of-scope baseline row fails
      // the edit closed instead of silently losing the slip.
      if (!(error instanceof ProjectDataError) || error.code !== 'ScheduleBaselineRetryable') throw error
      console.warn('Work Item baseline slip could not be measured:', error)
      return {}
    }
    // The check covers a missing baseline and an item outside it too: a baseline captured in the
    // meantime could include the item and change what this edit should report.
    const fence = {
      key: readKey,
      transactWriteItem: store.createActiveRevisionConditionCheck(
        directoryId,
        teamId,
        projectId,
        baseline?.revision ?? null,
      ),
    }
    const entry = baseline?.entries.find((candidate) => candidate.workItemId === issueId)
    if (!baseline || !entry) return { fence }
    // Moving in from another Project has no comparable "before" against this baseline.
    const comparableBefore = before.assignedProjectId === projectId ? before : undefined
    return { slip: deriveWorkItemBaselineSlipChange(baseline.revision, entry, comparableBefore, after), fence }
  }

  /**
   * Prepares permission-safe duplicate-source provenance for a combined Triage transaction.
   *
   * The immutable event lives in the canonical Work Item event partition and deliberately omits
   * source bodies, requester identity, provider IDs, attachment names, and watcher identities.
   * A revision guard prevents the provenance from being attached to a stale or replaced target.
   *
   * @param input - Strongly read Work Item and Triage source context.
   * @returns The retained snapshot and unexecuted Work Item transaction actions.
   */
  createTriageDuplicateContextTransactionItems(
    input: CreateTriageDuplicateContextTransactionItemsInput,
  ): TriageDuplicateContextTransactionContribution {
    const directoryId = readRequiredString(
      input.directoryId,
      'Triage context Workspace ID is required.',
    )
    const teamId = readRequiredString(
      input.teamId,
      'Triage context Team ID is required.',
    )
    const workItemId = readRequiredString(
      input.workItemId,
      'Triage context Work Item ID is required.',
    )
    const actorUserId = readRequiredString(
      input.actorUserId,
      'Triage context actor ID is required.',
    )
    const mergedAt = readTriageAcceptanceInstant(input.mergedAt)
    if (
      !Number.isSafeInteger(input.expectedWorkItemRevision) ||
      input.expectedWorkItemRevision < 1
    ) {
      throw new ProjectDataError(
        400,
        'InvalidProjectWrite',
        'Triage context Work Item revision is invalid.',
      )
    }
    if (input.entry.workspaceId !== directoryId || input.entry.teamId !== teamId) {
      throw new ProjectDataError(
        409,
        'TriageContextScopeMismatch',
        'Triage context does not belong to the canonical Work Item scope.',
      )
    }
    const snapshot = createPermissionSafeTriageContextSnapshot(input.entry, mergedAt)
    const eventItem = this.createIssueEventItem({
      directoryId,
      teamId,
      issueId: workItemId,
      eventId: `${mergedAt}#triage-context-merged#${snapshot.triageEntryId}`,
      eventType: 'triage-context-merged',
      actorUserId,
      summary: 'Duplicate Team Triage context was retained.',
      triageContextSnapshot: snapshot,
      createdAt: mergedAt,
    })

    return {
      snapshot,
      transactItems: [
        {
          ConditionCheck: {
            TableName: this.issueTableName,
            Key: {
              directoryTeamId: createDirectoryTeamId(directoryId, teamId),
              issueId: workItemId,
            },
            ConditionExpression: 'revision = :expectedRevision',
            ExpressionAttributeValues: {
              ':expectedRevision': input.expectedWorkItemRevision,
            },
          },
        },
        {
          Put: {
            TableName: this.eventTableName,
            Item: eventItem,
            ConditionExpression:
              'attribute_not_exists(directoryTeamIssueId) AND attribute_not_exists(eventId)',
          },
        },
      ],
    }
  }

  /**
   * DynamoDB から指定 team ID の Issue 一覧を取得します。
   */
  async getTeamIssues(
    directoryId: string,
    teamId: string,
    options: WorkItemListReadOptions = {},
  ) {
    await this.ensureLocalTables()

    try {
      const { items, nextStartAfterIssueId, evaluatedCount }: {
        items: TeamIssueItem[]
        nextStartAfterIssueId?: string
        evaluatedCount?: number
      } = options.limitEvaluatedRows
        ? await this.queryEvaluatedTeamIssueItems(directoryId, teamId, options)
        : await this.queryTeamIssueItems(directoryId, teamId, options)
      const visibleItems = options.includeArchived
        ? items
        : items.filter((item) => item.archivedAt === undefined)

      return {
        teamId,
        issues: visibleItems.map(toTeamIssueResponseItem),
        ...(nextStartAfterIssueId === undefined ? {} : { nextStartAfterIssueId }),
        ...(evaluatedCount === undefined ? {} : { evaluatedCount }),
      } satisfies TeamIssuesResponse
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Strongly reads the member index rows of one member (ADR 0038).
   *
   * @param directoryId - Workspace ID.
   * @param memberKey - Member key; normalized before use.
   * @param limit - Most references to return; more fail with 413.
   * @returns Team-qualified Work Item references in Team, then Work Item order.
   */
  async listMemberWorkItemReferences(
    directoryId: string,
    memberKey: string,
    limit: number,
  ): Promise<WorkItemMemberIndexReference[]> {
    await this.ensureLocalTables()
    const partitionKey = createWorkItemMemberIndexPartitionKey(directoryId, memberKey)
    const references: WorkItemMemberIndexReference[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined
    try {
      do {
        const response = await this.documentClient.send(new QueryCommand({
          TableName: this.issueTableName,
          KeyConditionExpression: '#directoryTeamId = :partitionKey',
          ExpressionAttributeNames: { '#directoryTeamId': 'directoryTeamId' },
          ExpressionAttributeValues: { ':partitionKey': partitionKey },
          ConsistentRead: true,
          Limit: Math.min(limit + 1, WORK_ITEM_MEMBER_INDEX_QUERY_PAGE_SIZE),
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }))
        for (const row of response.Items ?? []) {
          if (!isWorkItemMemberIndexRecord(row) || row.directoryId !== directoryId) {
            throw new ProjectDataError(503, 'InvalidWorkItemMemberIndex', 'Work Item member index row is invalid.')
          }
          references.push({ teamId: row.teamId, workItemId: row.workItemId })
          if (references.length > limit) {
            throw createMemberIndexLimitExceededError(limit)
          }
        }
        exclusiveStartKey = response.LastEvaluatedKey
      } while (exclusiveStartKey !== undefined)
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
    return references.sort(compareWorkItemReferences)
  }

  /**
   * Strongly reads canonical Work Items by Team-qualified reference, archived ones included.
   *
   * @param directoryId - Workspace ID.
   * @param references - Work Items to read; duplicates are read once.
   * @returns Existing Work Items in Team, then Work Item order; missing ones are left out.
   */
  async getTeamIssuesByReferences(
    directoryId: string,
    references: readonly WorkItemMemberIndexReference[],
  ): Promise<TeamIssueResponseItem[]> {
    await this.ensureLocalTables()
    const unique = new Map<string, WorkItemMemberIndexReference>()
    for (const reference of references) {
      unique.set(createDirectoryTeamIssueId(directoryId, reference.teamId, reference.workItemId), reference)
    }
    const ordered = [...unique.values()].sort(compareWorkItemReferences)
    const items: TeamIssueItem[] = []
    try {
      for (let offset = 0; offset < ordered.length; offset += WORK_ITEM_BATCH_GET_SIZE) {
        let keys: Record<string, unknown>[] = ordered
          .slice(offset, offset + WORK_ITEM_BATCH_GET_SIZE)
          .map((reference) => ({
            directoryTeamId: createDirectoryTeamId(directoryId, reference.teamId),
            issueId: reference.workItemId,
          }))
        // Only rounds that make no progress count toward the limit, so a slow but advancing
        // read is not failed while throttling eases.
        for (let round = 0, stalledRounds = 0; keys.length > 0; round += 1) {
          if (stalledRounds >= WORK_ITEM_BATCH_GET_ATTEMPTS) {
            throw new ProjectDataError(503, 'WorkItemBatchReadIncomplete', 'Work Items could not be read.')
          }
          // Unprocessed keys mean the table is throttling; back off before asking again, longer
          // after each round that made no progress.
          if (round > 0) await sleep(WORK_ITEM_BATCH_GET_RETRY_BASE_MS * 2 ** Math.max(0, stalledRounds - 1))
          const response = await this.documentClient.send(new BatchGetCommand({
            RequestItems: { [this.issueTableName]: { Keys: keys, ConsistentRead: true } },
          }))
          for (const row of response.Responses?.[this.issueTableName] ?? []) {
            const item = toTeamIssueItem(row)
            if (item.directoryId !== directoryId) {
              throw new ProjectDataError(503, 'InvalidTeamIssue', 'Team issue item is missing or invalid.')
            }
            items.push(item)
          }
          const unprocessed = response.UnprocessedKeys?.[this.issueTableName]?.Keys ?? []
          stalledRounds = unprocessed.length < keys.length ? 0 : stalledRounds + 1
          keys = unprocessed
        }
      }
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
    return items
      .sort((left, right) => compareWorkItemReferences(
        { teamId: left.teamId, workItemId: left.issueId },
        { teamId: right.teamId, workItemId: right.issueId },
      ))
      .map(toTeamIssueResponseItem)
  }

  /**
   * Strongly reads a Team's non-archived Work Items with their effective sibling order ranks.
   *
   * @param directoryId - Workspace directory ID.
   * @param teamId - Team whose Work Items are read.
   * @param limit - Most Work Items to read; one more is read to detect a larger Team.
   * @returns Up to `limit + 1` Work Items with their ranks.
   */
  async getTeamHierarchyEntries(
    directoryId: string,
    teamId: string,
    limit: number,
  ): Promise<TeamWorkItemHierarchyEntry[]> {
    await this.ensureLocalTables()
    try {
      const items = await this.queryTeamHierarchyItems(directoryId, teamId, limit + 1)
      return items.map((item) => {
        const issue = toTeamIssueResponseItem(item)
        return {
          issue,
          hierarchyRank: item.hierarchyRank ?? createDefaultWorkItemHierarchyRank(item.sortOrder, issue.id),
        }
      })
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }
      throw toProjectDataError(error)
    }
  }

  /** @inheritdoc */
  async listStartedWorkItemIds(
    directoryId: string,
    teamId: string,
    options: StartedWorkItemPageReadOptions,
  ): Promise<StartedWorkItemIdPage> {
    await this.ensureLocalTables()
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    const limit = normalizePublicWorkItemPageLimit(options.limit)
    const exclusiveStartKey = decodeStartedWorkItemPageCursor(options.cursor, directoryTeamId)
    try {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.issueTableName,
        IndexName: WORK_ITEM_TEAM_STARTED_INDEX_NAME,
        KeyConditionExpression: '#startedDirectoryTeamId = :startedDirectoryTeamId',
        ExpressionAttributeNames: { '#startedDirectoryTeamId': 'startedDirectoryTeamId' },
        ExpressionAttributeValues: { ':startedDirectoryTeamId': directoryTeamId },
        ExclusiveStartKey: exclusiveStartKey,
        ScanIndexForward: false,
        Limit: limit,
      }))
      // A row of another Team or without an ID under this Team's partition is broken, so the read
      // fails instead of returning a page that looks complete.
      const workItemIds = (response.Items ?? []).map((item) => {
        if (item.directoryTeamId !== directoryTeamId || typeof item.issueId !== 'string') {
          throw new ProjectDataError(503, 'InvalidTeamIssue', 'Started Work Item index row is invalid.')
        }
        return item.issueId
      })
      return {
        workItemIds,
        ...(response.LastEvaluatedKey
          ? { nextCursor: encodeStartedWorkItemPageCursor(response.LastEvaluatedKey, directoryTeamId) }
          : {}),
      }
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * UpdatedAt GSI を一度だけ Query し、Public API 用の bounded Work Item page を返します。
   */
  async getPublicWorkItemPage(
    directoryId: string,
    teamId: string,
    options: PublicWorkItemPageReadOptions,
  ) {
    await this.ensureLocalTables()
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    const limit = normalizePublicWorkItemPageLimit(options.limit)
    const exclusiveStartKey = decodePublicWorkItemPageCursor(
      options.cursor,
      directoryTeamId,
    )
    const expressionAttributeNames: Record<string, string> = {
      '#directoryTeamId': 'directoryTeamId',
      '#archivedAt': 'archivedAt',
    }
    const expressionAttributeValues: Record<string, unknown> = {
      ':directoryTeamId': directoryTeamId,
    }
    const filterExpressions = ['attribute_not_exists(#archivedAt)']

    if (options.assignedProjectId) {
      expressionAttributeNames['#assignedProjectId'] = 'assignedProjectId'
      expressionAttributeValues[':assignedProjectId'] = options.assignedProjectId
      filterExpressions.push('#assignedProjectId = :assignedProjectId')
    } else if (
      options.accessibleProjectIds &&
      options.accessibleProjectIds.length <= 90
    ) {
      expressionAttributeNames['#assignedProjectId'] = 'assignedProjectId'
      const accessiblePlaceholders = options.accessibleProjectIds.map((projectId, index) => {
        const placeholder = `:accessibleProject${index}`
        expressionAttributeValues[placeholder] = projectId
        return placeholder
      })
      filterExpressions.push(
        accessiblePlaceholders.length > 0
          ? `(attribute_not_exists(#assignedProjectId) OR #assignedProjectId IN (${accessiblePlaceholders.join(', ')}))`
          : 'attribute_not_exists(#assignedProjectId)',
      )
    }
    if (options.assigneeUserId) {
      expressionAttributeNames['#assigneeUserId'] = 'assigneeUserId'
      expressionAttributeValues[':assigneeUserId'] = options.assigneeUserId
      filterExpressions.push('#assigneeUserId = :assigneeUserId')
    }
    if (options.workflowStatusId) {
      expressionAttributeNames['#workflowStatusId'] = 'workflowStatusId'
      expressionAttributeValues[':workflowStatusId'] = options.workflowStatusId
      filterExpressions.push('#workflowStatusId = :workflowStatusId')
    }
    if (options.workItemTypeId) {
      expressionAttributeNames['#workItemTypeId'] = 'workItemTypeId'
      expressionAttributeValues[':workItemTypeId'] = options.workItemTypeId
      filterExpressions.push(options.workItemTypeId === DEFAULT_WORK_ITEM_TYPE_ID
        ? '(attribute_not_exists(#workItemTypeId) OR #workItemTypeId = :workItemTypeId)'
        : '#workItemTypeId = :workItemTypeId')
    }
    if (options.updatedAfter) {
      expressionAttributeNames['#updatedAt'] = 'updatedAt'
      expressionAttributeValues[':updatedAfter'] = options.updatedAfter
    }

    try {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.issueTableName,
        IndexName: 'TeamIssueUpdatedAtIndex',
        KeyConditionExpression: options.updatedAfter
          ? '#directoryTeamId = :directoryTeamId AND #updatedAt > :updatedAfter'
          : '#directoryTeamId = :directoryTeamId',
        FilterExpression: filterExpressions.join(' AND '),
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ExclusiveStartKey: exclusiveStartKey,
        ScanIndexForward: false,
        Limit: limit,
      }))
      const accessibleProjectIds = options.accessibleProjectIds &&
          options.accessibleProjectIds.length > 90
        ? new Set(options.accessibleProjectIds)
        : undefined
      const issues = (response.Items ?? [])
        .map(toTeamIssueItem)
        .filter((item) =>
          !accessibleProjectIds ||
          !item.assignedProjectId ||
          accessibleProjectIds.has(item.assignedProjectId)
        )
        .map(toTeamIssueResponseItem)
      return {
        issues,
        ...(response.LastEvaluatedKey
          ? {
              nextCursor: encodePublicWorkItemPageCursor(
                response.LastEvaluatedKey,
                directoryTeamId,
              ),
            }
          : {}),
      }
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * DynamoDB から指定 project ID にアサインされた Issue 一覧を取得します。
   */
  async getProjectIssues(
    directoryId: string,
    projectId: string,
    options: WorkItemListReadOptions = {},
  ) {
    await this.ensureLocalTables()

    try {
      const items = await this.queryProjectIssueItems(directoryId, projectId, options)
      const visibleItems = options.includeArchived
        ? items
        : items.filter((item) => item.archivedAt === undefined)

      return {
        projectId,
        issues: visibleItems.map(toTeamIssueResponseItem),
      } satisfies ProjectIssuesResponse
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Reads one bounded page of a Team's Work Items through `TeamIssueSortOrderIndex`.
   *
   * @param directoryId - Workspace directory that owns the Team.
   * @param teamId - Team whose Work Items are read.
   * @param options - Page size, evaluated-row bound, start position, and filters.
   * @returns The page and where the next page starts.
   */
  async getTeamIssuePage(
    directoryId: string,
    teamId: string,
    options: SortedWorkItemPageReadOptions,
  ): Promise<SortedWorkItemPage> {
    await this.ensureLocalTables()
    if (options.startAfter?.kind === 'after-item' && options.startAfter.teamId !== teamId) {
      throw invalidSortedWorkItemPagePosition()
    }
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    return this.querySortedIssuePage({
      indexName: 'TeamIssueSortOrderIndex',
      partitionAttribute: 'directoryTeamId',
      partitionValue: directoryTeamId,
      toExclusiveStartKey: (position) => ({
        directoryTeamId,
        sortOrder: position.sortOrder,
        issueId: position.issueId,
      }),
      options,
    })
  }

  /**
   * Reads one bounded page of a Project's Work Items through `AssignedProjectIssueIndex`.
   *
   * @param directoryId - Workspace directory that owns the Project.
   * @param projectId - Project whose assigned Work Items are read.
   * @param options - Page size, evaluated-row bound, start position, and filters.
   * @returns The page and where the next page starts.
   */
  async getProjectIssuePage(
    directoryId: string,
    projectId: string,
    options: SortedWorkItemPageReadOptions,
  ): Promise<SortedWorkItemPage> {
    await this.ensureLocalTables()
    const directoryProjectId = createDirectoryProjectId(directoryId, projectId)
    return this.querySortedIssuePage({
      indexName: 'AssignedProjectIssueIndex',
      partitionAttribute: 'directoryProjectId',
      partitionValue: directoryProjectId,
      toExclusiveStartKey: (position) => ({
        directoryProjectId,
        sortOrder: position.sortOrder,
        directoryTeamId: createDirectoryTeamId(directoryId, position.teamId),
        issueId: position.issueId,
      }),
      options,
    })
  }

  /**
   * Queries a sort-order index until the page is full, the evaluated-row bound is reached, or
   * the partition ends.
   *
   * Rows are read in chunks and evaluated one by one, so a page costs a few Queries even when
   * most rows are filtered out. The page stops on a returned Work Item whenever it can. When the
   * evaluated-row bound ends on a dropped row, the read finishes that row's sort order and
   * resumes after it, so the continuation names no dropped Work Item.
   *
   * @param input - Index, partition, start-key builder, and read options.
   * @returns The page and where the next page starts.
   */
  private async querySortedIssuePage(input: {
    /** Sort-order index to query. */
    indexName: 'TeamIssueSortOrderIndex' | 'AssignedProjectIssueIndex'
    /** Partition key attribute of the index. */
    partitionAttribute: 'directoryTeamId' | 'directoryProjectId'
    /** Partition key value, already bound to the caller's directory. */
    partitionValue: string
    /** Builds the full index and table key after a returned Work Item. */
    toExclusiveStartKey: (
      position: Extract<SortedWorkItemPagePosition, { kind: 'after-item' }>,
    ) => Record<string, unknown>
    /** Page read options. */
    options: SortedWorkItemPageReadOptions
  }): Promise<SortedWorkItemPage> {
    const { options } = input
    const limit = Math.max(1, Math.floor(options.limit))
    const maxEvaluatedRows = Math.max(limit, Math.floor(options.maxEvaluatedRows))
    // The bound includes the rows reserved for finishing one sort order, so a page never
    // evaluates more than `maxEvaluatedRows` in total.
    const tieAllowance = Math.min(
      SORTED_WORK_ITEM_PAGE_TIE_ALLOWANCE,
      Math.floor(maxEvaluatedRows / 2),
    )
    const primaryEvaluatedRows = maxEvaluatedRows - tieAllowance
    const startAfter = options.startAfter
    const sortOrderFloor = startAfter?.kind === 'after-sort-order'
      ? startAfter.sortOrder
      : undefined
    const issues: TeamIssueResponseItem[] = []
    let evaluatedCount = 0
    // Set once the evaluated-row bound ends on a dropped row; that sort order is then finished.
    let finishingSortOrder: number | undefined
    let exclusiveStartKey: Record<string, unknown> | undefined = startAfter?.kind === 'after-item'
      ? input.toExclusiveStartKey(startAfter)
      : undefined

    try {
      for (;;) {
        // Never read past the evaluated-row bound, plus the allowance for one sort order.
        const readableRows = (finishingSortOrder === undefined
          ? primaryEvaluatedRows
          : maxEvaluatedRows) - evaluatedCount
        if (readableRows <= 0) throw createSortedWorkItemPageStalledError()
        const response = await this.documentClient.send(
          new QueryCommand({
            TableName: this.issueTableName,
            IndexName: input.indexName,
            KeyConditionExpression: sortOrderFloor === undefined
              ? '#partition = :partition'
              : '#partition = :partition AND #sortOrder > :sortOrder',
            ExpressionAttributeNames: {
              '#partition': input.partitionAttribute,
              ...(sortOrderFloor === undefined ? {} : { '#sortOrder': 'sortOrder' }),
            },
            ExpressionAttributeValues: {
              ':partition': input.partitionValue,
              ...(sortOrderFloor === undefined ? {} : { ':sortOrder': sortOrderFloor }),
            },
            ExclusiveStartKey: exclusiveStartKey,
            ScanIndexForward: true,
            Limit: Math.min(SORTED_WORK_ITEM_PAGE_QUERY_LIMIT, readableRows),
          }),
        )
        const rows = (response.Items ?? []).map(toTeamIssueItem)
        for (const [index, item] of rows.entries()) {
          const isLastRow = index === rows.length - 1 && response.LastEvaluatedKey === undefined
          if (finishingSortOrder !== undefined) {
            if (item.sortOrder !== finishingSortOrder) {
              return {
                issues,
                nextPosition: { kind: 'after-sort-order', sortOrder: finishingSortOrder },
              }
            }
          }
          evaluatedCount += 1
          const issue = toTeamIssueResponseItem(item)
          const returned = (options.includeArchived || item.archivedAt === undefined) &&
            matchesWorkItemTypeFilter(item, options.workItemTypeId) &&
            (options.isReadable?.(issue) ?? true)
          if (returned) {
            issues.push(issue)
            if (issues.length >= limit || evaluatedCount >= primaryEvaluatedRows) {
              return isLastRow
                ? { issues }
                : {
                    issues,
                    nextPosition: {
                      kind: 'after-item',
                      sortOrder: item.sortOrder,
                      teamId: item.teamId,
                      issueId: item.issueId,
                    },
                  }
            }
          } else if (evaluatedCount >= primaryEvaluatedRows && finishingSortOrder === undefined) {
            finishingSortOrder = item.sortOrder
          }
        }
        if (!response.LastEvaluatedKey) return { issues }
        exclusiveStartKey = response.LastEvaluatedKey
      }
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * DynamoDB から Issue 詳細と活動履歴を取得します。
   */
  async getTeamIssueDetail(
    directoryId: string,
    teamId: string,
    issueId: string,
    options: TeamIssueDetailReadOptions = {},
  ) {
    await this.ensureLocalTables()

    try {
      const issue = await this.getRequiredTeamIssueItem(
        directoryId,
        teamId,
        issueId,
        options.consistentIssueRead === true,
      )
      const events = options.includeEvents === false
        ? []
        : await this.queryTeamIssueEventItems(directoryId, teamId, issueId)
      const triageContextSnapshots = events
        .map((event) => event.triageContextSnapshot)
        .filter(isDefined)

      return {
        issue: toTeamIssueResponseItem(issue),
        activity: events.map(toTeamIssueActivityResponseItem),
        ...(triageContextSnapshots.length > 0 ? { triageContextSnapshots } : {}),
      } satisfies TeamIssueDetailResponse
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * DynamoDB に team issue を作成します。
   */
  async createTeamIssue(
    directoryId: string,
    teamId: string,
    input: CreateTeamIssueRequestBody,
    actorUserId: string,
    auditContext?: MutationAuditContext,
    requestConversion?: RequestConversionTransactionInput,
    triageAcceptance?: TriageAcceptanceTransactionInput,
  ) {
    await this.ensureLocalTables()
    let auditPut: ReturnType<typeof createMutationAuditEventPut> = undefined

    const title = readWorkItemTitle(input.title)
    const description = readOptionalString(input.description, 'Issue description is invalid.')
    const assigneeUserId = readTeamIssueAssigneeUserId(input)
    const contributorAssignments = input.contributorAssignments === undefined
      ? []
      : readNormalizedContributorAssignments(input.contributorAssignments)
    const acceptanceCriteria = input.acceptanceCriteria === undefined
      ? []
      : readNormalizedAcceptanceCriteria(input.acceptanceCriteria)
    const schedule = readWorkItemScheduleInput(input.schedule)
    const dueDate = deriveWorkItemScheduleDueDate(schedule)
    const priority = readWorkItemPriority(input.priority)
    const assignedProjectId = readAssignedProjectId(input.assignedProjectId)
    const workflowSchemaVersion = readWorkflowSchemaVersion(input.workflowSchemaVersion)
    const workflowStatusId = readWorkflowStatusId(input.workflowStatusId)
    const statusCategory = readWorkflowStatusCategory(input.statusCategory)
    const workItemTypeId = readWorkItemTypeId(input.workItemTypeId)
    const customFieldValues = readCustomFieldValues(input.customFieldValues)
    const idempotentIssueId = input.idempotentIssueId === undefined
      ? undefined
      : readRequiredString(
          input.idempotentIssueId,
          'Idempotent Work Item ID is required.',
        )
    const idempotentRequestDigest = input.idempotentRequestDigest === undefined
      ? undefined
      : readRequiredString(
          input.idempotentRequestDigest,
          'Idempotent request digest is required.',
        )
    if (
      (idempotentIssueId === undefined) !==
        (idempotentRequestDigest === undefined) ||
      (idempotentIssueId !== undefined &&
      !/^(?:api|import|triage|web)-[a-f0-9]{48}$/u.test(idempotentIssueId)) ||
      (idempotentRequestDigest !== undefined &&
        !/^[a-f0-9]{64}$/u.test(idempotentRequestDigest))
    ) {
      throw new ProjectDataError(
        400,
        'InvalidIdempotentWorkItemCreate',
        'Idempotent Work Item create metadata is invalid.',
      )
    }
    const sourceRequestId = requestConversion
      ? readSourceRequestId(requestConversion.submissionId)
      : undefined
    const sourceRequester = readWorkItemSourceRequester(requestConversion?.requester)
    const sourceTriageEntryId = triageAcceptance
      ? readSourceTriageEntryId(triageAcceptance.entryId)
      : undefined
    if (
      triageAcceptance &&
      (idempotentIssueId === undefined || idempotentRequestDigest === undefined)
    ) {
      throw new ProjectDataError(
        400,
        'InvalidIdempotentWorkItemCreate',
        'Triage acceptance requires deterministic Work Item create metadata.',
      )
    }
    const idempotencyResourceId = readIdempotencyResourceId(input.idempotencyResourceId)
    if (idempotentIssueId !== undefined && idempotencyResourceId !== undefined) {
      throw new ProjectDataError(
        400,
        'InvalidIdempotentWorkItemCreate',
        'Only one Work Item create idempotency mechanism may be used.',
      )
    }
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    const now = triageAcceptance
      ? readTriageAcceptanceInstant(triageAcceptance.occurredAt)
      : new Date().toISOString()
    const configurationConditionChecks = input.configurationConditionChecks ?? []
    const newWorkItemProjectConditionCheck = assignedProjectId
      ? input.newWorkItemProjectConditionCheck
      : undefined
    // The Project fence also proves the Project is unarchived, so it replaces a caller's
    // active-reference check on the same row; DynamoDB rejects two checks on one item.
    const newWorkItemProjectRowKey = newWorkItemProjectConditionCheck
      ? readConditionCheckRowKey({ kind: 'workspace-member', transactWriteItem: newWorkItemProjectConditionCheck })
      : undefined
    const fencedAuthorizationConditionEntries = mergeAuthorizationConditionEntries(
      createCallerAuthorizationConditionEntries(input.authorizationConditionChecks),
      createAuthorizationSnapshotConditionEntries(input.authorizationSnapshot),
    ).filter((entry) =>
      newWorkItemProjectRowKey === undefined || readConditionCheckRowKey(entry) !== newWorkItemProjectRowKey
    )
    // Creation increments the Planning revision row, and DynamoDB rejects a second operation on
    // that row, so a Planning fence moves into the increment's condition instead.
    const {
      planningFenceEntry,
      otherEntries: authorizationConditionEntries,
    } = separatePlanningFenceEntry(fencedAuthorizationConditionEntries, this.planningTableName)
    const authorizationConditionChecks = authorizationConditionEntries.map((entry) =>
      entry.transactWriteItem
    )
    let requestConversionItemCount = 0
    const documentConversionTransactItems = input.documentConversionTransactItems ?? []
    const documentConversionDeletedWorkItemGuard = input.documentConversionDeletedWorkItemGuard
    let documentConversionStartIndex = -1

    try {
      const sourceRequestIssueId = sourceRequestId
        ? createResourceId(`request-${sourceRequestId}`)
        : undefined
      if (sourceRequestId && sourceRequestIssueId) {
        const existingSourceIssue = await this.findTeamIssueItem(
          directoryId,
          teamId,
          sourceRequestIssueId,
        )
        if (existingSourceIssue?.sourceRequestId === sourceRequestId) {
          return { issue: toTeamIssueResponseItem(existingSourceIssue), idempotentReplay: true } satisfies CreateTeamIssueResult
        }
      }

      const { issueId, key } = await this.allocateCreatedWorkItemIdentity(
        directoryId,
        teamId,
        idempotentIssueId ?? idempotencyResourceId ?? sourceRequestIssueId,
        now,
      )
      const item: TeamIssueItem = {
        schemaVersion: WORK_ITEM_SCHEMA_VERSION,
        revision: 1,
        directoryId,
        directoryTeamId,
        teamId,
        issueId,
        ...(key ? { key: key.key } : {}),
        ...(idempotentRequestDigest ? { importRequestDigest: idempotentRequestDigest } : {}),
        sortOrder: await this.readNextTeamIssueSortOrder(directoryId, teamId),
        title,
        assigneeUserId,
        creatorMemberKey: actorUserId,
        ...(sourceRequestId ? { sourceRequestId } : {}),
        ...(sourceRequestId && sourceRequester ? { sourceRequester } : {}),
        ...(sourceTriageEntryId ? { sourceTriageEntryId } : {}),
        ...(triageAcceptance && triageAcceptance.origin.kind !== 'member'
          ? { origin: triageAcceptance.origin }
          : input.importedOrigin
            ? { origin: { kind: input.importedOrigin.kind, channel: input.importedOrigin.channel } }
            : {}),
        workflowSchemaVersion,
        workflowStatusId,
        statusCategory,
        workItemTypeId,
        customFieldValues,
        relationIds: [],
        dueDate,
        schedule,
        priority,
        priorityUpdatedAt: now,
        dueDateUpdatedAt: now,
        createdAt: now,
        updatedAt: now,
      }

      if (description) {
        item.description = description
      }
      if (contributorAssignments.length > 0) {
        item.contributorAssignments = contributorAssignments
      }
      if (acceptanceCriteria.length > 0) {
        item.acceptanceCriteria = acceptanceCriteria
      }

      if (assignedProjectId) {
        item.assignedProjectId = assignedProjectId
        item.directoryProjectId = createDirectoryProjectId(directoryId, assignedProjectId)
      }
      if (statusCategory === 'completed') {
        item.customerCompletionPreparationAt = now
        item.customerCompletionPreparationRevision = item.revision
      }
      Object.assign(item, createWorkItemNotificationScheduleAttributes(
        directoryId,
        teamId,
        issueId,
        { statusCategory, dueDate },
      ))
      Object.assign(item, applyWorkItemStatusTransitionToActualDates(
        {},
        undefined,
        statusCategory,
        workItemScheduleInstantToLocalDate(now, schedule.calendarPolicy),
      ))

      const eventItem = this.createIssueEventItem({
        directoryId,
        teamId,
        issueId,
        eventType: 'created',
        actorUserId,
        summary: 'Issue was created.',
        createdAt: now,
      })
      const createdMessage = createNotificationMessage('work-item.created-assigned')
      auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'work-item.created',
        entityType: 'work-item',
        entityId: createTeamIssueAuditEntityId(teamId, issueId),
        action: 'created',
        occurredAt: now,
        summary: formatNotificationMessage(createdMessage, 'en'),
        changes: createAuditFieldChanges(undefined, item, [
          'key',
          'title',
          'description',
          'assignedProjectId',
          'assigneeUserId',
          'contributorAssignments',
          'acceptanceCriteria',
          'workflowStatusId',
          'statusCategory',
          'workItemTypeId',
          'customFieldValues',
          'dueDate',
          'schedule',
          'priority',
          'actualStartDate',
          'actualEndDate',
          'sourceRequestId',
          'sourceTriageEntryId',
          'origin',
        ]),
        metadata: {
          adapter: 'canonical-work-item',
          actorMemberKey: actorUserId,
          teamId,
          issueId,
          projectId: assignedProjectId,
          sourceRequestId,
          sourceTriageEntryId,
          deepLink: createTeamIssueDeepLink(teamId, issueId),
          notificationTitle: title,
          notificationMessage: createdMessage,
          notificationCandidates: [
            { memberKey: assigneeUserId, reason: 'assignment' },
            ...createContributorNotificationCandidates(item, []),
          ],
          afterRevision: item.revision,
        },
      })
      const requestConversionItems = requestConversion
        ? createRequestConversionTransactionItems(
            requestConversion,
            teamId,
            issueId,
            assignedProjectId ?? undefined,
            now,
          )
        : []
      requestConversionItemCount = requestConversionItems.length
      const planningRevisionMutation = withPlanningFenceCondition(
        createPlanningRevisionIncrementTransactionItem(
          this.planningTableName,
          directoryId,
          now,
        ),
        planningFenceEntry,
      )
      documentConversionStartIndex = resolveConfigurationConditionStartIndex(2, auditPut) +
        configurationConditionChecks.length +
        authorizationConditionChecks.length +
        (newWorkItemProjectConditionCheck ? 1 : 0) +
        requestConversionItems.length +
        (planningRevisionMutation ? 1 : 0) +
        (triageAcceptance?.transactItems.length ?? 0)
      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.issueTableName,
                Item: item,
                // A retry that found its Work Item allocated no key, so it must never insert: if
                // the Work Item was deleted since, inserting would leave a keyless replacement.
                // The always-false condition sends it down the replay path below instead.
                ConditionExpression: key
                  ? 'attribute_not_exists(directoryTeamId) AND attribute_not_exists(issueId)'
                  : 'attribute_exists(issueId) AND attribute_not_exists(issueId)',
              },
            },
            {
              Put: {
                TableName: this.eventTableName,
                Item: eventItem,
                ConditionExpression: 'attribute_not_exists(directoryTeamIssueId) AND attribute_not_exists(eventId)',
              },
            },
            ...(auditPut ? [auditPut] : []),
            ...configurationConditionChecks,
            ...authorizationConditionChecks,
            ...(newWorkItemProjectConditionCheck ? [newWorkItemProjectConditionCheck] : []),
            ...requestConversionItems,
            ...(planningRevisionMutation ? [planningRevisionMutation] : []),
            ...(triageAcceptance?.transactItems ?? []),
            ...documentConversionTransactItems,
            ...(documentConversionDeletedWorkItemGuard ? [documentConversionDeletedWorkItemGuard] : []),
            // Last, so the indexes callers use to classify cancellations stay unchanged.
            ...(key
              ? [createWorkItemKeyReservationPut(
                  this.issueTableName,
                  directoryId,
                  { key: key.key, teamId, workItemId: issueId },
                  now,
                )]
              : []),
            // Unconditional, so they never shift the cancellation indexes above.
            ...createWorkItemMemberIndexTransactItems(
              this.issueTableName,
              directoryId,
              teamId,
              issueId,
              undefined,
              item,
            ),
            // Last, so the requester notification never shifts the cancellation indexes above.
            ...this.createSourceRequesterNotificationItems(
              directoryId,
              item,
              'accepted',
              actorUserId,
              now,
              `${teamId}:${issueId}:created`,
              auditContext?.correlationId,
            ),
          ],
        }),
      )

      return {
        issue: toTeamIssueResponseItem(item),
      } satisfies CreateTeamIssueResponse
    } catch (error) {
      const configurationConditionStartIndex = resolveConfigurationConditionStartIndex(
        2,
        auditPut,
      )
      const authorizationConditionStartIndex =
        configurationConditionStartIndex + configurationConditionChecks.length
      // A racing conversion of the same Document element also bumps the Planning revision this
      // create fences, so a taken reservation wins over that Planning failure: the caller returns
      // the Work Item reserved first after checking access again. A failed membership, Enterprise,
      // or OrgUnit fence still means this member's access changed, so it is reported first.
      // The Work Item ID was deleted after the reservation step read it; whatever else failed with
      // it, this attempt is over and the caller converts the element again under a new key. A
      // changed membership or Enterprise access is still reported first.
      if (
        documentConversionDeletedWorkItemGuard &&
        isTransactionConditionalFailureAt(
          error,
          documentConversionStartIndex + documentConversionTransactItems.length,
        )
      ) {
        throwAuthorizationConditionFailureIfPresent(
          error,
          authorizationConditionStartIndex,
          authorizationConditionEntries,
        )
        throw new ProjectDataError(
          404,
          'DocumentWorkItemDeleted',
          'The Work Item this request created was deleted. Convert the element again.',
        )
      }
      if (
        documentConversionTransactItems.length > 0 &&
        isTransactionConditionalFailureAt(error, documentConversionStartIndex)
      ) {
        throwAuthorizationConditionFailureIfPresent(
          error,
          authorizationConditionStartIndex,
          authorizationConditionEntries,
        )
        // The Document and ancestor guards follow the reservation. If one failed too, the
        // creator's Document access changed, so even their own racing create is not replayed.
        if (documentConversionTransactItems.some((_, index) =>
          index > 0 && isTransactionConditionalFailureAt(error, documentConversionStartIndex + index)
        )) {
          throw new ProjectDataError(
            409,
            'DocumentAuthorizationChanged',
            'Document access changed while the Work Item was created. Reload and try again.',
          )
        }
        if (idempotentIssueId && idempotentRequestDigest) {
          const replayed = await this.findIdempotentTeamIssueCreate(
            directoryId,
            teamId,
            idempotentIssueId,
            idempotentRequestDigest,
          )
          if (replayed) return { ...replayed, idempotentReplay: true }
        }
        throw new ProjectDataError(
          409,
          'DocumentWorkItemSourceConverted',
          'The Document element was converted into a Work Item meanwhile.',
        )
      }
      throwAuthorizationConditionFailureIfPresent(
        error,
        authorizationConditionStartIndex,
        authorizationConditionEntries,
      )
      const planningRevisionMutationIndex =
        authorizationConditionStartIndex +
        authorizationConditionEntries.length +
        (newWorkItemProjectConditionCheck ? 1 : 0) +
        requestConversionItemCount
      if (planningFenceEntry && isTransactionConditionalFailureAt(error, planningRevisionMutationIndex)) {
        throwAuthorizationConditionFailureIfPresent(error, planningRevisionMutationIndex, [planningFenceEntry])
      }
      if (
        newWorkItemProjectConditionCheck &&
        !isTransactionConditionalFailureAt(error, 0) &&
        isTransactionConditionalFailureAt(
          error,
          authorizationConditionStartIndex + authorizationConditionEntries.length,
        )
      ) {
        throw new ProjectDataError(
          409,
          'ProjectClosedForNewWorkItems',
          'The assigned Project no longer accepts new Work Items.',
        )
      }
      if (configurationConditionChecks.some((_, index) =>
        isTransactionConditionalFailureAt(error, configurationConditionStartIndex + index)
      )) {
        throw createWorkItemConfigurationRevisionConflictError()
      }
      if (
        isAwsNamedError(error, 'TransactionCanceledException') &&
        hasTransactionConditionalFailure(error)
      ) {
        if (idempotentIssueId && idempotentRequestDigest) {
          const replayed = await this.findIdempotentTeamIssueCreate(
            directoryId,
            teamId,
            idempotentIssueId,
            idempotentRequestDigest,
          )
          if (replayed) return { ...replayed, idempotentReplay: true }
        }
        if (documentConversionTransactItems.some((_, index) =>
          index > 0 && isTransactionConditionalFailureAt(error, documentConversionStartIndex + index)
        )) {
          throw new ProjectDataError(
            409,
            'DocumentAuthorizationChanged',
            'Document access changed while the Work Item was created. Reload and try again.',
          )
        }
        if (sourceRequestId) {
          const existingSourceIssue = await this.findTeamIssueItem(
            directoryId,
            teamId,
            createResourceId(`request-${sourceRequestId}`),
          )
          if (existingSourceIssue?.sourceRequestId === sourceRequestId) {
            return { issue: toTeamIssueResponseItem(existingSourceIssue), idempotentReplay: true } satisfies CreateTeamIssueResult
          }
        }
        if (idempotencyResourceId) {
          const existing = await this.getTeamIssueDetail(
            directoryId,
            teamId,
            idempotencyResourceId,
            { consistentIssueRead: true, includeEvents: false },
          ).catch(() => undefined)
          if (existing && isMatchingIdempotentWorkItemCreate(existing.issue, {
            acceptanceCriteria,
            actorUserId,
            assigneeUserId,
            assignedProjectId,
            contributorAssignments,
            customFieldValues,
            description,
            dueDate,
            schedule,
            priority,
            statusCategory,
            title,
            workItemTypeId,
            workflowSchemaVersion,
            workflowStatusId,
          })) {
            return { issue: existing.issue, idempotentReplay: true } satisfies CreateTeamIssueResult
          }
        }
        throw createProjectDataConflictError()
      }

      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Persists a bounded schedule cascade in one revision- and graph-guarded transaction.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param updates - Deterministically ordered replacement schedules.
   * @param guardedRevisions - Non-mutated endpoint revisions used during recomputation.
   * @param actorUserId - Workspace member that confirmed the cascade.
   * @param auditContext - Optional immutable audit context shared by every impact.
   * @param relationGraphConditionChecks - Semantic relation revision guards.
   * @param authorizationSnapshot - Workspace and Planning generations observed at confirmation.
   * @param idempotency - Optional completion receipt committed with the cascade.
   * @returns Every updated canonical Work Item in input order.
   */
  async updateTeamIssueSchedules(
    directoryId: string,
    updates: readonly WorkItemScheduleCascadeUpdate[],
    guardedRevisions: readonly WorkItemScheduleCascadeGuard[],
    actorUserId: string,
    auditContext?: MutationAuditContext,
    relationGraphConditionChecks:
      NonNullable<TransactWriteCommandInput['TransactItems']> = [],
    authorizationSnapshot?: WorkItemAuthorizationSnapshot,
    idempotency?: WorkItemIdempotencyTransaction,
  ): Promise<WorkItemScheduleCascadeResponse> {
    await this.ensureLocalTables()
    if (updates.length === 0) {
      throw new ProjectDataError(
        400,
        'InvalidWorkItemScheduleCascade',
        'A schedule cascade must contain at least one Work Item.',
      )
    }
    if (updates.length > WORK_ITEM_SCHEDULE_CASCADE_LIMIT) {
      throw new ProjectDataError(
        413,
        'WorkItemScheduleCascadeLimitExceeded',
        `A schedule cascade cannot exceed ${WORK_ITEM_SCHEDULE_CASCADE_LIMIT} Work Items.`,
      )
    }
    const duplicateKeys = new Set<string>()
    for (const update of updates) {
      const key = `${update.teamId}\0${update.workItemId}`
      if (duplicateKeys.has(key)) {
        throw new ProjectDataError(
          400,
          'InvalidWorkItemScheduleCascade',
          'A schedule cascade cannot update the same Work Item twice.',
        )
      }
      duplicateKeys.add(key)
    }
    const guardedKeys = new Set<string>()
    for (const guard of guardedRevisions) {
      const key = `${guard.teamId}\0${guard.workItemId}`
      readWorkItemExpectedRevision(guard.expectedRevision)
      if (duplicateKeys.has(key) || guardedKeys.has(key)) {
        throw new ProjectDataError(
          400,
          'InvalidWorkItemScheduleCascade',
          'Cascade revision guards must be unique and cannot duplicate updated Work Items.',
        )
      }
      guardedKeys.add(key)
    }

    const occurredAt = new Date().toISOString()
    const baselineReads = new Map<string, Promise<ActiveProjectScheduleBaseline | null>>()
    const prepared = await Promise.all(updates.map(async (update, sequence) => {
      const expectedRevision = readWorkItemExpectedRevision(update.expectedRevision)
      const beforeIssue = await this.getRequiredTeamIssueItem(
        directoryId,
        update.teamId,
        update.workItemId,
        true,
      )
      if (beforeIssue.revision !== expectedRevision) {
        throw createWorkItemRevisionConflictError()
      }
      const schedule = readWorkItemScheduleInput(update.schedule)
      const dueDate = deriveWorkItemScheduleDueDate(schedule)
      const dueDateChanged = dueDate !== beforeIssue.dueDate
      const afterIssue: TeamIssueItem = {
        ...beforeIssue,
        schemaVersion: WORK_ITEM_SCHEMA_VERSION,
        revision: expectedRevision + 1,
        schedule,
        dueDate,
        ...(dueDateChanged ? { dueDateUpdatedAt: occurredAt } : {}),
        updatedAt: occurredAt,
      }
      const notificationSchedule = createWorkItemNotificationScheduleUpdate(
        directoryId,
        update.teamId,
        update.workItemId,
        afterIssue,
      )
      const eventItem = this.createIssueEventItem({
        directoryId,
        teamId: update.teamId,
        issueId: update.workItemId,
        eventType: 'updated',
        actorUserId,
        summary: 'Issue schedule was updated by a dependency cascade.',
        createdAt: occurredAt,
      })
      const { slip: baselineSlip, fence: baselineFence } = await this.readWorkItemBaselineSlip(
        directoryId,
        update.teamId,
        update.workItemId,
        beforeIssue,
        afterIssue,
        baselineReads,
      )
      const updateMessage = createWorkItemBaselineSlipMessage(baselineSlip) ??
        createWorkItemNotificationMessage(beforeIssue, afterIssue)
      const auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'work-item.schedule-cascade-updated',
        entityType: 'work-item',
        entityId: createTeamIssueAuditEntityId(update.teamId, update.workItemId),
        action: 'schedule-cascade-updated',
        sequence,
        occurredAt,
        summary: formatNotificationMessage(updateMessage, 'en'),
        changes: createAuditFieldChanges(beforeIssue, afterIssue, ['dueDate', 'schedule']),
        metadata: {
          adapter: 'canonical-work-item',
          actorMemberKey: actorUserId,
          teamId: update.teamId,
          issueId: update.workItemId,
          projectId: afterIssue.assignedProjectId,
          deepLink: createTeamIssueDeepLink(update.teamId, update.workItemId),
          notificationTitle: afterIssue.title,
          notificationMessage: updateMessage,
          notificationCandidates: [
            ...createWorkItemNotificationCandidates(beforeIssue, afterIssue),
            ...createWorkItemBaselineSlipCandidates(afterIssue, baselineSlip),
          ],
          ...(baselineSlip ? { baselineSlip } : {}),
          beforeRevision: expectedRevision,
          afterRevision: expectedRevision + 1,
          cascadeSize: updates.length,
        },
      })
      return {
        update,
        expectedRevision,
        afterIssue,
        eventItem,
        auditPut,
        dueDateChanged,
        notificationSchedule,
        baselineFence,
      }
    }))
    // The cascade increments the Planning revision row, so a Planning fence joins that increment.
    const {
      planningFenceEntry,
      otherEntries: authorizationConditionEntries,
    } = separatePlanningFenceEntry(createAuthorizationSnapshotConditionEntries(
      authorizationSnapshot,
    ), this.planningTableName)
    const authorizationConditionChecks = authorizationConditionEntries.map((entry) =>
      entry.transactWriteItem
    )
    const issues = prepared.map((entry) => toTeamIssueResponseItem(entry.afterIssue))
    const response: WorkItemScheduleCascadeResponse = {
      issues,
      confirmedSchedules: issues.map((issue) => ({
        id: issue.id,
        teamId: issue.teamId,
        revision: issue.revision,
        schedule: issue.schedule,
        dueDate: issue.dueDate,
        ...(issue.assignedProjectId
          ? { assignedProjectId: issue.assignedProjectId }
          : {}),
      } satisfies ConfirmedWorkItemSchedule)),
    }
    let idempotencyCompletion: IdempotencyCompletionTransactWrite | undefined
    try {
      idempotencyCompletion = await idempotency?.prepare({
        status: 200,
        body: { workItems: response.confirmedSchedules },
      })
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw new ProjectDataError(
        503,
        'WorkItemScheduleCascadeTransactionUnavailable',
        'The durable schedule confirmation receipt could not be prepared.',
      )
    }
    if (idempotency && !idempotencyCompletion) {
      throw new ProjectDataError(
        503,
        'WorkItemScheduleCascadeTransactionUnavailable',
        'The durable schedule confirmation receipt is not configured.',
      )
    }
    const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = []
    const updateConditionIndexes: number[] = []
    for (const entry of prepared) {
      updateConditionIndexes.push(transactItems.length)
      transactItems.push({
        Update: {
          TableName: this.issueTableName,
          Key: {
            directoryTeamId: createDirectoryTeamId(directoryId, entry.update.teamId),
            issueId: entry.update.workItemId,
          },
          UpdateExpression:
            'SET #schemaVersion = :schemaVersion, #revision = :nextRevision, ' +
            '#schedule = :schedule, #dueDate = :dueDate, #updatedAt = :updatedAt' +
            (entry.dueDateChanged ? ', #dueDateUpdatedAt = :dueDateUpdatedAt' : '') +
            `, ${entry.notificationSchedule.setExpressions.join(', ')}` +
            (entry.notificationSchedule.removeExpressions.length > 0
              ? ` REMOVE ${entry.notificationSchedule.removeExpressions.join(', ')}`
              : ''),
          ExpressionAttributeNames: {
            '#schemaVersion': 'schemaVersion',
            '#revision': 'revision',
            '#schedule': 'schedule',
            '#dueDate': 'dueDate',
            '#updatedAt': 'updatedAt',
            ...(entry.dueDateChanged
              ? { '#dueDateUpdatedAt': 'dueDateUpdatedAt' }
              : {}),
            ...entry.notificationSchedule.expressionAttributeNames,
          },
          ExpressionAttributeValues: {
            ':schemaVersion': WORK_ITEM_SCHEMA_VERSION,
            ':expectedRevision': entry.expectedRevision,
            ':nextRevision': entry.expectedRevision + 1,
            ':schedule': entry.afterIssue.schedule,
            ':dueDate': entry.afterIssue.dueDate,
            ':updatedAt': occurredAt,
            ...(entry.dueDateChanged ? { ':dueDateUpdatedAt': occurredAt } : {}),
            ...entry.notificationSchedule.expressionAttributeValues,
          },
          ConditionExpression:
            'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND ' +
            '#revision = :expectedRevision',
        },
      })
      transactItems.push({
        Put: {
          TableName: this.eventTableName,
          Item: entry.eventItem,
          ConditionExpression:
            'attribute_not_exists(directoryTeamIssueId) AND attribute_not_exists(eventId)',
        },
      })
      if (entry.auditPut) transactItems.push(entry.auditPut)
    }
    const guardedRevisionStartIndex = transactItems.length
    for (const guard of guardedRevisions) {
      transactItems.push({
        ConditionCheck: {
          TableName: this.issueTableName,
          Key: {
            directoryTeamId: createDirectoryTeamId(directoryId, guard.teamId),
            issueId: guard.workItemId,
          },
          ConditionExpression:
            'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND ' +
            '#revision = :expectedRevision',
          ExpressionAttributeNames: { '#revision': 'revision' },
          ExpressionAttributeValues: { ':expectedRevision': guard.expectedRevision },
        },
      })
    }
    const relationConditionStartIndex = transactItems.length
    transactItems.push(...relationGraphConditionChecks)
    const authorizationConditionStartIndex = transactItems.length
    transactItems.push(...authorizationConditionChecks)
    const baselineFenceStartIndex = transactItems.length
    const baselineFences = new Map<string, NonNullable<TransactWriteCommandInput['TransactItems']>[number]>()
    for (const entry of prepared) {
      if (entry.baselineFence) baselineFences.set(entry.baselineFence.key, entry.baselineFence.transactWriteItem)
    }
    transactItems.push(...baselineFences.values())
    if (idempotencyCompletion) {
      transactItems.push(idempotencyCompletion.transactWriteItem)
    }
    const planningRevisionMutation = withPlanningFenceCondition(
      createPlanningRevisionIncrementTransactionItem(
        this.planningTableName,
        directoryId,
        occurredAt,
      ),
      planningFenceEntry,
    )
    const planningRevisionMutationIndex = transactItems.length
    if (planningRevisionMutation) transactItems.push(planningRevisionMutation)
    const planningRevisionFenceBarrierItems = planningRevisionMutation === undefined ? 0 : 1
    if (transactItems.length + planningRevisionFenceBarrierItems > 100) {
      throw new ProjectDataError(
        413,
        'WorkItemScheduleCascadeLimitExceeded',
        'The schedule cascade exceeds the DynamoDB transaction item limit.',
      )
    }

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactItems }))
    } catch (error) {
      throwAuthorizationConditionFailureIfPresent(
        error,
        authorizationConditionStartIndex,
        authorizationConditionEntries,
      )
      if (planningFenceEntry && isTransactionConditionalFailureAt(error, planningRevisionMutationIndex)) {
        throwAuthorizationConditionFailureIfPresent(error, planningRevisionMutationIndex, [planningFenceEntry])
      }
      if (updateConditionIndexes.some((index) => isTransactionConditionalFailureAt(error, index))) {
        throw createWorkItemRevisionConflictError()
      }
      if (guardedRevisions.some((_, index) =>
        isTransactionConditionalFailureAt(error, guardedRevisionStartIndex + index)
      )) {
        throw createWorkItemRevisionConflictError()
      }
      if (relationGraphConditionChecks.some((_, index) =>
        isTransactionConditionalFailureAt(error, relationConditionStartIndex + index)
      )) {
        throw new ProjectDataError(
          409,
          'WorkItemRelationGraphConflict',
          'Work Item relations changed. Reload and try again.',
        )
      }
      if ([...baselineFences.keys()].some((_, index) =>
        isTransactionConditionalFailureAt(error, baselineFenceStartIndex + index)
      )) {
        throw createScheduleBaselineChangedConflictError()
      }
      if (hasTransactionConditionalFailure(error)) {
        throw new ProjectDataError(
          409,
          'WorkItemScheduleCascadeConflict',
          'The schedule cascade changed during confirmation. Reload and try again.',
        )
      }
      if (isAwsNamedError(error, 'TransactionCanceledException')) {
        throw new ProjectDataError(
          503,
          'WorkItemScheduleCascadeTransactionUnavailable',
          'The schedule cascade transaction could not be classified safely. Retry the request.',
        )
      }
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }

    return response
  }

  /**
   * DynamoDB の team issue を更新します。
   */
  async updateTeamIssue(
    directoryId: string,
    teamId: string,
    issueId: string,
    input: UpdateTeamIssueRequestBody,
    actorUserId: string,
    auditContext?: MutationAuditContext,
    idempotency?: WorkItemIdempotencyTransaction,
  ) {
    await this.ensureLocalTables()
    let auditPut: ReturnType<typeof createMutationAuditEventPut> = undefined
    const expectedRevision = readWorkItemExpectedRevision(input.expectedRevision)
    const nextRevision = expectedRevision + 1
    // A caller that also fences the creation generation it read; a Work Item created again under the
    // same ID starts at revision 1 and may share its creation time, so neither alone would keep this
    // update off it (ADR 0149).
    const expectedGeneration = readExpectedWorkItemGeneration(input.expectedGeneration)
    const generationCondition = expectedGeneration === undefined
      ? undefined
      : createWorkItemGenerationCondition(expectedGeneration)
    if (input.authorizationSnapshot && input.planningRevisionFence) {
      throw new ProjectDataError(
        500,
        'InvalidWorkItemAuthorizationFence',
        'A Work Item update cannot contain overlapping authorization fences.',
      )
    }
    const configurationConditionChecks = input.configurationConditionChecks ?? []
    const agentRunTransactItems = input.agentRunTransactItems ?? []
    let agentRunFenceStartIndex: number | undefined
    let baselineFence: WorkItemBaselineSlipRead['fence']
    // The update increments the Planning revision row, and DynamoDB rejects a second operation on
    // that row, so a Planning fence moves into the increment's condition instead.
    const {
      planningFenceEntry,
      otherEntries: authorizationConditionEntries,
    } = separatePlanningFenceEntry(mergeAuthorizationConditionEntries(
      createCallerAuthorizationConditionEntries(input.authorizationConditionChecks),
      [
        ...createAuthorizationSnapshotConditionEntries(input.authorizationSnapshot),
        ...createPlanningRevisionFenceConditionEntries(directoryId, input.planningRevisionFence),
      ],
    ), this.planningTableName)
    let planningRevisionMutationIndex: number | undefined
    const authorizationConditionChecks = authorizationConditionEntries.map((entry) =>
      entry.transactWriteItem
    )
    if ('schedule' in input) readWorkItemScheduleInput(input.schedule)
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    const expressionAttributeNames: Record<string, string> = {
      '#schemaVersion': 'schemaVersion',
      '#revision': 'revision',
      '#updatedAt': 'updatedAt',
      // Only named when the condition uses them: DynamoDB rejects an unused name.
      ...generationCondition?.names,
    }
    const updatedAt = new Date().toISOString()
    const expressionAttributeValues: Record<string, unknown> = {
      ':schemaVersion': WORK_ITEM_SCHEMA_VERSION,
      ':expectedRevision': expectedRevision,
      ':nextRevision': nextRevision,
      ':updatedAt': updatedAt,
      ...generationCondition?.values,
    }
    const setExpressions = [
      '#schemaVersion = :schemaVersion',
      '#revision = :nextRevision',
      '#updatedAt = :updatedAt',
    ]
    const removeExpressions: string[] = []

    if ('title' in input) {
      expressionAttributeNames['#title'] = 'title'
      expressionAttributeValues[':title'] = readWorkItemTitle(input.title)
      setExpressions.push('#title = :title')
    }

    if ('description' in input) {
      const description = readOptionalString(input.description, 'Issue description is invalid.')
      expressionAttributeNames['#description'] = 'description'

      if (description) {
        expressionAttributeValues[':description'] = description
        setExpressions.push('#description = :description')
      } else {
        removeExpressions.push('#description')
      }
    }

    if ('assignedProjectId' in input) {
      const assignedProjectId = readAssignedProjectId(input.assignedProjectId)
      expressionAttributeNames['#assignedProjectId'] = 'assignedProjectId'
      expressionAttributeNames['#directoryProjectId'] = 'directoryProjectId'

      if (assignedProjectId) {
        expressionAttributeValues[':assignedProjectId'] = assignedProjectId
        expressionAttributeValues[':directoryProjectId'] = createDirectoryProjectId(directoryId, assignedProjectId)
        setExpressions.push('#assignedProjectId = :assignedProjectId')
        setExpressions.push('#directoryProjectId = :directoryProjectId')
      } else {
        removeExpressions.push('#assignedProjectId')
        removeExpressions.push('#directoryProjectId')
      }
    }

    if ('assigneeUserId' in input) {
      expressionAttributeNames['#assigneeUserId'] = 'assigneeUserId'
      expressionAttributeValues[':assigneeUserId'] = readTeamIssueAssigneeUserId(input)
      setExpressions.push('#assigneeUserId = :assigneeUserId')
    }

    if ('contributorAssignments' in input) {
      const contributorAssignments = readNormalizedContributorAssignments(input.contributorAssignments)
      expressionAttributeNames['#contributorAssignments'] = 'contributorAssignments'
      if (contributorAssignments.length > 0) {
        expressionAttributeValues[':contributorAssignments'] = contributorAssignments
        setExpressions.push('#contributorAssignments = :contributorAssignments')
      } else {
        removeExpressions.push('#contributorAssignments')
      }
    }

    if ('acceptanceCriteria' in input) {
      // An empty list is stored as an absent attribute, like contributors.
      expressionAttributeNames['#acceptanceCriteria'] = 'acceptanceCriteria'
      if (Array.isArray(input.acceptanceCriteria) && input.acceptanceCriteria.length === 0) {
        removeExpressions.push('#acceptanceCriteria')
      } else {
        expressionAttributeValues[':acceptanceCriteria'] = readNormalizedAcceptanceCriteria(input.acceptanceCriteria)
        setExpressions.push('#acceptanceCriteria = :acceptanceCriteria')
      }
    }

    if ('remainingEffortMinutes' in input) {
      const remainingEffortMinutes = readOptionalEffortMinutes(input.remainingEffortMinutes)
      expressionAttributeNames['#remainingEffortMinutes'] = 'remainingEffortMinutes'
      if (remainingEffortMinutes === undefined) {
        removeExpressions.push('#remainingEffortMinutes')
      } else {
        expressionAttributeValues[':remainingEffortMinutes'] = remainingEffortMinutes
        setExpressions.push('#remainingEffortMinutes = :remainingEffortMinutes')
      }
    }

    if ('progressPercent' in input) {
      const progressPercent = readOptionalProgressPercent(input.progressPercent)
      expressionAttributeNames['#progressPercent'] = 'progressPercent'
      if (progressPercent === undefined) {
        removeExpressions.push('#progressPercent')
      } else {
        expressionAttributeValues[':progressPercent'] = progressPercent
        setExpressions.push('#progressPercent = :progressPercent')
      }
    }

    if ('workflowStatusId' in input) {
      expressionAttributeNames['#workflowStatusId'] = 'workflowStatusId'
      expressionAttributeValues[':workflowStatusId'] = readWorkflowStatusId(input.workflowStatusId)
      setExpressions.push('#workflowStatusId = :workflowStatusId')
    }

    if ('workItemTypeId' in input) {
      expressionAttributeNames['#workItemTypeId'] = 'workItemTypeId'
      expressionAttributeValues[':workItemTypeId'] = readWorkItemTypeId(input.workItemTypeId)
      setExpressions.push('#workItemTypeId = :workItemTypeId')
    }

    if ('statusCategory' in input) {
      expressionAttributeNames['#statusCategory'] = 'statusCategory'
      expressionAttributeValues[':statusCategory'] = readWorkflowStatusCategory(input.statusCategory)
      setExpressions.push('#statusCategory = :statusCategory')
    }

    if ('workflowSchemaVersion' in input || 'workflowStatusId' in input || 'customFieldValues' in input) {
      expressionAttributeNames['#workflowSchemaVersion'] = 'workflowSchemaVersion'
      expressionAttributeValues[':workflowSchemaVersion'] = readWorkflowSchemaVersion(
        input.workflowSchemaVersion,
      )
      setExpressions.push('#workflowSchemaVersion = :workflowSchemaVersion')
    }

    if ('customFieldValues' in input) {
      expressionAttributeNames['#customFieldValues'] = 'customFieldValues'
      expressionAttributeValues[':customFieldValues'] = readCustomFieldValues(input.customFieldValues)
      setExpressions.push('#customFieldValues = :customFieldValues')
    }

    if ('priority' in input) {
      expressionAttributeNames['#priority'] = 'priority'
      expressionAttributeValues[':priority'] = readWorkItemPriority(input.priority)
      setExpressions.push('#priority = :priority')
    }

    if ('archivedAt' in input) {
      const archivedAt = readOptionalString(input.archivedAt, 'Issue archive timestamp is invalid.')
      expressionAttributeNames['#archivedAt'] = 'archivedAt'
      expressionAttributeNames['#archivedBy'] = 'archivedBy'

      if (archivedAt) {
        if (!Number.isFinite(Date.parse(archivedAt))) {
          throw new ProjectDataError(400, 'InvalidProjectWrite', 'Issue archive timestamp is invalid.')
        }
        expressionAttributeValues[':archivedAt'] = new Date(archivedAt).toISOString()
        expressionAttributeValues[':archivedBy'] = readRequiredString(
          input.archivedBy ?? actorUserId,
          'Issue archive actor is required.',
        )
        setExpressions.push('#archivedAt = :archivedAt')
        setExpressions.push('#archivedBy = :archivedBy')
      } else {
        removeExpressions.push('#archivedAt')
        removeExpressions.push('#archivedBy')
      }
    }

    try {
      const beforeIssue = await this.getRequiredTeamIssueItem(directoryId, teamId, issueId, true)
      if (beforeIssue.revision !== expectedRevision) {
        throw createWorkItemRevisionConflictError()
      }
      if (input.originReview) {
        if (!beforeIssue.origin) {
          throw new ProjectDataError(
            409,
            'WorkItemOriginNotExternal',
            'A member wrote this Work Item, so its text needs no check.',
          )
        }
        // The first check stays; checking again changes nothing.
        if (!beforeIssue.origin.review) {
          expressionAttributeNames['#origin'] = 'origin'
          expressionAttributeValues[':origin'] = { ...beforeIssue.origin, review: input.originReview }
          setExpressions.push('#origin = :origin')
        }
      }
      if (input.textSource) {
        const titleChanged = 'title' in input && expressionAttributeValues[':title'] !== beforeIssue.title
        const descriptionChanged = 'description' in input &&
          (expressionAttributeValues[':description'] ?? '') !== (beforeIssue.description ?? '')
        const nextOrigin = !titleChanged && !descriptionChanged
          ? undefined
          : input.textSource === 'connector'
            ? deriveConnectorSyncWorkItemOrigin(beforeIssue.origin)
            : beforeIssue.origin?.review
              ? deriveApiTextChangeWorkItemOrigin(beforeIssue.origin)
              : undefined
        if (nextOrigin) {
          expressionAttributeNames['#origin'] = 'origin'
          expressionAttributeValues[':origin'] = nextOrigin
          setExpressions.push('#origin = :origin')
        }
      }
      const schedule = 'schedule' in input
        ? readWorkItemScheduleInput(input.schedule)
        : beforeIssue.schedule
      expressionAttributeNames['#dueDate'] = 'dueDate'
      expressionAttributeNames['#schedule'] = 'schedule'
      expressionAttributeValues[':dueDate'] = deriveWorkItemScheduleDueDate(schedule)
      expressionAttributeValues[':schedule'] = schedule
      setExpressions.push('#dueDate = :dueDate')
      setExpressions.push('#schedule = :schedule')
      if (expressionAttributeValues[':dueDate'] !== beforeIssue.dueDate) {
        expressionAttributeNames['#dueDateUpdatedAt'] = 'dueDateUpdatedAt'
        expressionAttributeValues[':dueDateUpdatedAt'] = expressionAttributeValues[':updatedAt']
        setExpressions.push('#dueDateUpdatedAt = :dueDateUpdatedAt')
      }
      if (
        'priority' in input &&
        expressionAttributeValues[':priority'] !== beforeIssue.priority
      ) {
        expressionAttributeNames['#priorityUpdatedAt'] = 'priorityUpdatedAt'
        expressionAttributeValues[':priorityUpdatedAt'] = expressionAttributeValues[':updatedAt']
        setExpressions.push('#priorityUpdatedAt = :priorityUpdatedAt')
      }
      const nextStatusCategory = expressionAttributeValues[':statusCategory'] === undefined
        ? beforeIssue.statusCategory
        : readWorkflowStatusCategory(expressionAttributeValues[':statusCategory'])
      const completionTransition =
        beforeIssue.statusCategory !== 'completed' && nextStatusCategory === 'completed'
      const leavesCompletion =
        beforeIssue.statusCategory === 'completed' && nextStatusCategory !== 'completed'
      if (completionTransition) {
        expressionAttributeNames['#customerCompletionPreparationAt'] =
          'customerCompletionPreparationAt'
        expressionAttributeNames['#customerCompletionPreparationRevision'] =
          'customerCompletionPreparationRevision'
        expressionAttributeValues[':customerCompletionPreparationAt'] = updatedAt
        expressionAttributeValues[':customerCompletionPreparationRevision'] = nextRevision
        setExpressions.push(
          '#customerCompletionPreparationAt = :customerCompletionPreparationAt',
          '#customerCompletionPreparationRevision = :customerCompletionPreparationRevision',
        )
      }
      const nextArchivedAt = 'archivedAt' in input
        ? expressionAttributeValues[':archivedAt']
        : beforeIssue.archivedAt
      if (
        isClosedWorkItemState(beforeIssue.statusCategory, beforeIssue.archivedAt) &&
        !isClosedWorkItemState(nextStatusCategory, nextArchivedAt)
      ) {
        // Overdue escalations are keyed by this time, so a reopened item escalates again.
        expressionAttributeNames['#reopenedAt'] = 'reopenedAt'
        expressionAttributeValues[':reopenedAt'] = updatedAt
        setExpressions.push('#reopenedAt = :reopenedAt')
      }
      if (leavesCompletion) {
        expressionAttributeNames['#customerCompletionPreparationAt'] =
          'customerCompletionPreparationAt'
        expressionAttributeNames['#customerCompletionPreparationRevision'] =
          'customerCompletionPreparationRevision'
        removeExpressions.push(
          '#customerCompletionPreparationAt',
          '#customerCompletionPreparationRevision',
        )
      }
      const actualDateUpdate = createWorkItemActualDateUpdate(
        beforeIssue,
        nextStatusCategory,
        workItemScheduleInstantToLocalDate(
          readActualDateTransitionAt(input.actualDateTransitionAt, updatedAt),
          schedule.calendarPolicy,
        ),
        input.actualDateCorrection,
      )
      for (const field of WORK_ITEM_ACTUAL_DATE_FIELDS) {
        if (actualDateUpdate[field] === beforeIssue[field]) continue
        expressionAttributeNames[`#${field}`] = field
        const value = actualDateUpdate[field]
        if (value === undefined) {
          removeExpressions.push(`#${field}`)
        } else {
          expressionAttributeValues[`:${field}`] = value
          setExpressions.push(`#${field} = :${field}`)
        }
      }
      const notificationSchedule = createWorkItemNotificationScheduleUpdate(
        directoryId,
        teamId,
        issueId,
        {
          archivedAt: nextArchivedAt,
          statusCategory: nextStatusCategory,
          dueDate: expressionAttributeValues[':dueDate'],
        },
      )
      Object.assign(expressionAttributeNames, notificationSchedule.expressionAttributeNames)
      Object.assign(expressionAttributeValues, notificationSchedule.expressionAttributeValues)
      setExpressions.push(...notificationSchedule.setExpressions)
      removeExpressions.push(...notificationSchedule.removeExpressions)
      const updateExpression = [
        `SET ${setExpressions.join(', ')}`,
        removeExpressions.length > 0 ? `REMOVE ${removeExpressions.join(', ')}` : undefined,
      ].filter(isDefined).join(' ')
      const archivedAt = expressionAttributeValues[':archivedAt']
      if (
        archivedAt !== undefined &&
        !isCanonicalWorkItemArchiveWindow(
          beforeIssue.createdAt,
          archivedAt,
          expressionAttributeValues[':updatedAt'],
        )
      ) {
        throw new ProjectDataError(
          400,
          'InvalidProjectWrite',
          'Issue archive timestamp is invalid.',
        )
      }
      const afterIssue = {
        ...beforeIssue,
        schemaVersion: WORK_ITEM_SCHEMA_VERSION,
        revision: nextRevision,
        updatedAt: expressionAttributeValues[':updatedAt'] as string,
      }
      for (const [placeholder, field] of Object.entries(expressionAttributeNames)) {
        if (field === 'schemaVersion' || field === 'revision' || field === 'updatedAt') {
          continue
        }

        const value = expressionAttributeValues[`:${field}`]
        if (value !== undefined) {
          Reflect.set(afterIssue, field, value)
        } else if (removeExpressions.includes(placeholder)) {
          Reflect.deleteProperty(afterIssue, field)
        }
      }
      const auditBeforeIssue = {
        ...beforeIssue,
        workItemTypeId: beforeIssue.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID,
      }
      const auditAfterIssue = {
        ...afterIssue,
        workItemTypeId: afterIssue.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID,
      }
      const eventItem = this.createIssueEventItem({
        directoryId,
        teamId,
        issueId,
        eventType: 'updated',
        actorUserId,
        summary: input.completionGateOverridden
          ? createCompletionGateOverrideSummary(input.completionGateOverridden)
          : 'Issue was updated.',
        createdAt: expressionAttributeValues[':updatedAt'] as string,
      })
      const baselineRead = await this.readWorkItemBaselineSlip(
        directoryId,
        teamId,
        issueId,
        beforeIssue,
        afterIssue,
      )
      const baselineSlip = baselineRead.slip
      baselineFence = baselineRead.fence
      const updateMessage = createWorkItemBaselineSlipMessage(baselineSlip) ??
        createWorkItemNotificationMessage(beforeIssue, afterIssue)
      auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'work-item.updated',
        entityType: 'work-item',
        entityId: createTeamIssueAuditEntityId(teamId, issueId),
        action: 'updated',
        occurredAt: expressionAttributeValues[':updatedAt'] as string,
        summary: formatNotificationMessage(updateMessage, 'en'),
        changes: createAuditFieldChanges(auditBeforeIssue, auditAfterIssue, [
          'title',
          'description',
          'assignedProjectId',
          'assigneeUserId',
          'contributorAssignments',
          'acceptanceCriteria',
          'workflowStatusId',
          'statusCategory',
          'workItemTypeId',
          'customFieldValues',
          'dueDate',
          'schedule',
          'remainingEffortMinutes',
          'progressPercent',
          'priority',
          'actualStartDate',
          'actualEndDate',
          'archivedAt',
          'archivedBy',
          'origin',
        ]),
        metadata: {
          adapter: 'canonical-work-item',
          actorMemberKey: actorUserId,
          teamId,
          issueId,
          projectId: afterIssue.assignedProjectId,
          deepLink: createTeamIssueDeepLink(teamId, issueId),
          notificationTitle: afterIssue.title,
          notificationMessage: updateMessage,
          notificationCandidates: [
            ...createWorkItemNotificationCandidates(beforeIssue, afterIssue),
            ...createWorkItemBaselineSlipCandidates(afterIssue, baselineSlip),
          ],
          ...(baselineSlip ? { baselineSlip } : {}),
          beforeRevision: expectedRevision,
          afterRevision: nextRevision,
          ...(completionTransition ? { completionTransition: true } : {}),
          ...(leavesCompletion ? { completionReopened: true } : {}),
          ...(input.actualDateCorrection ? { actualDateCorrection: true } : {}),
          ...(input.originReview ? { originReviewed: true } : {}),
          ...(input.completionGateOverridden
            ? {
                completionGateOverride: {
                  reason: input.completionGateOverridden.reason,
                  conditions: [...input.completionGateOverridden.conditions],
                },
              }
            : {}),
        },
      })
      const idempotencyCompletion = await idempotency?.prepare({
        status: 200,
        body: toTeamIssueResponseItem(afterIssue),
      })
      const planningRevisionMutation = withPlanningFenceCondition(
        createPlanningRevisionIncrementTransactionItem(
          this.planningTableName,
          directoryId,
          updatedAt,
        ),
        planningFenceEntry,
      )
      planningRevisionMutationIndex = 2 + (auditPut ? 1 : 0) + configurationConditionChecks.length +
        authorizationConditionChecks.length + (idempotencyCompletion ? 1 : 0)
      agentRunFenceStartIndex = planningRevisionMutationIndex + (planningRevisionMutation ? 1 : 0)
      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: this.issueTableName,
                Key: {
                  directoryTeamId,
                  issueId,
                },
                UpdateExpression: updateExpression,
                ExpressionAttributeNames: expressionAttributeNames,
                ExpressionAttributeValues: expressionAttributeValues,
                ConditionExpression:
                  'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND ' +
                  '#revision = :expectedRevision' +
                  (generationCondition === undefined ? '' : ` AND ${generationCondition.expression}`),
              },
            },
            {
              Put: {
                TableName: this.eventTableName,
                Item: eventItem,
                ConditionExpression: 'attribute_not_exists(directoryTeamIssueId) AND attribute_not_exists(eventId)',
              },
            },
            ...(auditPut ? [auditPut] : []),
            ...configurationConditionChecks,
            ...authorizationConditionChecks,
            ...(idempotencyCompletion
              ? [idempotencyCompletion.transactWriteItem]
              : []),
            ...(planningRevisionMutation ? [planningRevisionMutation] : []),
            ...agentRunTransactItems,
            ...(baselineFence ? [baselineFence.transactWriteItem] : []),
            // Unconditional and last, so they never shift the cancellation indexes above.
            ...createWorkItemMemberIndexTransactItems(
              this.issueTableName,
              directoryId,
              teamId,
              issueId,
              beforeIssue,
              afterIssue,
            ),
            // Last, so the requester notification never shifts the cancellation indexes above.
            ...(completionTransition
              ? this.createSourceRequesterNotificationItems(
                  directoryId,
                  afterIssue,
                  'completed',
                  actorUserId,
                  afterIssue.updatedAt,
                  `${teamId}:${issueId}:${nextRevision}`,
                  auditContext?.correlationId,
                )
              : []),
          ],
        }),
      )

      return {
        issue: toTeamIssueResponseItem(afterIssue),
      } satisfies UpdateTeamIssueResponse
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) {
        throw new ProjectDataError(404, 'TeamIssueNotFound', 'Issue was not found.')
      }
      const fenceStartIndex = agentRunFenceStartIndex
      if (
        fenceStartIndex !== undefined &&
        agentRunTransactItems.some((_, index) =>
          isTransactionConditionalFailureAt(error, fenceStartIndex + index)
        )
      ) {
        throw createAgentRunFenceConflictError()
      }
      if (
        baselineFence &&
        fenceStartIndex !== undefined &&
        isTransactionConditionalFailureAt(error, fenceStartIndex + agentRunTransactItems.length)
      ) {
        throw createScheduleBaselineChangedConflictError()
      }

      const cancellationReasonsMissing =
        isAwsNamedError(error, 'TransactionCanceledException') &&
        (
          !isRecord(error) ||
          !Array.isArray(error.CancellationReasons) ||
          error.CancellationReasons.length === 0
        )

      const configurationConditionStartIndex = resolveConfigurationConditionStartIndex(
        2,
        auditPut,
      )
      const authorizationConditionStartIndex =
        configurationConditionStartIndex + configurationConditionChecks.length
      throwAuthorizationConditionFailureIfPresent(
        error,
        authorizationConditionStartIndex,
        authorizationConditionEntries,
      )
      if (
        planningFenceEntry &&
        planningRevisionMutationIndex !== undefined &&
        isTransactionConditionalFailureAt(error, planningRevisionMutationIndex)
      ) {
        throwAuthorizationConditionFailureIfPresent(error, planningRevisionMutationIndex, [planningFenceEntry])
      }
      if (configurationConditionChecks.some((_, index) =>
        isTransactionConditionalFailureAt(error, configurationConditionStartIndex + index)
      )) {
        throw createWorkItemConfigurationRevisionConflictError()
      }

      if (isTransactionConditionalFailureAt(error, 0) || cancellationReasonsMissing) {
        let latestIssue: TeamIssueItem

        try {
          latestIssue = await this.getRequiredTeamIssueItem(directoryId, teamId, issueId, true)
        } catch (readError) {
          if (readError instanceof ProjectDataError && readError.code === 'TeamIssueNotFound') {
            throw readError
          }

          if (readError instanceof ProjectDataError) {
            throw readError
          }

          throw toProjectDataError(readError)
        }

        // A Work Item created again under this ID is another Work Item, whatever revision it carries,
        // so the caller must read it again; that is the answer a revision that moved on gives, and the
        // only one a caller of the generation fence can act on (ADR 0149).
        if (
          latestIssue.revision !== expectedRevision ||
          (expectedGeneration !== undefined &&
            (latestIssue.createdAt !== expectedGeneration.createdAt || latestIssue.key !== expectedGeneration.key))
        ) {
          throw createWorkItemRevisionConflictError()
        }

        if (isTransactionConditionalFailureAt(error, 0)) {
          throw createProjectDataConflictError()
        }
      }

      if (hasTransactionConditionalFailure(error)) {
        throw createProjectDataConflictError()
      }

      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * DynamoDB の canonical Work Item を revision 条件付きで削除し、同じ transaction に
   * immutable audit event を保存します。
   */
  async deleteTeamIssue(
    directoryId: string,
    teamId: string,
    issueId: string,
    expectedRevision: number,
    actorUserId: string,
    auditContext?: MutationAuditContext,
    idempotency?: WorkItemIdempotencyTransaction,
    deletionFences: readonly NamedWorkItemDeletionFence[] = [],
    authorizationConditionChecks:
      NonNullable<TransactWriteCommandInput['TransactItems']> = [],
    authorizationSnapshot?: WorkItemAuthorizationSnapshot,
  ) {
    await this.ensureLocalTables()
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    const beforeIssue = await this.getRequiredTeamIssueItem(directoryId, teamId, issueId, true)

    if (beforeIssue.revision !== expectedRevision) {
      throw createWorkItemRevisionConflictError()
    }

    const occurredAt = new Date().toISOString()
    const auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
      directoryId,
      eventType: 'work-item.deleted',
      entityType: 'work-item',
      entityId: createTeamIssueAuditEntityId(teamId, issueId),
      action: 'deleted',
      occurredAt,
      summary: 'Work Item was deleted.',
      changes: createAuditFieldChanges(beforeIssue, undefined, [
        'title',
        'description',
        'assignedProjectId',
        'assigneeUserId',
        'workflowStatusId',
        'statusCategory',
        'customFieldValues',
        'dueDate',
        'schedule',
        'priority',
      ]),
      metadata: {
        adapter: 'canonical-work-item',
        actorMemberKey: actorUserId,
        teamId,
        issueId,
        projectId: beforeIssue.assignedProjectId,
        notificationTitle: beforeIssue.title,
        beforeRevision: expectedRevision,
      },
    })
    const idempotencyCompletion = await idempotency?.prepare({
      status: 204,
      body: null,
    })
    // The delete increments the Planning revision row, so a Planning fence joins that increment.
    const {
      planningFenceEntry,
      otherEntries: snapshotConditionEntries,
    } = separatePlanningFenceEntry(
      createAuthorizationSnapshotConditionEntries(authorizationSnapshot),
      this.planningTableName,
    )
    const planningRevisionMutation = withPlanningFenceCondition(
      createPlanningRevisionIncrementTransactionItem(
        this.planningTableName,
        directoryId,
        occurredAt,
      ),
      planningFenceEntry,
    )
    const effectiveAuthorizationConditionChecks = [
      ...authorizationConditionChecks,
      ...snapshotConditionEntries.map((entry) => entry.transactWriteItem),
    ]

    const deletionItems: WorkItemTransactWriteItem[] = [
      {
        Delete: {
          TableName: this.issueTableName,
          Key: { directoryTeamId, issueId },
          ConditionExpression:
            'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND #revision = :expectedRevision',
          ExpressionAttributeNames: { '#revision': 'revision' },
          ExpressionAttributeValues: { ':expectedRevision': expectedRevision },
        },
      },
      ...deletionFences.map((fence) => fence.transactWriteItem),
      ...(auditPut ? [auditPut] : []),
      ...effectiveAuthorizationConditionChecks,
      ...(idempotencyCompletion
        ? [idempotencyCompletion.transactWriteItem]
        : []),
      ...(planningRevisionMutation ? [planningRevisionMutation] : []),
    ]
    const memberIndexDeletes = createWorkItemMemberIndexTransactItems(
      this.issueTableName,
      directoryId,
      teamId,
      issueId,
      beforeIssue,
      undefined,
    )
    // The index Deletes ride in the transaction when they fit. Otherwise they run after the commit:
    // a leftover index row only makes Focus read a Work Item that no longer exists, which it drops.
    const memberIndexDeletesInline =
      deletionItems.length + memberIndexDeletes.length <= WORK_ITEM_TRANSACT_WRITE_ITEM_LIMIT

    try {
      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: [
            ...deletionItems,
            // Unconditional and last, so they never shift the cancellation indexes above.
            ...(memberIndexDeletesInline ? memberIndexDeletes : []),
          ],
        }),
      )
      if (!memberIndexDeletesInline) {
        await this.deleteMemberIndexRowsAfterCommit(directoryTeamId, issueId, memberIndexDeletes)
      }

      return { issue: toTeamIssueResponseItem(beforeIssue) }
    } catch (error) {
      const authorizationConditionStartIndex =
        1 + deletionFences.length + (auditPut === undefined ? 0 : 1)
      const planningRevisionMutationIndex = authorizationConditionStartIndex +
        effectiveAuthorizationConditionChecks.length + (idempotencyCompletion ? 1 : 0)
      if (
        effectiveAuthorizationConditionChecks.some((_, index) =>
          isTransactionConditionalFailureAt(error, authorizationConditionStartIndex + index)
        ) ||
        (planningFenceEntry && isTransactionConditionalFailureAt(error, planningRevisionMutationIndex))
      ) {
        throw createWorkItemAuthorizationChangedError()
      }

      const canonicalIssueConditionFailed = isTransactionConditionalFailureAt(error, 0)
      const cancellationReasonsMissing =
        isAwsNamedError(error, 'TransactionCanceledException') &&
        (
          !isRecord(error) ||
          !Array.isArray(error.CancellationReasons) ||
          error.CancellationReasons.length === 0
        )
      if (canonicalIssueConditionFailed || cancellationReasonsMissing) {
        try {
          const latestIssue = await this.getRequiredTeamIssueItem(
            directoryId,
            teamId,
            issueId,
            true,
          )
          if (latestIssue.revision !== expectedRevision) {
            throw createWorkItemRevisionConflictError()
          }
        } catch (readError) {
          if (readError instanceof ProjectDataError) {
            throw readError
          }
          throw toProjectDataError(readError)
        }
      }

      for (const [index, fence] of deletionFences.entries()) {
        if (isTransactionConditionalFailureAt(error, 1 + index)) {
          throw createWorkItemDeletionFenceConflictError(fence.kind)
        }
      }

      if (isAwsNamedError(error, 'TransactionCanceledException')) {
        throw createWorkItemDeletionTransactionUnavailableError()
      }

      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Deletes member index rows after a Work Item delete committed without them.
   *
   * One transaction checks that the canonical row is still absent and deletes the index rows, so a
   * Work Item re-created under the same ID keeps the index rows its create wrote. It is a
   * `TransactWriteItems` call, which the Planning fence barrier admits. Best effort: a row left
   * behind only points Focus at a missing Work Item, which the reference read leaves out, so a
   * failure here does not fail the committed delete.
   *
   * @param directoryTeamId - Partition key of the deleted canonical row.
   * @param issueId - Sort key of the deleted canonical row.
   * @param items - Unconditional index Delete actions from the delete transaction.
   */
  private async deleteMemberIndexRowsAfterCommit(
    directoryTeamId: string,
    issueId: string,
    items: readonly WorkItemTransactWriteItem[],
  ) {
    for (let attempt = 0; attempt < WORK_ITEM_BATCH_GET_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await sleep(WORK_ITEM_BATCH_GET_RETRY_BASE_MS * 2 ** (attempt - 1))
      try {
        await this.documentClient.send(new TransactWriteCommand({
          TransactItems: [
            {
              ConditionCheck: {
                TableName: this.issueTableName,
                Key: { directoryTeamId, issueId },
                ConditionExpression: 'attribute_not_exists(directoryTeamId)',
              },
            },
            ...items,
          ],
        }))
        return
      } catch (error) {
        // A re-created Work Item owns the rows now; anything else is retried, then left behind.
        if (isTransactionConditionalFailureAt(error, 0)) return
      }
    }
  }

  private async hasTeamIssueItem(directoryId: string, teamId: string, issueId: string) {
    try {
      await this.getRequiredTeamIssueItem(directoryId, teamId, issueId, true)

      return true
    } catch (error) {
      if (error instanceof ProjectDataError && error.code === 'TeamIssueNotFound') {
        return false
      }

      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Resolves a Work Item key to the Team and Work Item that hold it.
   *
   * The caller must still authorize the returned Team and the Work Item's Project before it
   * reveals anything about the Work Item.
   *
   * @param directoryId - Workspace ID.
   * @param key - Untrusted key text; lowercase is accepted.
   * @returns The key location, or `undefined` when the text is not a key or no Work Item holds it.
   */
  async getWorkItemKeyLocation(
    directoryId: string,
    key: string,
  ): Promise<WorkItemKeyLocation | undefined> {
    await this.ensureLocalTables()
    const parsed = parseWorkItemKey(key)
    if (!parsed) return undefined
    try {
      return await readWorkItemKeyLocation(
        this.documentClient,
        this.issueTableName,
        directoryId,
        parsed.key,
      )
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Lists the key prefixes reserved in a Workspace with their Teams.
   *
   * The caller must keep only the Teams it may reveal before returning the prefixes.
   *
   * @param directoryId - Workspace ID.
   * @returns Every prefix reservation of the Workspace.
   */
  async listWorkItemKeyPrefixes(directoryId: string): Promise<WorkItemKeyPrefixAssignment[]> {
    await this.ensureLocalTables()
    try {
      return await listWorkItemKeyPrefixes(this.documentClient, this.issueTableName, directoryId)
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Reads a Team's current key prefix and earlier prefixes.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @returns The Team's prefix state.
   */
  async getTeamWorkItemKeyPrefix(directoryId: string, teamId: string): Promise<TeamWorkItemKeyPrefixState> {
    await this.ensureLocalTables()
    try {
      return await readTeamWorkItemKeyPrefixState(this.documentClient, this.issueTableName, directoryId, teamId)
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Sets the key prefix of a Team's new Work Items.
   *
   * @param input - Team, prefixes, time, and the authorization and audit transaction items.
   * @returns The Team's prefix state after the change.
   */
  async changeTeamWorkItemKeyPrefix(input: ChangeTeamWorkItemKeyPrefixInput): Promise<TeamWorkItemKeyPrefixState> {
    await this.ensureLocalTables()
    try {
      return await changeTeamWorkItemKeyPrefix(this.documentClient, this.issueTableName, input)
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Reads one Work Item row with a strongly consistent read.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param issueId - Work Item ID.
   * @returns The canonical row, or `undefined` when it does not exist.
   */
  private async findTeamIssueItem(
    directoryId: string,
    teamId: string,
    issueId: string,
  ): Promise<TeamIssueItem | undefined> {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.issueTableName,
      Key: { directoryTeamId: createDirectoryTeamId(directoryId, teamId), issueId },
      ConsistentRead: true,
    }))
    return response.Item === undefined ? undefined : toTeamIssueItem(response.Item)
  }

  /**
   * Allocates the key of a new Work Item and picks its ID.
   *
   * A caller-chosen ID (idempotent import, API, Triage, or Request conversion) is kept. When a
   * Work Item already has that ID, the create is a retry: no key is allocated, so retries do not
   * use up numbers, and the create transaction is sent with a condition that never inserts, so it
   * replays as before even when the Work Item is deleted between this read and the transaction. Otherwise the ID is the lowercase key, and a number whose ID an older title-based
   * Work Item already uses is skipped.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @param fixedIssueId - Caller-chosen Work Item ID, if any.
   * @param now - ISO 8601 instant of the create.
   * @returns The Work Item ID and its key; no key for the retry of an existing Work Item.
   */
  private async allocateCreatedWorkItemIdentity(
    directoryId: string,
    teamId: string,
    fixedIssueId: string | undefined,
    now: string,
  ): Promise<{ issueId: string; key?: ParsedWorkItemKey }> {
    if (
      fixedIssueId !== undefined &&
      await this.findTeamIssueItem(directoryId, teamId, fixedIssueId)
    ) {
      return { issueId: fixedIssueId }
    }
    for (let attempt = 0; attempt < CREATED_WORK_ITEM_ID_ATTEMPT_LIMIT; attempt += 1) {
      const key = await allocateWorkItemKey(
        this.documentClient,
        this.issueTableName,
        directoryId,
        teamId,
        now,
      )
      if (fixedIssueId !== undefined) return { issueId: fixedIssueId, key }
      const issueId = key.key.toLowerCase()
      if (!await this.findTeamIssueItem(directoryId, teamId, issueId)) return { issueId, key }
    }
    throw new ProjectDataError(
      503,
      'WorkItemKeyAllocationUnavailable',
      'A Work Item key could not be allocated. Retry the request.',
    )
  }

  /**
   * Picks the sort order that places a new Work Item after every existing one in its Team.
   *
   * Reads only the highest entry of the sort-order index instead of the whole Team. The index is
   * eventually consistent, so two creates in quick succession can share a sort order; list reads
   * already break such ties by Work Item ID.
   *
   * @param directoryId - Workspace ID.
   * @param teamId - Team ID.
   * @returns Ten more than the current highest sort order, or 10 for an empty Team.
   */
  private async readNextTeamIssueSortOrder(directoryId: string, teamId: string): Promise<number> {
    const response = await this.documentClient.send(new QueryCommand({
      TableName: this.issueTableName,
      IndexName: 'TeamIssueSortOrderIndex',
      KeyConditionExpression: 'directoryTeamId = :directoryTeamId',
      ExpressionAttributeValues: {
        ':directoryTeamId': createDirectoryTeamId(directoryId, teamId),
      },
      ScanIndexForward: false,
      Limit: 1,
    }))
    const highest: unknown = response.Items?.[0]?.sortOrder
    if (highest === undefined) return 10
    if (typeof highest !== 'number' || !Number.isFinite(highest)) {
      throw new ProjectDataError(503, 'InvalidTeamIssue', 'Team issue item is missing or invalid.')
    }
    return (Math.floor(highest / 10) + 1) * 10
  }

  /**
   * Returns the Work Item an earlier create with the same deterministic ID already stored.
   *
   * @param directoryId - Workspace directory that owns the Team partition.
   * @param teamId - Team the create targets.
   * @param issueId - Deterministic Work Item ID derived from the Idempotency-Key.
   * @param requestDigest - Digest of the create body sent with that key.
   * @returns The stored Work Item, or undefined when no create with that ID was stored.
   * @throws ProjectDataError 409 when the stored Work Item came from a different body.
   */
  async findIdempotentTeamIssueCreate(
    directoryId: string,
    teamId: string,
    issueId: string,
    requestDigest: string,
  ): Promise<CreateTeamIssueResponse | undefined> {
    await this.ensureLocalTables()
    // The route calls this lookup directly, so an AWS SDK error is classified here as the
    // create path classifies it.
    const existing = await this.findTeamIssueItem(directoryId, teamId, issueId).catch((error: unknown) => {
      throw error instanceof ProjectDataError ? error : toProjectDataError(error)
    })
    if (!existing) return undefined
    if (existing.importRequestDigest === requestDigest) {
      return { issue: toTeamIssueResponseItem(existing) } satisfies CreateTeamIssueResponse
    }
    throw new ProjectDataError(
      409,
      'IdempotentWorkItemCreateConflict',
      'The deterministic Work Item ID belongs to another request.',
    )
  }

  private async getRequiredTeamIssueItem(
    directoryId: string,
    teamId: string,
    issueId: string,
    consistentRead = false,
  ) {
    const response = await this.documentClient.send(
      new GetCommand({
        TableName: this.issueTableName,
        Key: {
          directoryTeamId: createDirectoryTeamId(directoryId, teamId),
          issueId,
        },
        ConsistentRead: consistentRead,
      }),
    )

    if (!response.Item) {
      throw new ProjectDataError(404, 'TeamIssueNotFound', 'Issue was not found.')
    }

    return toTeamIssueItem(response.Item)
  }

  /**
   * Queries one Team partition, optionally resuming a strongly consistent read.
   *
   * @param directoryId - Workspace directory that owns the Team partition.
   * @param teamId - Team whose Work Items are read.
   * @param options - Read limit, consistency, archive, type, and continuation options.
   * @returns Matching rows and the continuation when `limit` stopped a consistent read early.
   */
  private async queryTeamIssueItems(
    directoryId: string,
    teamId: string,
    options: WorkItemListReadOptions = {},
  ): Promise<{ items: TeamIssueItem[]; nextStartAfterIssueId?: string }> {
    const items: TeamIssueItem[] = []
    const limit = normalizeWorkItemListReadLimit(options.limit)
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    if (options.startAfterIssueId !== undefined && !options.consistentRead) {
      throw new ProjectDataError(
        500,
        'InvalidWorkItemListRead',
        'Work Item list continuation requires a consistent base-table read.',
      )
    }
    let exclusiveStartKey: Record<string, unknown> | undefined = options.startAfterIssueId
      ? { directoryTeamId, issueId: options.startAfterIssueId }
      : undefined

    if (limit === 0) {
      return { items }
    }

    do {
      const remaining = limit === undefined ? undefined : limit - items.length
      const response = await this.documentClient.send(
        new QueryCommand({
          TableName: this.issueTableName,
          ...(options.consistentRead
            ? { ConsistentRead: true }
            : { IndexName: 'TeamIssueSortOrderIndex', ScanIndexForward: true }),
          KeyConditionExpression: 'directoryTeamId = :directoryTeamId',
          ExpressionAttributeValues: {
            ':directoryTeamId': directoryTeamId,
          },
          ExclusiveStartKey: exclusiveStartKey,
          ...(remaining === undefined ? {} : { Limit: remaining }),
        }),
      )

      const pageItems = (response.Items ?? [])
        .map(toTeamIssueItem)
        .filter((item) => options.includeArchived || item.archivedAt === undefined)
        .filter((item) => matchesWorkItemTypeFilter(item, options.workItemTypeId))
      items.push(...(remaining === undefined ? pageItems : pageItems.slice(0, remaining)))
      exclusiveStartKey = response.LastEvaluatedKey
      if (limit !== undefined && items.length >= limit) {
        const lastItem = items.at(-1)
        const hasMore = exclusiveStartKey !== undefined ||
          (remaining !== undefined && pageItems.length > remaining)
        return options.consistentRead && hasMore && lastItem
          ? { items, nextStartAfterIssueId: lastItem.issueId }
          : { items }
      }
    } while (exclusiveStartKey)

    return { items }
  }

  /**
   * Strongly reads a Team's non-archived rows for the hierarchy, within a budget of evaluated rows.
   *
   * Archived rows are read and dropped, so without a budget a Team with many archived Work Items
   * would make one hierarchy read scan its whole partition.
   *
   * @param directoryId - Workspace directory that owns the Team partition.
   * @param teamId - Team whose Work Items are read.
   * @param limit - Non-archived rows after which reading stops.
   * @returns Up to `limit` non-archived rows.
   * @throws ProjectDataError `413 WorkItemListLimitExceeded` when the budget runs out first.
   */
  private async queryTeamHierarchyItems(
    directoryId: string,
    teamId: string,
    limit: number,
  ): Promise<TeamIssueItem[]> {
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    const maxEvaluatedRows = limit * TEAM_HIERARCHY_EVALUATED_ROWS_PER_ITEM
    const items: TeamIssueItem[] = []
    let evaluatedCount = 0
    let exclusiveStartKey: Record<string, unknown> | undefined
    do {
      if (evaluatedCount >= maxEvaluatedRows) {
        throw new ProjectDataError(
          413,
          'WorkItemListLimitExceeded',
          'This Team has too many archived Work Items to read its hierarchy at once.',
        )
      }
      const response = await this.documentClient.send(
        new QueryCommand({
          TableName: this.issueTableName,
          ConsistentRead: true,
          KeyConditionExpression: 'directoryTeamId = :directoryTeamId',
          ExpressionAttributeValues: { ':directoryTeamId': directoryTeamId },
          ExclusiveStartKey: exclusiveStartKey,
          Limit: maxEvaluatedRows - evaluatedCount,
        }),
      )
      // Validate row by row, so rows after the limit are never parsed and cannot fail the read.
      for (const stored of response.Items ?? []) {
        evaluatedCount += 1
        const row = toTeamIssueItem(stored)
        if (row.archivedAt !== undefined) continue
        items.push(row)
        if (items.length >= limit) return items
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)
    return items
  }

  /**
   * Reads at most `limit` rows of one Team partition, counting rows the filters drop.
   *
   * @param directoryId - Workspace directory that owns the Team partition.
   * @param teamId - Team whose Work Items are read.
   * @param options - Evaluated-row limit, archive, type, and continuation options.
   * @returns Matching rows, the evaluated row count, and the continuation after the last
   *   evaluated row when the partition may hold more.
   */
  private async queryEvaluatedTeamIssueItems(
    directoryId: string,
    teamId: string,
    options: WorkItemListReadOptions,
  ): Promise<{ items: TeamIssueItem[]; nextStartAfterIssueId?: string; evaluatedCount: number }> {
    const limit = normalizeWorkItemListReadLimit(options.limit)
    if (!options.consistentRead || limit === undefined) {
      throw new ProjectDataError(
        500,
        'InvalidWorkItemListRead',
        'An evaluated-row bounded Work Item read requires a consistent read and a limit.',
      )
    }
    const directoryTeamId = createDirectoryTeamId(directoryId, teamId)
    const items: TeamIssueItem[] = []
    let evaluatedCount = 0
    let exclusiveStartKey: Record<string, unknown> | undefined = options.startAfterIssueId
      ? { directoryTeamId, issueId: options.startAfterIssueId }
      : undefined

    while (evaluatedCount < limit) {
      const response = await this.documentClient.send(
        new QueryCommand({
          TableName: this.issueTableName,
          ConsistentRead: true,
          KeyConditionExpression: 'directoryTeamId = :directoryTeamId',
          ExpressionAttributeValues: {
            ':directoryTeamId': directoryTeamId,
          },
          ExclusiveStartKey: exclusiveStartKey,
          Limit: limit - evaluatedCount,
        }),
      )
      const rows = (response.Items ?? []).map(toTeamIssueItem)
      evaluatedCount += rows.length
      items.push(...rows
        .filter((item) => options.includeArchived || item.archivedAt === undefined)
        .filter((item) => matchesWorkItemTypeFilter(item, options.workItemTypeId)))
      exclusiveStartKey = response.LastEvaluatedKey
      if (!exclusiveStartKey) return { items, evaluatedCount }
    }

    // The base table key is the Work Item ID, so the last evaluated key is where to resume.
    const lastEvaluatedIssueId = exclusiveStartKey?.issueId
    return typeof lastEvaluatedIssueId === 'string'
      ? { items, evaluatedCount, nextStartAfterIssueId: lastEvaluatedIssueId }
      : { items, evaluatedCount }
  }

  private async queryProjectIssueItems(
    directoryId: string,
    projectId: string,
    options: WorkItemListReadOptions = {},
  ) {
    const items: TeamIssueItem[] = []
    const limit = normalizeWorkItemListReadLimit(options.limit)
    let exclusiveStartKey: Record<string, unknown> | undefined

    if (limit === 0) {
      return []
    }

    do {
      const remaining = limit === undefined ? undefined : limit - items.length
      const response = await this.documentClient.send(
        new QueryCommand({
          TableName: this.issueTableName,
          IndexName: 'AssignedProjectIssueIndex',
          KeyConditionExpression: 'directoryProjectId = :directoryProjectId',
          ExpressionAttributeValues: {
            ':directoryProjectId': createDirectoryProjectId(directoryId, projectId),
          },
          ExclusiveStartKey: exclusiveStartKey,
          ScanIndexForward: true,
          ...(remaining === undefined ? {} : { Limit: remaining }),
        }),
      )

      const pageItems = (response.Items ?? [])
        .map(toTeamIssueItem)
        .filter((item) => options.includeArchived || item.archivedAt === undefined)
        .filter((item) => matchesWorkItemTypeFilter(item, options.workItemTypeId))
      items.push(...(remaining === undefined ? pageItems : pageItems.slice(0, remaining)))
      if (limit !== undefined && items.length >= limit) {
        break
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)

    return items
  }

  /**
   * Reads every event in one Team Issue partition in chronological order.
   *
   * @param directoryId - Workspace directory that owns the Team Issue.
   * @param teamId - Team that owns the Team Issue.
   * @param issueId - Team-local Work Item identifier.
   * @returns Validated persisted Team Issue events.
   */
  private async queryTeamIssueEventItems(
    directoryId: string,
    teamId: string,
    issueId: string,
  ) {
    const items: TeamIssueEventItem[] = []
    let exclusiveStartKey: Record<string, unknown> | undefined

    do {
      const response = await this.documentClient.send(
        new QueryCommand({
          TableName: this.eventTableName,
          KeyConditionExpression: 'directoryTeamIssueId = :directoryTeamIssueId',
          ExpressionAttributeValues: {
            ':directoryTeamIssueId': createDirectoryTeamIssueId(directoryId, teamId, issueId),
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      )

      items.push(...(response.Items ?? []).map(toTeamIssueEventItem))
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)

    return items
  }

  /**
   * Builds the canonical DynamoDB representation of one Team Issue event.
   *
   * @param input - Event fields before the physical partition and sort keys are added.
   * @returns Event row with normalized timestamp and deterministic storage keys.
   */
  private createIssueEventItem(
    input: Omit<TeamIssueEventItem, 'directoryTeamIssueId' | 'eventId'> & { eventId?: string },
  ) {
    const createdAt = normalizeTeamIssueEventTimestamp(input.createdAt)
    return {
      ...input,
      directoryTeamIssueId: createDirectoryTeamIssueId(input.directoryId, input.teamId, input.issueId),
      eventId: input.eventId ?? createTeamIssueEventId(createdAt, input.eventType),
      createdAt,
    } satisfies TeamIssueEventItem
  }

  private async ensureLocalTables() {
    if (!this.bootstrapLocalTables) {
      return
    }

    await ensureLocalTeamIssuesTable(this.issueTableName, this.dynamoDbClient)
    await ensureLocalTeamIssueEventsTable(this.eventTableName, this.dynamoDbClient)
    await ensureConfiguredAuditTable(
      this.auditTableName,
      this.dynamoDbClient,
      this.bootstrapLocalTables,
    )
  }
}

/** Matches a Work Item against either a Team-local or Team-qualified type filter. */
function matchesWorkItemTypeFilter(
  item: TeamIssueItem,
  filter: string | undefined,
): boolean {
  if (!filter) return true
  const workItemTypeId = item.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID
  const qualifiedFilter = readSearchWorkItemTypeKey(filter)
  return qualifiedFilter
    ? createSearchWorkItemTypeKey(item.teamId, workItemTypeId) === filter
    : workItemTypeId === filter
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined
}

function createDynamoDbClient() {
  return createConfiguredDynamoDbClient()
}

function createDynamoDbDocumentClient(dynamoDbClient = createDynamoDbClient()) {
  return createPlanningRevisionFenceWriterDynamoDbDocumentClient(dynamoDbClient)
}

const localDynamoDbTableInitializers = new Map<string, Promise<void>>()

async function ensureLocalTeamIssuesTable(
  tableName: string,
  dynamoDbClient: DynamoDBClient,
) {
  return ensureLocalDynamoDbTable(
    tableName,
    dynamoDbClient,
    () =>
      new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [
          { AttributeName: 'directoryTeamId', AttributeType: 'S' },
          { AttributeName: 'issueId', AttributeType: 'S' },
          { AttributeName: 'sortOrder', AttributeType: 'N' },
          { AttributeName: 'directoryProjectId', AttributeType: 'S' },
          { AttributeName: 'updatedAt', AttributeType: 'S' },
          { AttributeName: 'notificationScheduleShard', AttributeType: 'S' },
          { AttributeName: 'notificationDueKey', AttributeType: 'S' },
          { AttributeName: 'customerCompletionPreparationAt', AttributeType: 'S' },
          { AttributeName: 'startedDirectoryTeamId', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'directoryTeamId', KeyType: 'HASH' },
          { AttributeName: 'issueId', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: WORK_ITEM_NOTIFICATION_DUE_INDEX_NAME,
            KeySchema: [
              { AttributeName: 'notificationScheduleShard', KeyType: 'HASH' },
              { AttributeName: 'notificationDueKey', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: WORK_ITEM_CUSTOMER_COMPLETION_PREPARATION_INDEX_NAME,
            KeySchema: [
              { AttributeName: 'notificationScheduleShard', KeyType: 'HASH' },
              { AttributeName: 'customerCompletionPreparationAt', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'KEYS_ONLY' },
          },
          {
            IndexName: WORK_ITEM_TEAM_STARTED_INDEX_NAME,
            KeySchema: [
              { AttributeName: 'startedDirectoryTeamId', KeyType: 'HASH' },
              { AttributeName: 'updatedAt', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'KEYS_ONLY' },
          },
          {
            IndexName: 'TeamIssueSortOrderIndex',
            KeySchema: [
              { AttributeName: 'directoryTeamId', KeyType: 'HASH' },
              { AttributeName: 'sortOrder', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'AssignedProjectIssueIndex',
            KeySchema: [
              { AttributeName: 'directoryProjectId', KeyType: 'HASH' },
              { AttributeName: 'sortOrder', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'TeamIssueUpdatedAtIndex',
            KeySchema: [
              { AttributeName: 'directoryTeamId', KeyType: 'HASH' },
              { AttributeName: 'updatedAt', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    isTeamIssuesTableDescription,
  )
}

async function ensureLocalTeamIssueEventsTable(
  tableName: string,
  dynamoDbClient: DynamoDBClient,
) {
  return ensureLocalDynamoDbTable(
    tableName,
    dynamoDbClient,
    () =>
      new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [
          { AttributeName: 'directoryTeamIssueId', AttributeType: 'S' },
          { AttributeName: 'eventId', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'directoryTeamIssueId', KeyType: 'HASH' },
          { AttributeName: 'eventId', KeyType: 'RANGE' },
        ],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    isTeamIssueEventsTableDescription,
  )
}

async function ensureLocalDynamoDbTable(
  tableName: string,
  dynamoDbClient: DynamoDBClient,
  createCommand: () => CreateTableCommand,
  validateTable: (table: TableDescription | undefined) => boolean,
) {
  if (!shouldBootstrapLocalDynamoDb()) {
    return false
  }

  const initializerKey = `${getDynamoDbEndpoint()}#${tableName}`
  const existingInitializer = localDynamoDbTableInitializers.get(initializerKey)

  if (existingInitializer) {
    await existingInitializer
    return true
  }

  const initializer = createLocalDynamoDbTable(
    tableName,
    dynamoDbClient,
    createCommand,
    validateTable,
  )
    .finally(() => {
      localDynamoDbTableInitializers.delete(initializerKey)
    })

  localDynamoDbTableInitializers.set(initializerKey, initializer)
  await initializer

  return true
}

async function createLocalDynamoDbTable(
  tableName: string,
  dynamoDbClient: DynamoDBClient,
  createCommand: () => CreateTableCommand,
  validateTable: (table: TableDescription | undefined) => boolean,
) {
  try {
    await dynamoDbClient.send(createCommand())
  } catch (error) {
    if (!isResourceInUseError(error)) {
      throw error
    }
  }

  await waitForLocalDynamoDbTable(tableName, dynamoDbClient, validateTable)
}

async function waitForLocalDynamoDbTable(
  tableName: string,
  dynamoDbClient: DynamoDBClient,
  validateTable: (table: TableDescription | undefined) => boolean,
) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await dynamoDbClient.send(
      new DescribeTableCommand({
        TableName: tableName,
      }),
    )

    if (response.Table?.TableStatus === 'ACTIVE' && validateTable(response.Table)) {
      return
    }

    if (response.Table?.TableStatus === 'ACTIVE') {
      throw new Error(`Local DynamoDB table "${tableName}" does not match the expected schema.`)
    }

    await sleep(100)
  }

  throw new Error(`Local DynamoDB table "${tableName}" did not become active.`)
}

function isTeamIssuesTableDescription(table: TableDescription | undefined) {
  return (
    hasKeySchema(table, [
      ['directoryTeamId', 'HASH'],
      ['issueId', 'RANGE'],
    ]) &&
    Boolean(
      table?.GlobalSecondaryIndexes?.some((index) =>
        index.IndexName === 'TeamIssueSortOrderIndex' &&
        hasKeySchema(index, [
          ['directoryTeamId', 'HASH'],
          ['sortOrder', 'RANGE'],
        ]),
      ),
    ) &&
    Boolean(
      table?.GlobalSecondaryIndexes?.some((index) =>
        index.IndexName === 'AssignedProjectIssueIndex' &&
        hasKeySchema(index, [
          ['directoryProjectId', 'HASH'],
          ['sortOrder', 'RANGE'],
        ]),
      ),
    ) &&
    Boolean(
      table?.GlobalSecondaryIndexes?.some((index) =>
        index.IndexName === 'TeamIssueUpdatedAtIndex' &&
        hasKeySchema(index, [
          ['directoryTeamId', 'HASH'],
          ['updatedAt', 'RANGE'],
        ]),
      ),
    )
  )
}

function isTeamIssueEventsTableDescription(table: TableDescription | undefined) {
  return hasKeySchema(table, [
    ['directoryTeamIssueId', 'HASH'],
    ['eventId', 'RANGE'],
  ])
}

function hasKeySchema(
  value: { KeySchema?: TableDescription['KeySchema'] } | undefined,
  expected: Array<[string, 'HASH' | 'RANGE']>,
) {
  return expected.every(([attributeName, keyType]) =>
    value?.KeySchema?.some((schema) =>
      schema.AttributeName === attributeName && schema.KeyType === keyType,
    ),
  )
}

function shouldBootstrapLocalDynamoDb() {
  return shouldBootstrapConfiguredLocalDynamoDb()
}

function isResourceInUseError(error: unknown) {
  return isAwsNamedError(error, 'ResourceInUseException')
}

function isAwsNamedError(error: unknown, name: string) {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === name
}

function hasTransactionConditionalFailure(error: unknown) {
  if (!isAwsNamedError(error, 'TransactionCanceledException') || !isRecord(error)) {
    return false
  }

  const reasons = error.CancellationReasons

  if (!Array.isArray(reasons)) {
    return false
  }

  const reasonCodes = reasons.map((reason) => isRecord(reason) ? reason.Code : undefined)

  if (!reasonCodes.every((code) => code === 'None' || code === 'ConditionalCheckFailed')) {
    return false
  }

  return reasonCodes.includes('ConditionalCheckFailed')
}

/**
 * Determines whether a cancelled transaction failed only because a participant was throttled.
 *
 * @param error - Error the DynamoDB client threw.
 * @returns Whether every cancellation reason is `None` or `ThrottlingError` and one is throttling.
 */
function hasTransactionThrottlingCancellation(error: unknown) {
  if (!isAwsNamedError(error, 'TransactionCanceledException') || !isRecord(error)) {
    return false
  }
  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return false
  const reasonCodes = reasons.map((reason) => isRecord(reason) ? reason.Code : undefined)
  return reasonCodes.every((code) => code === 'None' || code === 'ThrottlingError') &&
    reasonCodes.includes('ThrottlingError')
}

function isTransactionConditionalFailureAt(error: unknown, index: number) {
  if (!hasTransactionConditionalFailure(error) || !isRecord(error)) {
    return false
  }

  const reasons = error.CancellationReasons

  return Array.isArray(reasons) &&
    isRecord(reasons[index]) &&
    reasons[index].Code === 'ConditionalCheckFailed'
}

/** Configuration ConditionCheck の transaction 内開始位置を返します。 */
function resolveConfigurationConditionStartIndex(
  precedingItemCount: number,
  auditPut: ReturnType<typeof createMutationAuditEventPut>,
) {
  return precedingItemCount + (auditPut === undefined ? 0 : 1)
}

function createProjectDataConflictError() {
  return new ProjectDataError(
    409,
    'ConditionalCheckFailedException',
    'The transaction condition failed.',
  )
}

function createWorkItemRevisionConflictError() {
  return new ProjectDataError(
    409,
    'WorkItemRevisionConflict',
    'Work Item revision does not match the expected revision.',
  )
}

function createWorkItemConfigurationRevisionConflictError() {
  return new ProjectDataError(
    409,
    'WorkItemConfigurationRevisionConflict',
    'Work Item configuration changed during the mutation.',
  )
}

/**
 * Creates the stable conflict returned when authorization changes during a mutation.
 *
 * @returns A Project Data conflict for a stale authorization snapshot.
 */
export function createWorkItemAuthorizationChangedError() {
  return new ProjectDataError(
    409,
    'WorkItemAuthorizationChanged',
    'Work Item authorization changed during the mutation.',
  )
}

/**
 * Creates the error reported when an Agent Run claim, fence, or lease condition fails.
 *
 * Callers re-read the run and claim rows to report the precise reason.
 *
 * @returns Stable conflict error for an Agent Run fence failure.
 */
export function createAgentRunFenceConflictError() {
  return new ProjectDataError(
    409,
    'AgentRunFenceConflict',
    'The Agent Run claim changed. Reload the task and its runs before retrying.',
  )
}

function createWorkItemDeletionFenceConflictError(kind: WorkItemDeletionFenceKind) {
  switch (kind) {
    case 'external-links':
      return new ProjectDataError(
        409,
        'ExternalWorkItemLinkConflict',
        'Unlink all external resources before deleting this Work Item.',
      )
    case 'document-backlinks':
      return new ProjectDataError(
        409,
        'WorkItemDocumentBacklinkConflict',
        'Unlink all Documents before deleting this Work Item.',
      )
    case 'agent-runs':
      return createAgentRunFenceConflictError()
    case 'relations':
    case 'collections':
      // The clean-up was prepared from what was read before the delete; a relation or Collection
      // that changed meanwhile is read again on retry.
      return new ProjectDataError(
        409,
        'WorkItemDeletionReferencesChanged',
        'The relations or Collections of this Work Item changed. Retry the request.',
      )
  }
}

function createWorkItemDeletionTransactionUnavailableError() {
  return new ProjectDataError(
    503,
    'WorkItemDeletionTransactionUnavailable',
    'The Work Item deletion transaction could not be classified safely. Retry the request.',
  )
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function toProjectDataError(error: unknown) {
  // A transaction cancelled only because a participant was throttled is a temporary failure, the
  // same as a throttled single request; conditional failures stay with their own handling.
  if (hasTransactionThrottlingCancellation(error)) {
    return new ProjectDataError(400, 'ThrottlingException', 'A DynamoDB transaction was throttled.')
  }
  const awsError = error as {
    $metadata?: {
      httpStatusCode?: number
    }
    message?: string
    name?: string
  }

  return new ProjectDataError(
    awsError.$metadata?.httpStatusCode ?? 502,
    awsError.name ?? 'DynamoDbUnavailable',
    awsError.message ?? 'DynamoDB request failed.',
  )
}

/**
 * Determines whether an unknown error represents a missing canonical Work Item.
 *
 * @param error - Error value caught at an application boundary.
 * @returns Whether the value has the stable Team Issue not-found status and code.
 */
export function isTeamIssueNotFoundError(error: unknown) {
  if (error instanceof ProjectDataError) {
    return error.status === 404 && error.code === 'TeamIssueNotFound'
  }

  return isRecord(error) && error.status === 404 && error.code === 'TeamIssueNotFound'
}

/**
 * Creates a de-identified Work Item-owned snapshot from a strongly read Triage Entry.
 *
 * Full source visibility permits only provider-secret-free lifecycle summaries. Metadata-only
 * visibility retains counts but no history summaries, while restricted or already-redacted
 * sources retain provenance timestamps with zero context counts.
 *
 * @param entry - Canonical Triage Entry observed immediately before duplicate resolution.
 * @param mergedAt - Canonical instant shared with the atomic duplicate transaction.
 * @returns A bounded snapshot safe to expose under canonical Work Item authorization.
 */
function createPermissionSafeTriageContextSnapshot(
  entry: TriageEntry,
  mergedAt: string,
): WorkItemTriageContextSnapshot {
  const retentionDeadline = Date.parse(entry.retention.expiresAt)
  const mergedAtTimestamp = Date.parse(mergedAt)
  const retentionElapsed = Number.isFinite(retentionDeadline) &&
    Number.isFinite(mergedAtTimestamp) &&
    retentionDeadline <= mergedAtTimestamp
  const redacted = entry.retention.redactedAt !== undefined || retentionElapsed
  const retainCounts = !redacted && entry.permission.visibility !== 'denied'
  const retainSummaries = !redacted && entry.permission.visibility === 'full'
  const events = retainSummaries
    ? createPermissionSafeTriageContextEvents(entry.events)
    : []
  const availability = redacted
    ? 'redacted'
    : entry.permission.visibility === 'denied'
      ? 'restricted'
      : retainSummaries
        ? 'summary-metadata'
        : 'counts-only'

  const effectiveRedactedAt = entry.retention.redactedAt ??
    (retentionElapsed ? entry.retention.expiresAt : undefined)
  const snapshot: WorkItemTriageContextSnapshot = {
    triageEntryId: readTriageContextEntryId(entry.id),
    sourceKind: entry.source.kind,
    visibilityAtMerge: entry.permission.visibility,
    availability,
    receivedAt: readTriageAcceptanceInstant(entry.receivedAt),
    lastActivityAt: readTriageAcceptanceInstant(entry.lastActivityAt),
    sourceRetentionExpiresAt: readTriageAcceptanceInstant(entry.retention.expiresAt),
    ...(effectiveRedactedAt
      ? { sourceRedactedAt: readTriageAcceptanceInstant(effectiveRedactedAt) }
      : {}),
    commentMetadataCount: retainCounts ? entry.sourcePreview.commentCount : 0,
    attachmentMetadataCount: retainCounts ? entry.sourcePreview.attachmentCount : 0,
    watcherMetadataCount: retainCounts ? entry.sourcePreview.watcherCount : 0,
    events,
    mergedAt,
  }
  if (!isWorkItemTriageContextSnapshot(snapshot)) {
    throw new ProjectDataError(
      409,
      'InvalidTriageDuplicateContext',
      'The permission-safe Triage context snapshot is invalid.',
    )
  }
  return snapshot
}

/** Fixed provider-neutral summaries retained for each allowed Triage lifecycle event type. */
const TRIAGE_CONTEXT_EVENT_SUMMARIES = {
  created: 'Triage entry was created.',
  assigned: 'Triage assignment changed.',
  accepted: 'Triage entry was accepted.',
  linked: 'Triage entry was linked to a Work Item.',
  'customer-associated': 'Triage Customer association changed.',
  duplicate: 'Triage entry was marked as duplicate.',
  declined: 'Triage entry was declined.',
  snoozed: 'Triage entry was snoozed.',
  'information-requested': 'More information was requested.',
  'activity-received': 'New source activity was received.',
  resurfaced: 'Triage entry resurfaced.',
  'sla-breached': 'Triage response SLA was breached.',
  escalated: 'Triage entry was escalated.',
  'retention-redacted': 'Triage source content was redacted.',
} satisfies Record<TriageEntryEvent['type'], string>

/** Creates only fixed-summary lifecycle snapshots without copying source-controlled text.
 *
 * @param events Canonical Triage lifecycle events observed before duplicate resolution.
 * @returns Provider-neutral history snapshots safe for canonical Work Item storage.
 */
function createPermissionSafeTriageContextEvents(
  events: readonly TriageEntryEvent[],
): WorkItemTriageContextEventSnapshot[] {
  return events.map((event) => ({
    eventId: event.id,
    type: event.type,
    summary: TRIAGE_CONTEXT_EVENT_SUMMARIES[event.type],
    createdAt: event.createdAt,
  }))
}

/**
 * Validates the broader provider-neutral Triage Entry identifier used by duplicate provenance.
 *
 * @param value - Strongly read Triage Entry identifier.
 * @returns The normalized identifier.
 */
function readTriageContextEntryId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value)
  ) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Triage context Entry ID is invalid.',
    )
  }
  return value
}

/**
 * Parses a stored canonical Work Item into its public response representation.
 *
 * @param value - Untrusted DynamoDB item or replay payload.
 * @returns A validated Team Issue response item.
 */
export function toTeamIssueResponseItem(value: unknown): TeamIssueResponseItem {
  const item = toTeamIssueItem(value)
  const issue: TeamIssueResponseItem = {
    schemaVersion: item.schemaVersion,
    revision: item.revision,
    id: item.issueId,
    ...(item.key === undefined ? {} : { key: item.key }),
    teamId: item.teamId,
    title: item.title,
    assigneeUserId: item.assigneeUserId,
    creatorMemberKey: item.creatorMemberKey,
    workflowSchemaVersion: item.workflowSchemaVersion,
    workflowStatusId: item.workflowStatusId,
    workItemTypeId: item.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID,
    statusCategory: item.statusCategory,
    customFieldValues: item.customFieldValues,
    relationIds: item.relationIds,
    dueDate: item.dueDate,
    schedule: item.schedule,
    priority: item.priority,
    priorityUpdatedAt: item.priorityUpdatedAt ?? item.createdAt,
    dueDateUpdatedAt: item.dueDateUpdatedAt ?? item.createdAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    source: 'dynamodb',
  }

  if (item.sourceRequestId) {
    issue.sourceRequestId = item.sourceRequestId
  }

  if (item.sourceTriageEntryId) {
    issue.sourceTriageEntryId = item.sourceTriageEntryId
  }

  if (item.origin) {
    issue.origin = structuredClone(item.origin)
  }

  if (item.assignedProjectId) {
    issue.assignedProjectId = item.assignedProjectId
  }

  if (item.description) {
    issue.description = item.description
  }

  if (item.contributorAssignments && item.contributorAssignments.length > 0) {
    issue.contributorAssignments = item.contributorAssignments
  }

  if (item.acceptanceCriteria && item.acceptanceCriteria.length > 0) {
    issue.acceptanceCriteria = item.acceptanceCriteria
  }

  if (item.remainingEffortMinutes !== undefined) {
    issue.remainingEffortMinutes = item.remainingEffortMinutes
  }

  if (item.progressPercent !== undefined) {
    issue.progressPercent = item.progressPercent
  }

  if (item.archivedAt) {
    issue.archivedAt = item.archivedAt
    issue.archivedBy = item.archivedBy
  }

  if (item.actualStartDate) {
    issue.actualStartDate = item.actualStartDate
  }

  if (item.actualEndDate) {
    issue.actualEndDate = item.actualEndDate
  }

  return issue
}

/**
 * Reads the instant that dates a status transition.
 *
 * @param value - Instant chosen by an internal caller, if any.
 * @param updatedAt - Update time used when no caller chose an instant.
 * @returns The instant to date the transition by.
 * @throws ProjectDataError when the caller passed an invalid instant.
 */
function readActualDateTransitionAt(value: string | undefined, updatedAt: string): string {
  if (value === undefined) return updatedAt
  if (Number.isNaN(Date.parse(value))) {
    throw new ProjectDataError(400, 'InvalidWorkItemActualDates', 'Actual date transition time is invalid.')
  }
  return value
}

/**
 * Resolves the actual dates after one Work Item update.
 *
 * @param beforeIssue - Stored Work Item before the update.
 * @param nextStatusCategory - Status category after the update.
 * @param today - Local date of the update in the schedule calendar timezone.
 * @param correction - Optional manager correction authorized by the API handler.
 * @returns The actual dates to store after the update.
 */
function createWorkItemActualDateUpdate(
  beforeIssue: TeamIssueItem,
  nextStatusCategory: WorkflowStatusCategory,
  today: string,
  correction: WorkItemActualDateCorrection | undefined,
): WorkItemActualDates {
  const transitioned = applyWorkItemStatusTransitionToActualDates(
    {
      ...(beforeIssue.actualStartDate ? { actualStartDate: beforeIssue.actualStartDate } : {}),
      ...(beforeIssue.actualEndDate ? { actualEndDate: beforeIssue.actualEndDate } : {}),
    },
    beforeIssue.statusCategory,
    nextStatusCategory,
    today,
  )
  if (!correction) return transitioned
  try {
    return correctWorkItemActualDates(transitioned, correction, nextStatusCategory, today)
  } catch (error) {
    if (error instanceof WorkItemActualDateError) {
      throw new ProjectDataError(400, error.code, error.message)
    }
    throw error
  }
}

function toTeamIssueActivityResponseItem(value: TeamIssueEventItem): TeamIssueActivityResponseItem {
  return {
    id: value.eventId,
    type: value.eventType,
    actorUserId: value.actorUserId,
    summary: value.summary,
    createdAt: value.createdAt,
  }
}

/** Largest page of member index rows read by one Query. */
const WORK_ITEM_MEMBER_INDEX_QUERY_PAGE_SIZE = 1_000

/** Keys per BatchGetItem request, the DynamoDB maximum. */
const WORK_ITEM_BATCH_GET_SIZE = 100

/** BatchGetItem rounds tried before unprocessed keys fail the read. */
const WORK_ITEM_BATCH_GET_ATTEMPTS = 5

/** First wait before re-reading unprocessed BatchGet keys; doubles on each retry. */
const WORK_ITEM_BATCH_GET_RETRY_BASE_MS = 25

/** One action of a Work Item TransactWriteItems call. */
type WorkItemTransactWriteItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number]

/** Actions per TransactWriteItems call, the DynamoDB maximum. */
const WORK_ITEM_TRANSACT_WRITE_ITEM_LIMIT = 100

/**
 * Creates the error returned when one member has more index rows than a read allows.
 *
 * @param limit - Largest number of rows the caller accepts.
 * @returns The 413 project data error.
 */
function createMemberIndexLimitExceededError(limit: number): ProjectDataError {
  return new ProjectDataError(
    413,
    'WorkItemListLimitExceeded',
    `The member is involved in more than ${limit} Work Items.`,
  )
}

/**
 * Orders Team-qualified Work Item references by Team ID, then Work Item ID, in code unit order.
 *
 * @param left - First reference.
 * @param right - Second reference.
 * @returns Negative, zero, or positive like `Array.prototype.sort` expects.
 */
function compareWorkItemReferences(
  left: WorkItemMemberIndexReference,
  right: WorkItemMemberIndexReference,
): number {
  if (left.teamId !== right.teamId) return left.teamId < right.teamId ? -1 : 1
  if (left.workItemId === right.workItemId) return 0
  return left.workItemId < right.workItemId ? -1 : 1
}

function toTeamIssueItem(value: unknown): TeamIssueItem {
  if (!isCanonicalWorkItemRecord(value)) {
    throw new ProjectDataError(
      503,
      'InvalidTeamIssue',
      'Team issue item is missing or invalid.',
    )
  }

  return value
}

function toTeamIssueEventItem(value: unknown): TeamIssueEventItem {
  if (!isTeamIssueEventItem(value)) {
    throw new ProjectDataError(
      503,
      'InvalidTeamIssue',
      'Team issue event item is missing or invalid.',
    )
  }

  return value
}

function isTeamIssueEventItem(value: unknown): value is TeamIssueEventItem {
  if (!isRecord(value)) {
    return false
  }

  return (
    typeof value.directoryId === 'string' &&
    typeof value.teamId === 'string' &&
    typeof value.issueId === 'string' &&
    value.directoryTeamIssueId === createDirectoryTeamIssueId(
      value.directoryId,
      value.teamId,
      value.issueId,
    ) &&
    typeof value.eventId === 'string' &&
    isTeamIssueActivityType(value.eventType) &&
    typeof value.actorUserId === 'string' &&
    (value.body === undefined || typeof value.body === 'string') &&
    hasCanonicalTriageContextSnapshot(value.eventType, value.triageContextSnapshot) &&
    typeof value.summary === 'string' &&
    typeof value.createdAt === 'string' &&
    Number.isFinite(Date.parse(value.createdAt))
  )
}

/** Normalizes one newly stored Team Issue event timestamp to canonical UTC. */
function normalizeTeamIssueEventTimestamp(value: string): string {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    throw new ProjectDataError(
      500,
      'InvalidTeamIssue',
      'Team Issue event timestamp is invalid.',
    )
  }
  return new Date(parsed).toISOString()
}

/**
 * Validates the optional duplicate-context payload and binds it to its dedicated event type.
 *
 * @param eventType - Stored Work Item event discriminator.
 * @param snapshot - Optional source-context payload.
 * @returns Whether the payload is absent for normal events or canonical for merge events.
 */
function hasCanonicalTriageContextSnapshot(
  eventType: TeamIssueActivityType,
  snapshot: unknown,
): snapshot is WorkItemTriageContextSnapshot | undefined {
  return eventType === 'triage-context-merged'
    ? isWorkItemTriageContextSnapshot(snapshot)
    : snapshot === undefined
}

/**
 * Validates a de-identified duplicate-context snapshot before returning it from a Work Item read.
 *
 * Exact key allowlists prevent unknown persisted fields from becoming an accidental data leak.
 *
 * @param value - Untrusted event payload read from DynamoDB.
 * @returns Whether the payload is a canonical permission-safe snapshot.
 */
function isWorkItemTriageContextSnapshot(value: unknown): value is WorkItemTriageContextSnapshot {
  if (!isRecord(value) || !Object.keys(value).every((key) =>
    key === 'triageEntryId' ||
    key === 'sourceKind' ||
    key === 'visibilityAtMerge' ||
    key === 'availability' ||
    key === 'receivedAt' ||
    key === 'lastActivityAt' ||
    key === 'sourceRetentionExpiresAt' ||
    key === 'sourceRedactedAt' ||
    key === 'commentMetadataCount' ||
    key === 'attachmentMetadataCount' ||
    key === 'watcherMetadataCount' ||
    key === 'events' ||
    key === 'mergedAt'
  )) {
    return false
  }
  const receivedAt = readCanonicalContextInstant(value.receivedAt)
  const lastActivityAt = readCanonicalContextInstant(value.lastActivityAt)
  const mergedAt = readCanonicalContextInstant(value.mergedAt)
  const sourceRedactedAt = value.sourceRedactedAt === undefined
    ? undefined
    : readCanonicalContextInstant(value.sourceRedactedAt)
  if (!receivedAt || !lastActivityAt || !mergedAt) return false
  if (Date.parse(receivedAt) > Date.parse(lastActivityAt) ||
      Date.parse(lastActivityAt) > Date.parse(mergedAt)) return false
  if (
    (value.sourceRedactedAt !== undefined && !sourceRedactedAt) ||
    (sourceRedactedAt !== undefined && Date.parse(sourceRedactedAt) > Date.parse(mergedAt))
  ) {
    return false
  }
  if (
    typeof value.triageEntryId !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value.triageEntryId) ||
    !isTriageContextSourceKind(value.sourceKind) ||
    !isTriageContextVisibility(value.visibilityAtMerge) ||
    !isTriageContextAvailability(value.availability) ||
    !readCanonicalContextInstant(value.sourceRetentionExpiresAt) ||
    !isNonnegativeSafeInteger(value.commentMetadataCount) ||
    !isNonnegativeSafeInteger(value.attachmentMetadataCount) ||
    !isNonnegativeSafeInteger(value.watcherMetadataCount) ||
    !Array.isArray(value.events) ||
    value.events.length > 100 ||
    !value.events.every(isWorkItemTriageContextEventSnapshot) ||
    value.events.some((event) => Date.parse(event.createdAt) > Date.parse(mergedAt))
  ) {
    return false
  }
  if (value.availability === 'summary-metadata') {
    return value.visibilityAtMerge === 'full' && sourceRedactedAt === undefined
  }
  if (value.events.length > 0) return false
  if (value.availability === 'counts-only') {
    return value.visibilityAtMerge === 'metadata-only' && sourceRedactedAt === undefined
  }
  if (value.availability === 'restricted') {
    return value.visibilityAtMerge === 'denied' && sourceRedactedAt === undefined &&
      hasNoTriageContextCounts(value)
  }
  return sourceRedactedAt !== undefined && hasNoTriageContextCounts(value)
}

/**
 * Validates one allowlisted lifecycle summary embedded in a duplicate-context snapshot.
 *
 * @param value - Untrusted nested event payload.
 * @returns Whether the event contains only the provider-secret-free summary contract.
 */
function isWorkItemTriageContextEventSnapshot(
  value: unknown,
): value is WorkItemTriageContextEventSnapshot {
  return isRecord(value) &&
    Object.keys(value).every((key) =>
      key === 'eventId' || key === 'type' || key === 'summary' || key === 'createdAt'
    ) &&
    typeof value.eventId === 'string' && value.eventId.length > 0 && value.eventId.length <= 200 &&
    isTriageContextEventType(value.type) &&
    typeof value.summary === 'string' && value.summary.length > 0 && value.summary.length <= 2_000 &&
    readCanonicalContextInstant(value.createdAt) !== undefined
}

/** Returns whether all de-identified context counts are zero. */
function hasNoTriageContextCounts(
  value: Record<string, unknown>,
): boolean {
  return value.commentMetadataCount === 0 &&
    value.attachmentMetadataCount === 0 &&
    value.watcherMetadataCount === 0
}

/** Returns a canonical ISO instant or undefined for malformed input. */
function readCanonicalContextInstant(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const instant = new Date(value)
  return Number.isFinite(instant.getTime()) && instant.toISOString() === value
    ? value
    : undefined
}

/** Returns whether an unknown value is a supported Triage source kind. */
function isTriageContextSourceKind(value: unknown): boolean {
  return value === 'form' || value === 'chat' || value === 'email' ||
    value === 'webhook' || value === 'manual-handoff' || value === 'agent-run'
}

/** Returns whether an unknown value is a source visibility state. */
function isTriageContextVisibility(value: unknown): boolean {
  return value === 'full' || value === 'metadata-only' || value === 'denied'
}

/** Returns whether an unknown value is a retained-context availability state. */
function isTriageContextAvailability(value: unknown): boolean {
  return value === 'summary-metadata' || value === 'counts-only' ||
    value === 'restricted' || value === 'redacted'
}

/** Returns whether an unknown value is a provider-neutral Triage lifecycle event type. */
function isTriageContextEventType(value: unknown): boolean {
  return value === 'created' || value === 'assigned' || value === 'accepted' ||
    value === 'linked' || value === 'duplicate' || value === 'declined' ||
    value === 'snoozed' || value === 'information-requested' ||
    value === 'activity-received' || value === 'resurfaced' ||
    value === 'sla-breached' || value === 'escalated' ||
    value === 'retention-redacted'
}

/** Returns whether an unknown value is a nonnegative integer safe for JSON and DynamoDB. */
function isNonnegativeSafeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isWorkflowStatusCategory(value: unknown): value is WorkflowStatusCategory {
  return value === 'backlog' ||
    value === 'unstarted' ||
    value === 'started' ||
    value === 'completed' ||
    value === 'canceled'
}

function isCustomFieldValueRecord(value: unknown): value is Record<string, CustomFieldValue> {
  return isRecord(value) && Object.values(value).every((fieldValue) =>
    typeof fieldValue === 'string' ||
    typeof fieldValue === 'number' ||
    typeof fieldValue === 'boolean' ||
    (
      Array.isArray(fieldValue) &&
      fieldValue.every((entry) => typeof entry === 'string')
    )
  )
}

/** Returns whether an unknown value is a supported canonical Work Item priority. */
function isWorkItemPriority(value: unknown): value is WorkItemPriority {
  return value === 'high' || value === 'medium' || value === 'low'
}

function isTeamIssueActivityType(value: unknown): value is TeamIssueActivityType {
  return value === 'created' || value === 'updated' || value === 'commented' ||
    value === 'triage-context-merged'
}

/**
 * Reads a required trimmed string from an untrusted Work Item input.
 *
 * @param value - Untrusted input value.
 * @param message - Validation message returned when the value is invalid.
 * @returns The normalized non-empty string.
 */
export function readRequiredString(value: unknown, message: string) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', message)
  }

  return value.trim()
}

/**
 * Reads and normalizes an explicit canonical schedule.
 *
 * @param scheduleValue - Untrusted canonical schedule candidate.
 * @returns A normalized canonical schedule whose dates use `YYYY-MM-DD`.
 */
function readWorkItemScheduleInput(
  scheduleValue: unknown,
): WorkItemSchedule {
  try {
    return normalizeWorkItemSchedule(scheduleValue)
  } catch (error) {
    if (error instanceof WorkItemScheduleError) {
      throw new ProjectDataError(400, error.code, error.message)
    }
    throw error
  }
}

/**
 * Reads a positive expected Work Item revision used for optimistic concurrency.
 *
 * @param value - Untrusted revision value.
 * @returns A validated positive safe integer revision.
 */
export function readWorkItemExpectedRevision(value: unknown) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value >= Number.MAX_SAFE_INTEGER
  ) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemRevision',
      'Work Item expected revision is required.',
    )
  }

  return value
}

/**
 * Reads and validates the optional canonical Work Item priority input.
 *
 * @param value - Untrusted priority input; `undefined` uses the `medium` default.
 * @returns The validated Work Item priority, defaulting to `medium` when omitted.
 * @throws {ProjectDataError} If the input is not a supported Work Item priority.
 */
function readWorkItemPriority(value: unknown): WorkItemPriority {
  if (value === undefined) {
    return 'medium'
  }

  if (!isWorkItemPriority(value)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Work Item priority is invalid.')
  }

  return value
}

function readWorkflowSchemaVersion(value: unknown) {
  if (value === WORK_ITEM_CONFIGURATION_SCHEMA_VERSION) {
    return WORK_ITEM_CONFIGURATION_SCHEMA_VERSION
  }

  throw new ProjectDataError(
    400,
    'InvalidWorkItemConfiguration',
    'Workflow schema version is invalid.',
  )
}

function readWorkflowStatusId(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 128) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemConfiguration',
      'Workflow status ID is invalid.',
    )
  }

  return value.trim()
}

/** Reads a stable Work Item Type identifier from trusted mutation output. */
function readWorkItemTypeId(value: unknown): string {
  if (value === undefined) {
    return DEFAULT_WORK_ITEM_TYPE_ID
  }
  if (typeof value !== 'string' || !/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/iu.test(value.trim())) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemType',
      'Work Item Type ID is invalid.',
    )
  }
  return value.trim()
}

function readWorkflowStatusCategory(value: unknown) {
  if (!isWorkflowStatusCategory(value)) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemConfiguration',
      'Workflow status category is invalid.',
    )
  }

  return value
}

function readCustomFieldValues(value: unknown): Record<string, CustomFieldValue> {
  if (!isCustomFieldValueRecord(value)) {
    throw new ProjectDataError(
      400,
      'InvalidCustomFieldValue',
      'Custom field values are invalid.',
    )
  }

  return { ...value }
}

/**
 * Compares two canonical custom-field records without relying on key insertion order.
 *
 * @param first - First custom-field record.
 * @param second - Second custom-field record.
 * @returns Whether both records contain identical scalar and array values.
 */
export function customFieldValueRecordsEqual(
  first: Readonly<Record<string, CustomFieldValue>>,
  second: Readonly<Record<string, CustomFieldValue>>,
) {
  const firstKeys = Object.keys(first).sort()
  const secondKeys = Object.keys(second).sort()
  if (firstKeys.length !== secondKeys.length) {
    return false
  }
  return firstKeys.every((key, index) => {
    if (key !== secondKeys[index]) {
      return false
    }
    const firstValue = first[key]
    const secondValue = second[key]
    return Array.isArray(firstValue) && Array.isArray(secondValue)
      ? firstValue.length === secondValue.length &&
        firstValue.every((value, valueIndex) => value === secondValue[valueIndex])
      : firstValue === secondValue
  })
}

/**
 * Reads the optional Project assignment from an untrusted mutation body.
 *
 * @param value - Untrusted assignment value.
 * @returns A normalized Project ID, null for removal, or undefined when omitted.
 */
export function readAssignedProjectId(value: unknown) {
  if (value === undefined) {
    return undefined
  }

  if (value === null) {
    return null
  }

  if (typeof value !== 'string') {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Assigned project is invalid.')
  }

  const assignedProjectId = value.trim()

  return assignedProjectId || null
}

function readSourceRequestId(value: unknown) {
  if (value === undefined) {
    return undefined
  }

  if (
    typeof value !== 'string' ||
    !/^req_[A-Za-z0-9_-]{12,160}$/u.test(value.trim())
  ) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Source request ID is invalid.',
    )
  }

  return value.trim()
}

/**
 * Validates the source Triage Entry identifier persisted on a canonical Work Item.
 *
 * @param value - Candidate Entry identifier supplied by trusted Triage composition.
 * @returns The normalized identifier.
 */
function readSourceTriageEntryId(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_-]{12,200}$/u.test(value.trim())
  ) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Source Triage Entry ID is invalid.',
    )
  }

  return value.trim()
}

/**
 * Validates the mutation instant shared by Triage and canonical Work Item writes.
 *
 * @param value - Candidate ISO 8601 instant supplied by trusted composition.
 * @returns The exact canonical UTC instant.
 */
function readTriageAcceptanceInstant(value: unknown) {
  if (typeof value !== 'string') {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Triage acceptance time is invalid.',
    )
  }
  const instant = new Date(value)
  if (!Number.isFinite(instant.getTime()) || instant.toISOString() !== value) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Triage acceptance time is invalid.',
    )
  }
  return value
}

/**
 * Reads an optional client-selected resource ID used by idempotent creation.
 *
 * @param value - Untrusted resource identifier.
 * @returns The validated identifier or undefined when omitted.
 */
export function readIdempotencyResourceId(value: unknown) {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
  ) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'Idempotency resource ID is invalid.',
    )
  }
  return value
}

/**
 * Checks whether an existing Work Item is the replay of the same idempotent create request.
 *
 * @param issue - Work Item already stored under the caller-selected resource ID.
 * @param expected - Normalized fields of the create request being retried.
 * @returns Whether every logical create field, including contributors and acceptance criteria texts, matches
 * the stored Work Item.
 */
function isMatchingIdempotentWorkItemCreate(
  issue: TeamIssueResponseItem,
  expected: {
    acceptanceCriteria: readonly WorkItemAcceptanceCriterion[]
    actorUserId: string
    assigneeUserId: string
    assignedProjectId: string | null | undefined
    contributorAssignments: WorkItemContributorAssignment[]
    customFieldValues: Record<string, CustomFieldValue>
    description: string | undefined
    dueDate: string
    schedule: WorkItemSchedule
    priority: WorkItemPriority
    statusCategory: WorkflowStatusCategory
    title: string
    workItemTypeId: string
    workflowSchemaVersion: typeof WORK_ITEM_CONFIGURATION_SCHEMA_VERSION
    workflowStatusId: string
  },
) {
  return issue.creatorMemberKey === expected.actorUserId &&
    // Criterion IDs are generated per attempt and `satisfied` changes after creation, so only the texts count.
    acceptanceCriterionTextsEqual(issue.acceptanceCriteria ?? [], expected.acceptanceCriteria) &&
    issue.assigneeUserId === expected.assigneeUserId &&
    issue.assignedProjectId === (expected.assignedProjectId ?? undefined) &&
    contributorAssignmentListsLogicallyEqual(
      issue.contributorAssignments ?? [],
      expected.contributorAssignments,
    ) &&
    customFieldValueRecordsEqual(issue.customFieldValues, expected.customFieldValues) &&
    issue.description === expected.description &&
    // The due date of a shared date range is its end date, which the calendar may move (see below).
    (followsSharedCalendarRange(expected.schedule) || issue.dueDate === expected.dueDate) &&
    idempotentCreateSchedulesEqual(issue.schedule, expected.schedule) &&
    issue.priority === expected.priority &&
    issue.statusCategory === expected.statusCategory &&
    issue.title === expected.title &&
    issue.workItemTypeId === expected.workItemTypeId &&
    issue.workflowSchemaVersion === expected.workflowSchemaVersion &&
    issue.workflowStatusId === expected.workflowStatusId
}

/**
 * Compares acceptance criteria lists by their texts in order.
 *
 * @param left - First acceptance criteria list.
 * @param right - Second acceptance criteria list.
 * @returns Whether both lists hold the same texts in the same order.
 */
function acceptanceCriterionTextsEqual(
  left: readonly WorkItemAcceptanceCriterion[],
  right: readonly WorkItemAcceptanceCriterion[],
): boolean {
  return left.length === right.length && left.every((criterion, index) => criterion.text === right[index]?.text)
}

/**
 * Compares contributor lists by their logical content, ignoring server-generated assignment IDs and order.
 *
 * @param left - First contributor assignment list.
 * @param right - Second contributor assignment list.
 * @returns Whether both lists contain the same contributions.
 */
function contributorAssignmentListsLogicallyEqual(
  left: readonly WorkItemContributorAssignment[],
  right: readonly WorkItemContributorAssignment[],
): boolean {
  if (left.length !== right.length) return false
  const leftKeys = left.map(toLogicalContributorAssignmentKey).sort()
  const rightKeys = right.map(toLogicalContributorAssignmentKey).sort()
  return leftKeys.every((key, index) => key === rightKeys[index])
}

/**
 * Serializes the caller-controlled fields of one contributor assignment.
 *
 * @param assignment - Contributor assignment to serialize.
 * @returns A deterministic key that excludes the server-generated assignment ID.
 */
function toLogicalContributorAssignmentKey(assignment: WorkItemContributorAssignment): string {
  return JSON.stringify([
    assignment.memberUserId?.toLowerCase() ?? null,
    assignment.jobRoleId ?? null,
    assignment.plannedEffortMinutes ?? null,
    assignment.status,
  ])
}

/**
 * Compares schedule values after rebuilding their deterministic canonical representation.
 *
 * @param left - First normalized schedule.
 * @param right - Second normalized schedule.
 * @returns Whether both schedules serialize to the same canonical JSON value.
 */
function workItemSchedulesEqual(
  left: WorkItemSchedule,
  right: WorkItemSchedule,
): boolean {
  return JSON.stringify(normalizeWorkItemSchedule(left)) ===
    JSON.stringify(normalizeWorkItemSchedule(right))
}

/**
 * Compares the schedules of an idempotent create and its stored Work Item.
 *
 * @param stored - Schedule of the stored Work Item.
 * @param requested - Schedule of the create request being retried.
 * @returns Whether both identify the same create.
 */
function idempotentCreateSchedulesEqual(stored: WorkItemSchedule, requested: WorkItemSchedule): boolean {
  return JSON.stringify(toComparableWorkItemSchedule(normalizeWorkItemSchedule(stored))) ===
    JSON.stringify(toComparableWorkItemSchedule(normalizeWorkItemSchedule(requested)))
}

/**
 * Checks whether a schedule is a date range that follows the shared calendar.
 *
 * @param schedule - Schedule of a create request.
 * @returns Whether the calendar in force when it is created places its end date.
 */
function followsSharedCalendarRange(schedule: WorkItemSchedule): boolean {
  return schedule.mode === 'date-range' && schedule.calendarPolicy.calendarSource === 'shared'
}

/**
 * Reduces a schedule to what identifies an idempotent create.
 *
 * A schedule that follows the shared calendar takes its rules, and the working days counted on
 * them, from the calendar saved when it is created (ADR 0058). A retry after that calendar changed
 * resolves other rules for the same request, and a date range whose working days ran out keeps
 * its duration, so its end date moves. For such a schedule only the mode, the start date (or the
 * fixed deadline or milestone dates) and the planned effort identify it.
 *
 * @param schedule - Normalized schedule.
 * @returns The schedule, or its identifying fields when it follows the shared calendar.
 */
function toComparableWorkItemSchedule(schedule: WorkItemSchedule): unknown {
  if (schedule.calendarPolicy.calendarSource !== 'shared') return schedule
  return {
    mode: schedule.mode,
    calendarSource: 'shared',
    ...(schedule.mode === 'due-date' ? { dueDate: schedule.dueDate } : {}),
    ...(schedule.mode === 'date-range' ? { startDate: schedule.startDate } : {}),
    ...(schedule.mode === 'milestone' ? { startDate: schedule.startDate, endDate: schedule.endDate } : {}),
    ...(schedule.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: schedule.plannedEffortMinutes }),
  }
}

function readOptionalString(value: unknown, message: string) {
  if (value === undefined) {
    return undefined
  }

  if (value === null) {
    return ''
  }

  if (typeof value !== 'string') {
    throw new ProjectDataError(400, 'InvalidProjectWrite', message)
  }

  return value.trim()
}

/**
 * Reads and normalizes the required assignee identity from a Work Item mutation.
 *
 * @param input - Create or update mutation body.
 * @returns The canonical Cognito user identifier.
 */
export function readTeamIssueAssigneeUserId(input: CreateTeamIssueRequestBody | UpdateTeamIssueRequestBody) {
  const value = input.assigneeUserId

  if (typeof value !== 'string' || !value.trim()) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Issue assignee is required.')
  }

  return normalizeCognitoUserId(value)
}

/**
 * Reads contributor assignments that the API handler has already normalized.
 *
 * The adapter re-checks the stored shape so an unvalidated caller cannot persist a
 * malformed list.
 *
 * @param value - Normalized contributor assignment list.
 * @returns The list, unchanged.
 */
function readNormalizedContributorAssignments(value: unknown): WorkItemContributorAssignment[] {
  if (!isStoredContributorAssignmentList(value)) {
    throw new ProjectDataError(400, 'InvalidContributorAssignments', 'Contributor assignments are invalid.')
  }
  return value
}

/**
 * Reads an optional effort amount for a Work Item update.
 *
 * @param value - Candidate minutes, or null to clear the stored value.
 * @returns The minutes, or `undefined` when the value is cleared.
 */
function readOptionalEffortMinutes(value: unknown): number | undefined {
  if (value === null) return undefined
  if (!isWorkItemEffortMinutes(value)) {
    throw new ProjectDataError(400, 'InvalidWorkItemEffort', 'Remaining effort minutes must be a nonnegative integer.')
  }
  return value
}

/**
 * Reads an optional manually recorded progress percentage for a Work Item update.
 *
 * @param value - Candidate percentage, or null to clear the stored value.
 * @returns The percentage, or `undefined` when the value is cleared.
 */
function readOptionalProgressPercent(value: unknown): number | undefined {
  if (value === null) return undefined
  if (!isWorkItemProgressPercent(value)) {
    throw new ProjectDataError(400, 'InvalidWorkItemProgress', 'Progress percent must be an integer from 0 to 100.')
  }
  return value
}

/**
 * Reads a non-empty acceptance criteria list that the API handler has already normalized.
 *
 * The adapter re-checks the stored shape so an unvalidated caller cannot persist a malformed list.
 *
 * @param value - Normalized acceptance criteria list.
 * @returns The list, unchanged.
 */
function readNormalizedAcceptanceCriteria(value: unknown): WorkItemAcceptanceCriterion[] {
  if (!isStoredAcceptanceCriterionList(value)) {
    throw new ProjectDataError(400, 'InvalidAcceptanceCriteria', 'Acceptance criteria are invalid.')
  }
  return value
}

/**
 * Reads a required trimmed Work Item comment body.
 *
 * @param value - Untrusted comment body value.
 * @returns The normalized non-empty comment body.
 */
export function readRequiredCommentBody(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Issue comment body is required.')
  }

  return value.trim()
}

/**
 * Reads and bounds a Work Item title.
 *
 * @param value - Untrusted title.
 * @returns The trimmed title.
 * @throws ProjectDataError when the title is empty or longer than the limit.
 */
function readWorkItemTitle(value: unknown): string {
  const title = readRequiredString(value, 'Issue title is required.')
  if ([...title].length > WORK_ITEM_TITLE_MAX_LENGTH) {
    throw new ProjectDataError(
      400,
      'WorkItemTitleTooLong',
      `Work Item title must be at most ${WORK_ITEM_TITLE_MAX_LENGTH} characters.`,
    )
  }
  return title
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Rows one sort-order page Query reads at a time. */
const SORTED_WORK_ITEM_PAGE_QUERY_LIMIT = 500

/**
 * Rows of the evaluated-row bound reserved for finishing the sort order the rest ended on.
 *
 * Capped at half the bound. New Work Items take a sort order from the Team's current count, so
 * a few can share one; a group larger than this fails with `503 WorkItemListReadStalled` instead
 * of reading past the bound.
 */
const SORTED_WORK_ITEM_PAGE_TIE_ALLOWANCE = 100

/**
 * Creates the error for a shared sort order larger than the page can finish.
 *
 * @returns The 503 project data error.
 */
function createSortedWorkItemPageStalledError(): ProjectDataError {
  return new ProjectDataError(
    503,
    'WorkItemListReadStalled',
    'Too many Work Items share one sort order to continue the list.',
  )
}

/**
 * Creates the error for a page start position outside the requested Team partition.
 *
 * @returns The 400 project data error the API returns for an invalid cursor.
 */
function invalidSortedWorkItemPagePosition(): ProjectDataError {
  return new ProjectDataError(
    400,
    'InvalidWorkItemPageCursor',
    'Work Item page cursor is invalid or was issued for different filters.',
  )
}

function createDirectoryTeamId(directoryId: string, teamId: string) {
  return `${directoryId}#team#${teamId}`
}

function createDirectoryTeamIssueId(directoryId: string, teamId: string, issueId: string) {
  return `${createDirectoryTeamId(directoryId, teamId)}#issue#${issueId}`
}

/** Public Work Item page の DynamoDB key を store-local cursor に変換します。 */
function encodePublicWorkItemPageCursor(
  key: Record<string, unknown>,
  directoryTeamId: string,
) {
  const updatedAt = typeof key.updatedAt === 'string' ? key.updatedAt : undefined
  const issueId = typeof key.issueId === 'string' ? key.issueId : undefined
  if (key.directoryTeamId !== directoryTeamId || !updatedAt || !issueId) {
    throw new ProjectDataError(
      503,
      'InvalidWorkItemPageCursor',
      'Work Item page did not include a valid continuation key.',
    )
  }
  const cursor: PublicWorkItemPageCursor = {
    version: 1,
    directoryTeamId,
    updatedAt,
    issueId,
  }
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

/**
 * Encodes the continuation key of the started index as an opaque cursor bound to the Team.
 *
 * @param key - LastEvaluatedKey of the started index Query.
 * @param directoryTeamId - Team partition the Query read.
 * @returns Opaque cursor.
 * @throws ProjectDataError when the key does not belong to the Team partition.
 */
function encodeStartedWorkItemPageCursor(key: Record<string, unknown>, directoryTeamId: string): string {
  const updatedAt = typeof key.updatedAt === 'string' ? key.updatedAt : undefined
  const issueId = typeof key.issueId === 'string' ? key.issueId : undefined
  if (key.directoryTeamId !== directoryTeamId || key.startedDirectoryTeamId !== directoryTeamId || !updatedAt || !issueId) {
    throw new ProjectDataError(503, 'InvalidWorkItemPageCursor', 'Started Work Item page did not include a valid continuation key.')
  }
  const cursor: PublicWorkItemPageCursor = { version: 1, directoryTeamId, updatedAt, issueId }
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

/**
 * Validates a started index cursor and turns it back into the DynamoDB key.
 *
 * @param value - Opaque cursor, possibly from a client.
 * @param directoryTeamId - Team partition the caller reads.
 * @returns ExclusiveStartKey, or undefined for the first page.
 * @throws ProjectDataError when the cursor is malformed or belongs to another Team.
 */
function decodeStartedWorkItemPageCursor(value: string | undefined, directoryTeamId: string) {
  const key = decodePublicWorkItemPageCursor(value, directoryTeamId)
  return key ? { ...key, startedDirectoryTeamId: directoryTeamId } : undefined
}

/** Public Work Item store cursor を検証し DynamoDB key に戻します。 */
function decodePublicWorkItemPageCursor(
  value: string | undefined,
  directoryTeamId: string,
) {
  if (!value) return undefined
  try {
    const cursor = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8'),
    ) as Partial<PublicWorkItemPageCursor>
    if (
      cursor.version !== 1 ||
      cursor.directoryTeamId !== directoryTeamId ||
      typeof cursor.updatedAt !== 'string' ||
      !Number.isFinite(Date.parse(cursor.updatedAt)) ||
      typeof cursor.issueId !== 'string' ||
      !cursor.issueId
    ) {
      throw new TypeError('Invalid cursor payload.')
    }
    return {
      directoryTeamId,
      updatedAt: cursor.updatedAt,
      issueId: cursor.issueId,
    }
  } catch {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemPageCursor',
      'Work Item page cursor is invalid.',
    )
  }
}

/**
 * Team-local Issue ID を Workspace 内で一意な audit Work Item ID に変換します。
 */
export function createTeamIssueAuditEntityId(teamId: string, issueId: string) {
  return `team/${teamId}/issue/${issueId}`
}

/**
 * Team Issue 一覧 route で指定 Work Item を直接開く deep link を作成します。
 */
export function createTeamIssueDeepLink(teamId: string, issueId: string) {
  return `/teams/${encodeURIComponent(teamId)}/issues?${new URLSearchParams({ issueId }).toString()}`
}

/**
 * Builds the recipients and reasons for an assignment, status, schedule, or archive change.
 *
 * The accountable owner keeps the change-specific reasons. The creator receives one `creator`
 * candidate for the same change, so a creator who is also the owner still gets one Inbox row
 * after the projection groups candidates by member. Watchers are added by the projection from
 * current subscriptions; the actor is removed there as well.
 *
 * @param before - Work Item row before the mutation.
 * @param after - Work Item row after the mutation.
 * @returns Notification candidates stored in the audit metadata.
 */
export function createWorkItemNotificationCandidates(
  before: Pick<
    TeamIssueItem,
    'assigneeUserId' | 'workflowStatusId' | 'schedule' | 'archivedAt' | 'creatorMemberKey' | 'contributorAssignments'
  >,
  after: Pick<
    TeamIssueItem,
    'assigneeUserId' | 'workflowStatusId' | 'schedule' | 'archivedAt' | 'creatorMemberKey' | 'contributorAssignments'
  >,
) {
  const candidates: Array<{ memberKey: string; reason: string }> = []

  if (before.assigneeUserId !== after.assigneeUserId) {
    candidates.push({ memberKey: after.assigneeUserId, reason: 'assignment' })
  }

  if (before.workflowStatusId !== after.workflowStatusId) {
    candidates.push({ memberKey: after.assigneeUserId, reason: 'status-change' })
  }

  if (!workItemSchedulesEqual(before.schedule, after.schedule)) {
    candidates.push({ memberKey: after.assigneeUserId, reason: 'schedule-change' })
  }

  if (before.archivedAt !== after.archivedAt) {
    candidates.push({ memberKey: after.assigneeUserId, reason: 'archive-change' })
  }

  if (candidates.length > 0 && after.creatorMemberKey) {
    candidates.push({ memberKey: after.creatorMemberKey, reason: 'creator' })
  }

  return [
    ...candidates,
    ...createContributorNotificationCandidates(after, before.contributorAssignments ?? []),
  ]
}

/**
 * Notifies the members who newly take a share of a Work Item as contributors.
 *
 * A contributor hears only that they joined the work: status, schedule, and reminder
 * notifications stay with the accountable owner, and approvals and watchers keep their own
 * reasons. A member counts as newly added when they had no contributor entry before the change;
 * the owner and a member added with a share already `done` are left out, so a contributor
 * entry never doubles the owner's notifications.
 *
 * @param after - Work Item after the change.
 * @param previous - Contributors stored before the change; empty for a new Work Item.
 * @returns One `contributor` candidate per newly added member.
 */
export function createContributorNotificationCandidates(
  after: Pick<TeamIssueItem, 'assigneeUserId' | 'contributorAssignments'>,
  previous: readonly WorkItemContributorAssignment[],
): Array<{ memberKey: string; reason: string }> {
  const previousMembers = new Set(previous.flatMap((assignment) =>
    assignment.memberUserId === undefined ? [] : [assignment.memberUserId.toLowerCase()]))
  const owner = after.assigneeUserId.trim().toLowerCase()
  return (after.contributorAssignments ?? []).flatMap((assignment) => {
    const memberKey = assignment.memberUserId?.toLowerCase()
    if (!memberKey || memberKey === owner || previousMembers.has(memberKey) || assignment.status === 'done') {
      return []
    }
    return [{ memberKey, reason: 'contributor' }]
  })
}

/**
 * Notifies the assignee when a change is the one that put the Work Item
 * {@link WORK_ITEM_BASELINE_SLIP_NOTIFICATION_DAYS} or more days behind its baseline.
 *
 * @param after - Work Item after the change.
 * @param slip - Slip recorded for the change, if any.
 * @returns The `baseline-slip` candidate, or none.
 */
function createWorkItemBaselineSlipCandidates(
  after: Pick<TeamIssueItem, 'assigneeUserId'>,
  slip: WorkItemBaselineSlipChange | undefined,
): Array<{ memberKey: string; reason: string }> {
  if (!slip || !after.assigneeUserId) return []
  if (!crossesWorkItemBaselineSlipThreshold(slip, WORK_ITEM_BASELINE_SLIP_NOTIFICATION_DAYS)) return []
  return [{ memberKey: after.assigneeUserId, reason: 'baseline-slip' }]
}

/**
 * Describes a change that crossed the notification threshold, so the notification says why.
 *
 * @param slip - Slip recorded for the change, if any.
 * @returns The summary, or `undefined` when the change did not cross the threshold.
 */
function createWorkItemBaselineSlipMessage(slip: WorkItemBaselineSlipChange | undefined): NotificationMessage | undefined {
  if (!slip || !crossesWorkItemBaselineSlipThreshold(slip, WORK_ITEM_BASELINE_SLIP_NOTIFICATION_DAYS)) {
    return undefined
  }
  return createNotificationMessage('work-item.baseline-slip', { delayDays: slip.delayDays })
}

/**
 * Chooses the most specific text for a Work Item update notification and activity entry.
 *
 * @param before - Work Item before the update.
 * @param after - Work Item after the update.
 * @returns The notification message; its English text is the audit summary.
 */
function createWorkItemNotificationMessage(before: TeamIssueItem, after: TeamIssueItem): NotificationMessage {
  if (before.archivedAt !== after.archivedAt) {
    return createNotificationMessage(after.archivedAt ? 'work-item.archived' : 'work-item.restored')
  }

  if (before.assigneeUserId !== after.assigneeUserId) {
    return createNotificationMessage('work-item.assignment-changed')
  }

  if (before.statusCategory !== 'completed' && after.statusCategory === 'completed') {
    return createNotificationMessage('work-item.completed')
  }

  if (before.workflowStatusId !== after.workflowStatusId) {
    return createNotificationMessage('work-item.status-changed')
  }

  if (!workItemSchedulesEqual(before.schedule, after.schedule)) {
    return createNotificationMessage('work-item.schedule-changed')
  }

  return createNotificationMessage('work-item.updated')
}

function createTeamIssueEventId(createdAt: string, eventType: TeamIssueActivityType) {
  return `${createdAt}#${eventType}#${Math.random().toString(36).slice(2, 10)}`
}

function getDynamoDbEndpoint() {
  return loadServerConfig().dynamoDbEndpoint
}

function getEnv(name: string) {
  return loadServerConfig().environment[name]
}

/**
 * Reports whether a Work Item is out of open work, so dated notifications no longer apply.
 *
 * @param statusCategory - Workflow status category.
 * @param archivedAt - Archive timestamp, when archived.
 * @returns Whether the item is completed, canceled, or archived.
 */
function isClosedWorkItemState(statusCategory: WorkflowStatusCategory, archivedAt: unknown) {
  return statusCategory === 'completed' || statusCategory === 'canceled' || archivedAt !== undefined
}

/**
 * Builds the activity summary of an update that completed a Work Item through a manager's
 * completion Gate override.
 *
 * @param override - Override the manager used.
 * @returns Summary naming the unmet conditions and the reason.
 */
function createCompletionGateOverrideSummary(override: WorkItemCompletionGateOverrideRecord): string {
  return `Completed by overriding the completion Gate (${override.conditions.join(', ')}): ${override.reason}`
}
