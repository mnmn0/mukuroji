import {
  isWorkItemEffortMinutes,
  isWorkItemProgressPercent,
  isCanonicalWorkItemKey,
  isWorkItemHierarchyRank,
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  WORK_ITEM_RELATION_ID_LIMIT,
  WORK_ITEM_SCHEMA_VERSION,
  type CustomFieldValue,
  type WorkflowStatusCategory,
  type WorkItemAcceptanceCriterion,
  type WorkItemContributorAssignment,
  type WorkItemPriority,
  type ExternalWorkItemOrigin,
  type WorkItemSchedule,
} from '@mukuroji/contracts'
import { isStoredContributorAssignmentList } from './domain/contributor-assignments'
import { isStoredAcceptanceCriterionList } from './domain/acceptance-criteria'
import { isOptionalWorkItemActualDate } from './domain/actual-dates'
import { isStoredWorkItemOrigin } from './domain/work-item-origin'
import {
  deriveWorkItemScheduleDueDate,
  isCanonicalWorkItemSchedule,
} from './domain/work-item-schedule'

const WORK_ITEM_RELATION_ID_MAX_LENGTH = 512
const WORK_ITEM_RELATION_TARGET_ID_MAX_LENGTH = 256

/** DynamoDB に保存する strict canonical Work Item row です。 */
export type CanonicalWorkItemRecord = Record<string, unknown> & {
  /** Work Item contract の schema version です。 */
  schemaVersion: typeof WORK_ITEM_SCHEMA_VERSION
  /** State mutation の optimistic concurrency revision です。 */
  revision: number
  /** Workflow/custom field configuration の schema version です。 */
  workflowSchemaVersion: typeof WORK_ITEM_CONFIGURATION_SCHEMA_VERSION
  /** Work Item を所有する Workspace ID です。 */
  directoryId: string
  /** Workspace と Team を結合した primary partition key です。 */
  directoryTeamId: string
  /** Assigned Project がある場合の project GSI partition key です。 */
  directoryProjectId?: string
  /** Work Item を所有する Team ID です。 */
  teamId: string
  /** Work Item の遂行先 Project ID です。 */
  assignedProjectId?: string
  /** Team 内で Work Item を識別する sort key です。 */
  issueId: string
  /** Immutable Workspace-unique key such as `ABC-123`; absent on Work Items created before keys. */
  key?: string
  /** Import の冪等作成 payload を識別する SHA-256 digest です。 */
  importRequestDigest?: string
  /** Team/project 一覧で利用する表示順です。 */
  sortOrder: number
  /** Sibling order rank under the parent; absent until the Work Item is reordered. */
  hierarchyRank?: string
  /** Work Item の literal title です。 */
  title: string
  /** Work Item の説明です。 */
  description?: string
  /** 担当 Workspace member key です。 */
  assigneeUserId: string
  /** Contributors carrying out the work; absent when none. */
  contributorAssignments?: WorkItemContributorAssignment[]
  /** Acceptance criteria; absent when none. */
  acceptanceCriteria?: WorkItemAcceptanceCriterion[]
  /** Recorded remaining effort in minutes; absent until recorded. */
  remainingEffortMinutes?: number
  /** Manually recorded progress percentage; absent until recorded. */
  progressPercent?: number
  /** Work Item を作成した Workspace member key です。 */
  creatorMemberKey: string
  /** Request intake から作成された場合の source submission ID です。 */
  sourceRequestId?: string
  /** Member who sent the source request and the form title, kept for the completion notice. */
  sourceRequester?: {
    /** Member key of the requester. */
    memberKey: string
    /** Form title used as the notification title. */
    formTitle: string
  }
  /** Team Triage から作成された場合の source Entry ID です。 */
  sourceTriageEntryId?: string
  /** Origin of text written outside the Workspace; absent when a member wrote it. */
  origin?: ExternalWorkItemOrigin
  /** Workflow 内の現在 status ID です。 */
  workflowStatusId: string
  /** Stable Work Item Type identifier; legacy rows resolve to the built-in type. */
  workItemTypeId?: string
  /** 横断集計に利用する標準 status category です。 */
  statusCategory: WorkflowStatusCategory
  /** Configuration に対して検証済みの custom field values です。 */
  customFieldValues: Record<string, CustomFieldValue>
  /** Relation Graph から同期した辞書順の派生 relation ID 一覧です。 */
  relationIds: string[]
  /** Schedule から導出した YYYY-MM-DD の local calendar day projection です。 */
  dueDate: string
  /** Canonical schedule used by every planning view. */
  schedule: WorkItemSchedule
  /** Work Item の優先度です。 */
  priority: WorkItemPriority
  /** Priority value の直近変更時刻です。 */
  priorityUpdatedAt?: string
  /** Derived due date の直近変更時刻です。 */
  dueDateUpdatedAt?: string
  /** Local date when the Work Item first entered the started or completed category. */
  actualStartDate?: string
  /** Local date of the latest effective completion; present only while completed. */
  actualEndDate?: string
  /**
   * Time the item last returned to open work from completed, canceled, or archived. Overdue
   * escalations restart from it, so Project managers hear about a reopened item again.
   */
  reopenedAt?: string
  /** 作成日時の ISO 8601 timestamp です。 */
  createdAt: string
  /** 最終 state 更新日時の ISO 8601 timestamp です。 */
  updatedAt: string
  /** Reversible archive を適用した ISO 8601 timestamp です。 */
  archivedAt?: string
  /** Archive mutation を実行した Workspace member key です。 */
  archivedBy?: string
}

const forbiddenCanonicalWorkItemFields = [
  'assignee',
  'assigneeKey',
  'customFields',
  'migrationSource',
  'migrationSourceKey',
  'projectId',
  'source',
  'status',
  'titleKey',
  'workItemId',
] as const

/** 未知値が strict canonical Work Item storage row かを判定します。 */
export function isCanonicalWorkItemRecord(value: unknown): value is CanonicalWorkItemRecord {
  if (!isRecord(value)) {
    return false
  }

  return value.schemaVersion === WORK_ITEM_SCHEMA_VERSION &&
    hasCanonicalWorkItemRecordBase(value) &&
    hasCanonicalScheduleProjection(value)
}

/**
 * Validates the non-schedule fields of a canonical Work Item record.
 *
 * @param value - Candidate storage record.
 * @returns Whether all version-independent fields are canonical.
 */
function hasCanonicalWorkItemRecordBase(value: Record<string, unknown>): boolean {
  return isPositiveInteger(value.revision) &&
    value.workflowSchemaVersion === WORK_ITEM_CONFIGURATION_SCHEMA_VERSION &&
    isNonEmptyString(value.directoryId) &&
    isNonEmptyString(value.teamId) &&
    value.directoryTeamId === `${value.directoryId}#team#${value.teamId}` &&
    isNonEmptyString(value.issueId) &&
    (value.key === undefined || isCanonicalWorkItemKey(value.key)) &&
    (value.importRequestDigest === undefined ||
      isSha256Digest(value.importRequestDigest)) &&
    typeof value.sortOrder === 'number' &&
    Number.isFinite(value.sortOrder) &&
    (value.hierarchyRank === undefined || isWorkItemHierarchyRank(value.hierarchyRank)) &&
    isNonEmptyString(value.title) &&
    (value.description === undefined || typeof value.description === 'string') &&
    isNonEmptyString(value.assigneeUserId) &&
    // An empty list is stored as an absent attribute, so `[]` in a row is not canonical.
    (value.contributorAssignments === undefined ||
      (Array.isArray(value.contributorAssignments) && value.contributorAssignments.length > 0 &&
        isStoredContributorAssignmentList(value.contributorAssignments))) &&
    // Rows saved before acceptance criteria existed lack the attribute; an empty list is also stored absent.
    (value.acceptanceCriteria === undefined || isStoredAcceptanceCriterionList(value.acceptanceCriteria)) &&
    // Rows saved before remaining effort and progress existed lack both attributes.
    (value.remainingEffortMinutes === undefined || isWorkItemEffortMinutes(value.remainingEffortMinutes)) &&
    (value.progressPercent === undefined || isWorkItemProgressPercent(value.progressPercent)) &&
    isNonEmptyString(value.creatorMemberKey) &&
    (value.sourceRequestId === undefined || isNonEmptyString(value.sourceRequestId)) &&
    (value.sourceRequester === undefined || isSourceRequester(value.sourceRequester)) &&
    (value.sourceTriageEntryId === undefined ||
      isNonEmptyString(value.sourceTriageEntryId)) &&
    (value.origin === undefined || isStoredWorkItemOrigin(value.origin)) &&
    hasCanonicalProjectAssignment(value) &&
    forbiddenCanonicalWorkItemFields.every((field) => value[field] === undefined) &&
    isNonEmptyString(value.workflowStatusId) &&
    (value.workItemTypeId === undefined || isNonEmptyString(value.workItemTypeId)) &&
    isWorkflowStatusCategory(value.statusCategory) &&
    isCanonicalCustomFieldValues(value.customFieldValues) &&
    isCanonicalWorkItemRelationIds(value.relationIds) &&
    isWorkItemPriority(value.priority) &&
    isCanonicalUtcTimestamp(value.createdAt) &&
    isCanonicalUtcTimestamp(value.updatedAt) &&
    areUtcTimestampsChronological(value.createdAt, value.updatedAt) &&
    isOptionalCanonicalMutationTimestamp(
      value.priorityUpdatedAt,
      value.createdAt,
      value.updatedAt,
    ) &&
    isOptionalCanonicalMutationTimestamp(
      value.dueDateUpdatedAt,
      value.createdAt,
      value.updatedAt,
    ) &&
    isOptionalCanonicalMutationTimestamp(
      value.reopenedAt,
      value.createdAt,
      value.updatedAt,
    ) &&
    hasCanonicalArchiveState(value) &&
    isOptionalWorkItemActualDate(value.actualStartDate) &&
    isOptionalWorkItemActualDate(value.actualEndDate) &&
    hasConsistentActualDates(value)
}

/**
 * Checks that a recorded actual end belongs to a completed Work Item that also started.
 *
 * Rows without actual dates stay valid, because Work Items recorded before #374 have none.
 *
 * @param value - Candidate row whose date fields already passed the format checks.
 * @returns True when there is no end date, or the row is completed and its start is on or before its end.
 */
function hasConsistentActualDates(value: Record<string, unknown>): boolean {
  if (value.actualEndDate === undefined) {
    return true
  }
  return value.statusCategory === 'completed' &&
    typeof value.actualStartDate === 'string' &&
    typeof value.actualEndDate === 'string' &&
    value.actualStartDate <= value.actualEndDate
}

/**
 * Checks one optional field-specific occurrence inside the Work Item lifetime.
 *
 * @param value - Candidate field occurrence timestamp.
 * @param createdAt - Canonical Work Item creation timestamp.
 * @param updatedAt - Canonical latest aggregate update timestamp.
 * @returns True when absent or chronologically contained by the aggregate.
 */
function isOptionalCanonicalMutationTimestamp(
  value: unknown,
  createdAt: string,
  updatedAt: string,
): boolean {
  return value === undefined ||
    isCanonicalUtcTimestamp(value) &&
      areUtcTimestampsChronological(createdAt, value) &&
      areUtcTimestampsChronological(value, updatedAt)
}

/**
 * Checks that a schema-v2 schedule and its deadline projection agree exactly.
 *
 * @param value - Candidate schema-v2 row.
 * @returns Whether the schedule is valid and `dueDate` is its canonical projection.
 */
function hasCanonicalScheduleProjection(value: Record<string, unknown>): boolean {
  return isCanonicalWorkItemSchedule(value.schedule) &&
    value.dueDate === deriveWorkItemScheduleDueDate(value.schedule)
}

/** Canonical Work Item の derived relation ID 一覧を厳密検証します。 */
export function isCanonicalWorkItemRelationIds(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > WORK_ITEM_RELATION_ID_LIMIT) {
    return false
  }
  if (!value.every(isCanonicalWorkItemRelationId)) {
    return false
  }
  if (new Set(value).size !== value.length) {
    return false
  }
  return value.every((relationId, index) => index === 0 || value[index - 1]! < relationId)
}

function hasCanonicalProjectAssignment(value: Record<string, unknown>) {
  if (value.assignedProjectId === undefined) {
    return value.directoryProjectId === undefined
  }

  return isNonEmptyString(value.assignedProjectId) &&
    value.directoryProjectId === `${value.directoryId}#project#${value.assignedProjectId}`
}

/**
 * Validates the optional archive timestamp and actor as one atomic state.
 *
 * @param value - Candidate Work Item record.
 * @returns True when both archive fields are absent or jointly canonical.
 */
function hasCanonicalArchiveState(value: Record<string, unknown>) {
  if (value.archivedAt === undefined && value.archivedBy === undefined) {
    return true
  }
  return isNonEmptyString(value.archivedBy) &&
    isCanonicalWorkItemArchiveWindow(
      value.createdAt,
      value.archivedAt,
      value.updatedAt,
    )
}

function isCanonicalCustomFieldValues(
  value: unknown,
): value is Record<string, CustomFieldValue> {
  return isRecord(value) && Object.entries(value).every(([fieldId, fieldValue]) =>
    isNonEmptyString(fieldId) && isCanonicalCustomFieldValue(fieldValue)
  )
}

function isCanonicalCustomFieldValue(value: unknown): value is CustomFieldValue {
  return typeof value === 'string' ||
    typeof value === 'number' && Number.isFinite(value) ||
    typeof value === 'boolean' ||
    Array.isArray(value) && value.length <= 100 &&
      value.every((entry) => typeof entry === 'string')
}

function isCanonicalWorkItemRelationId(value: unknown) {
  if (typeof value !== 'string' || value.length > WORK_ITEM_RELATION_ID_MAX_LENGTH) {
    return false
  }
  const separatorIndex = value.indexOf(':')
  if (separatorIndex < 1) {
    return false
  }
  const type = value.slice(0, separatorIndex)
  const targetWorkItemId = value.slice(separatorIndex + 1)
  return isWorkItemRelationType(type) &&
    isNonEmptyString(targetWorkItemId) &&
    targetWorkItemId.length <= WORK_ITEM_RELATION_TARGET_ID_MAX_LENGTH
}

function isWorkflowStatusCategory(value: unknown): value is WorkflowStatusCategory {
  return value === 'backlog' ||
    value === 'unstarted' ||
    value === 'started' ||
    value === 'completed' ||
    value === 'canceled'
}

function isWorkItemPriority(value: unknown): value is WorkItemPriority {
  return value === 'high' || value === 'medium' || value === 'low'
}

function isWorkItemRelationType(value: string) {
  return value === 'parent' ||
    value === 'child' ||
    value === 'blocks' ||
    value === 'blockedBy' ||
    value === 'related' ||
    value === 'duplicate'
}

function isPositiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/**
 * Checks a real canonical ISO Work Item date.
 *
 * @param value - Candidate due date.
 * @returns True for a canonical real calendar day.
 */
export function isCanonicalWorkItemDueDate(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
  if (!match) {
    return false
  }
  const yearText = match[1]
  const monthText = match[2]
  const dayText = match[3]
  if (!yearText || !monthText || !dayText) {
    return false
  }
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
}

/**
 * Checks that canonical Work Item timestamps form one creation-to-archive-to-update window.
 *
 * @param createdAt - Candidate Work Item creation timestamp.
 * @param archivedAt - Candidate Work Item archive timestamp.
 * @param updatedAt - Candidate Work Item update timestamp.
 * @returns True when all timestamps are canonical and chronologically ordered.
 */
export function isCanonicalWorkItemArchiveWindow(
  createdAt: unknown,
  archivedAt: unknown,
  updatedAt: unknown,
): boolean {
  return isCanonicalUtcTimestamp(createdAt) &&
    isCanonicalUtcTimestamp(archivedAt) &&
    isCanonicalUtcTimestamp(updatedAt) &&
    areUtcTimestampsChronological(createdAt, archivedAt) &&
    areUtcTimestampsChronological(archivedAt, updatedAt)
}

/**
 * Checks a canonical millisecond-precision UTC ISO timestamp.
 *
 * @param value - Candidate timestamp.
 * @returns True when parsing and canonical serialization are lossless.
 */
function isCanonicalUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false
  }
  const timestamp = new Date(value)
  return Number.isFinite(timestamp.getTime()) && timestamp.toISOString() === value
}

/**
 * Compares two already-canonical UTC timestamps by their epoch values.
 *
 * @param earlier - Timestamp expected to occur first.
 * @param later - Timestamp expected to occur second.
 * @returns True when the timestamps are chronologically ordered.
 */
function areUtcTimestampsChronological(earlier: string, later: string): boolean {
  return new Date(earlier).getTime() <= new Date(later).getTime()
}

/**
 * Checks a lowercase SHA-256 digest.
 *
 * @param value - Candidate digest.
 * @returns True for exactly 32 bytes of lowercase hexadecimal text.
 */
function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim()
}

/**
 * Checks the stored requester of a Work Item made from a request.
 *
 * @param value - Stored `sourceRequester` value.
 * @returns Whether it names a member key and a form title.
 */
function isSourceRequester(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.memberKey) && typeof value.formTitle === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
