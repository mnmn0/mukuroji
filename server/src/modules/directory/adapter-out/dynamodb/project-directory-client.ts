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
  getConfiguredAuditTableName,
} from '../../../audit'
import type {
  MutationAuditContext,
  MutationAuditEventInput,
} from '../../../audit'
import {
  createWebhookGrantCleanupDirectoryId,
  createWebhookGrantCleanupEntryKey,
  createWebhookGrantCleanupEntryKeyPrefix,
  createWebhookGrantCleanupItem,
  createWebhookMemberAuthorizationKey,
  createWebhookProjectAuthorizationSortKey,
  createWebhookResourceAuthorizationKey,
  createWebhookTeamAuthorizationSortKey,
  createWebhookTeamGrantDirectoryId,
  createWebhookTeamGrantEntryKey,
  createWebhookTeamGrantItem,
} from '../../../developer-platform'
import {
  isWorkspaceMemberRowActive,
} from '../../../workspace-access'
import type {
  WorkspaceMemberStatus,
} from '../../../workspace-access'
import {
  ProjectDataError,
} from '../../project-data-error'
import {
  isProjectQuickAccessItems,
} from '../../domain/project-quick-access'
import {
  isMemberPreferencesRevision,
  memberPreferenceValuesEqual,
  readMemberPreferenceValues,
  readUpdateMemberPreferencesInput,
} from '../../domain/member-preferences'
import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb'
import type {
  TableDescription,
} from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb'
import type {
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  DIRECTORY_DISPLAY_NAME_MAX_LENGTH,
  DIRECTORY_REORDER_MAX_ITEMS,
  DIRECTORY_TEAM_DESCRIPTION_MAX_LENGTH,
  isProjectLifecycleState,
  PROJECT_LIFECYCLE_STATES_REJECTING_NEW_WORK_ITEMS,
  PROJECT_QUICK_ACCESS_MAX_REVISION,
  type DirectoryAdministrationResponse,
  type MemberPreferences,
  type OrgStructure,
  type MemberPreferenceValues,
  type ProjectCharter,
  type ProjectCharterState,
  type ProjectCharterSummary,
  type ProjectLifecycleState,
  type ProjectQuickAccessItem,
  type ProjectQuickAccessPreferences,
  type RenameDirectoryProjectResponse,
  type RenameDirectoryTeamResponse,
  type ReorderDirectoryProjectsInput,
  type ReorderDirectoryTeamsInput,
  type RestoreDirectoryProjectResponse,
  type RestoreDirectoryTeamResponse,
  type UpdateDirectoryTeamProfileResponse,
  type UpdateMemberPreferencesInput,
  type UpdateProjectQuickAccessPreferencesInput,
} from '@mukuroji/contracts'
import {
  createPlanningUpdateProjectTargetRecordKey,
  PLANNING_STORAGE_SCHEMA_VERSION,
} from '../../../planning'
import { createDirectoryResourceId } from '../../domain/resource-id'
import {
  EMPTY_ORG_STRUCTURE,
  listUnknownOrgStructureTeamIds,
  readReplaceOrgStructureCommand,
  readStoredOrgStructure,
  type ReplaceOrgStructureCommand,
} from '../../domain/org-structure'
import {
  createOrgStructureItem,
  createOrgStructureKey,
  isOrgStructureItem,
  ORG_STRUCTURE_ENTRY_TYPE,
} from './org-structure-item'
import {
  createEmptyProjectCharter,
  isStoredProjectCharter,
  listChangedProjectCharterFields,
  readInitialProjectLifecycleState,
  resolveProjectLifecycleState,
  toProjectCharterSummary,
  type StoredProjectLifecycleState,
} from '../../domain/project-charter'

/**
 * プロジェクトごとの権限ロールです。
 */
export type ProjectRole = 'manager' | 'member' | 'viewer'

/**
 * active project と現在ユーザーの role を 1 directory read で返す行です。
 */
export type ProjectAccessEntry = {
  /**
   * Canonical owner Team when the access source can identify it.
   */
  teamId?: string
  /**
   * active project ID です。
   */
  projectId: string
  /**
   * 現在ユーザーに割り当てられた project role です。
   */
  role?: ProjectRole
}

/**
 * project 作成者を manager として登録するための context です。
 */
export type ProjectCreatorContext = {
  /**
   * Cognito user を正規化した member key です。
   */
  userKey: string
  /**
   * project manager row 作成と競合させる Workspace member version です。
   */
  workspaceMemberVersion: number
}

/** Project role mutation と直列化する Workspace member generation です。 */
export type WorkspaceMemberAuthorizationGeneration =
  | {
    /** 読み込み時点で Workspace member row が存在することを表します。 */
    exists: true
    /** 読み込み時点の member version です。 */
    version: number
    /** 読み込み時点の lifecycle status です。 */
    status: WorkspaceMemberStatus
  }
  | {
    /** 読み込み時点で Workspace member row が存在しないことを表します。 */
    exists: false
  }

/**
 * サイドバー上のプロジェクトを識別しやすくする表示色です。
 */
type ProjectTone = 'blue' | 'purple' | 'green' | 'yellow'

/**
 * DynamoDB に保存する team directory item です。
 */
/** Durable receipt of a successful restore, stored on the restored row. */
type DirectoryRestoreReceipt = {
  /** Hash of the Workspace, actor, and `Idempotency-Key` of the restore request. */
  idempotencyKeyHash: string
  /** Fingerprint of the restore request, so a reused key with another request is refused. */
  requestFingerprint: string
}

type ProjectDirectoryTeamItem = {
  /**
   * ユーザーごとの directory partition key です。
   */
  directoryId: string
  /**
   * チームとプロジェクトを並べ替える sort key です。
   */
  entryKey: string
  /**
   * item 種別です。
   */
  entryType: 'team'
  /**
   * Webhook authorization GSI の resource partition key です。
   */
  webhookAuthorizationKey?: string
  /**
   * Webhook authorization GSI の Team sort key です。
   */
  webhookAuthorizationSortKey?: string
  /**
   * 所属チーム ID です。
   */
  teamId: string
  /**
   * チームの表示順です。
   */
  teamSortOrder: number
  /**
   * 日本語表示名です。
   */
  nameJa: string
  /**
   * 英語表示名です。
   */
  nameEn: string
  /**
   * チーム配下を初期展開するかどうかです。
   */
  expanded?: boolean
  /**
   * Display position set by a reorder. Rows without it are placed by `teamSortOrder`.
   */
  displayOrder?: number
  /**
   * Counts renames, so a delayed search projection of an older name cannot replace a newer one.
   * Rows without it were never renamed.
   */
  nameRevision?: number
  /**
   * User who created the Team, kept so a search document recreated after a restore keeps its
   * creator. Rows created before it was recorded lack it.
   */
  creatorUserId?: string
  /**
   * Counts archives and restores. Added to the other revisions, it fences search projections so
   * a delayed projection cannot recreate the document of an archived row. Rows without it were
   * never archived.
   */
  lifecycleRevision?: number
  /** Receipt of the last restore, so a retry of it after a lost response is recognized. */
  restoreReceipt?: DirectoryRestoreReceipt
  /** Free-text description set on the Team settings screen. */
  description?: string
  /** Member key of the Team leader set on the Team settings screen. */
  leaderMemberKey?: string
  /**
   * Counts profile updates, so a stale update cannot overwrite a newer description or leader.
   * Rows without it were never updated.
   */
  profileRevision?: number
  /**
   * Idempotency key hash and request fingerprint of the update that stored the current profile
   * revision, so a retry of that same request is answered as the success it was.
   */
  profileRequestKey?: string
  /**
   * アーカイブ済みの場合に設定する ISO 8601 timestamp です。
   */
  archivedAt?: string
}

/**
 * DynamoDB に保存する project directory item です。
 */
type ProjectDirectoryProjectItem = {
  /**
   * ユーザーごとの directory partition key です。
   */
  directoryId: string
  /**
   * チームとプロジェクトを並べ替える sort key です。
   */
  entryKey: string
  /**
   * item 種別です。
   */
  entryType: 'project'
  /**
   * Webhook authorization GSI の resource partition key です。
   */
  webhookAuthorizationKey?: string
  /**
   * Webhook authorization GSI の Project sort key です。
   */
  webhookAuthorizationSortKey?: string
  /**
   * 所属チーム ID です。
   */
  teamId: string
  /**
   * チームの表示順です。
   */
  teamSortOrder: number
  /**
   * 日本語表示名です。
   */
  nameJa: string
  /**
   * 英語表示名です。
   */
  nameEn: string
  /**
   * プロジェクト ID です。
   */
  projectId: string
  /**
   * チーム内のプロジェクト表示順です。
   */
  projectSortOrder: number
  /**
   * サイドバー上のプロジェクト表示色です。
   */
  tone?: ProjectTone
  /**
   * Display position within the Team set by a reorder. Rows without it are placed by
   * `projectSortOrder`.
   */
  displayOrder?: number
  /**
   * Counts renames and color changes. Added to the charter revision, it fences the Project's
   * search projection. Rows without it were never renamed.
   */
  nameRevision?: number
  /**
   * User who created the Project, kept so a search document recreated after a restore keeps its
   * creator. Rows created before it was recorded lack it.
   */
  creatorUserId?: string
  /**
   * Counts archives and restores. Added to the other revisions, it fences search projections so
   * a delayed projection cannot recreate the document of an archived row. Rows without it were
   * never archived.
   */
  lifecycleRevision?: number
  /** Receipt of the last restore, so a retry of it after a lost response is recognized. */
  restoreReceipt?: DirectoryRestoreReceipt
  /**
   * アーカイブ済みの場合に設定する ISO 8601 timestamp です。
   */
  archivedAt?: string
  /** Stored lifecycle state. Legacy rows without it are `active`. */
  lifecycleState?: StoredProjectLifecycleState
  /** Stored Project charter. Legacy rows without it have an empty charter. */
  charter?: ProjectCharter
  /** Compare-and-swap revision shared by charter and lifecycle changes. */
  charterRevision?: number
  /** ISO 8601 timestamp of the last charter or lifecycle change. */
  charterUpdatedAt?: string
}

/**
 * Number of ConditionCheck items that keep a Project managed when a manager steps down:
 * the remaining manager's Project row and their Workspace member row.
 */
const remainingProjectManagerGuardItemCount = 2

/**
 * How long a remaining manager's Workspace access must still last to count. The commit-time
 * guard compares the stored expiry with a fixed time because DynamoDB conditions cannot read the
 * clock, so a manager whose access ends within this margin of the check is not counted, and the
 * margin covers the time between the check and the commit.
 */
const remainingProjectManagerExpiryMarginMs = 60_000

/**
 * Time left before `activeUntil` that a write must still have when it sends its transaction.
 * A write that took longer between the check and the send gives up with a conflict instead of
 * committing a guard that may no longer cover the remaining manager.
 */
const remainingProjectManagerSendBudgetMs = 30_000

/**
 * Another manager who keeps a Project managed while the target manager is demoted or removed.
 */
type RemainingProjectManager = {
  /** Sort key of the remaining manager's Project member row. */
  entryKey: string
  /** Normalized member key of the remaining manager. */
  memberKey: string
  /** ISO 8601 time until which the Workspace membership was found to stay active. */
  activeUntil: string
}

/**
 * DynamoDB に保存する project member item です。
 */
type ProjectMemberItem = {
  /**
   * ユーザーごとの directory partition key です。
   */
  directoryId: string
  /**
   * project/member を識別する sort key です。
   */
  entryKey: string
  /**
   * item 種別です。
   */
  entryType: 'project-member'
  /**
   * Webhook authorization GSI の member partition key です。
   */
  webhookAuthorizationKey?: string
  /**
   * Webhook authorization GSI の Project sort key です。
   */
  webhookAuthorizationSortKey?: string
  /**
   * 所属プロジェクト ID です。
   */
  projectId: string
  /**
   * Cognito user を識別する正規化済み member key です。
   */
  memberKey: string
  /**
   * Cognito user のメールアドレスです。旧 item 互換の cache としてのみ利用します。
   */
  email?: string
  /**
   * 画面に表示するメンバー名です。旧 item 互換の cache としてのみ利用します。
   */
  name?: string
  /**
   * プロジェクト内の権限ロールです。
   */
  role: ProjectRole
  /**
   * member item の作成日時です。
   */
  createdAt: string
  /**
   * member item の更新日時です。
   */
  updatedAt: string
  /**
   * Retain 済み旧 row が論理削除されている場合の timestamp です。
   */
  archivedAt?: string
}

/**
 * DynamoDB に保存する team/project/member directory item です。
 */
type ProjectDirectoryItem = ProjectDirectoryTeamItem | ProjectDirectoryProjectItem | ProjectMemberItem

/** Viewer-owned ordered Project shortcuts stored beside the canonical directory rows. */
type ProjectQuickAccessPreferencesItem = {
  /** Synthetic viewer-specific partition key. */
  directoryId: string
  /** Quick-access preference sort key. */
  entryKey: string
  /** Sidecar row discriminator. */
  entryType: 'project-quick-access'
  /** Authenticated member key that owns this preference. */
  memberKey: string
  /** Workspace that contains the referenced Projects. */
  workspaceId: string
  /** Projects in the viewer's stable preferred order. */
  items: ProjectQuickAccessItem[]
  /** Compare-and-swap revision. */
  revision: number
  /** ISO 8601 timestamp of the latest successful replacement. */
  updatedAt: string
}

/** Member-owned display preferences stored beside the canonical directory rows. */
type MemberPreferencesItem = MemberPreferenceValues & {
  /** Synthetic member-specific partition key. */
  directoryId: string
  /** Member preference sort key. */
  entryKey: string
  /** Sidecar row discriminator. */
  entryType: 'member-preferences'
  /** Authenticated member key that owns these preferences. */
  memberKey: string
  /** Workspace the member belongs to. */
  workspaceId: string
  /** Compare-and-swap revision. */
  revision: number
  /** ISO 8601 timestamp of the latest successful replacement. */
  updatedAt: string
}

/** Idempotency key and input of one Team administration request, such as a Team-wide grant. */
export type TeamGrantRequest = {
  /** Hash of the caller's idempotency key, scoped to the Workspace and the caller. */
  idempotencyKeyHash: string
  /** Fingerprint of the request the key was first used with. */
  requestFingerprint: string
}

/** Receipt binding a Team administration request's idempotency key to its input, in a sidecar partition. */
type TeamGrantRequestItem = {
  /** Sidecar partition of the Workspace's grant receipts. */
  directoryId: string
  /** `KEY#` and the idempotency key hash. */
  entryKey: string
  /** Sidecar row discriminator. */
  entryType: 'team-grant-request'
  /** Workspace that owns the receipt. */
  workspaceId: string
  /** Fingerprint of the request the key was first used with. */
  requestFingerprint: string
  /** ISO 8601 timestamp of the latest accepted use of the key. */
  createdAt: string
}

/** Webhook grant から強整合確認する Team / Project source locator です。 */
type ProjectWebhookGrantSource = {
  /** Grant が対象にする Team ID です。 */
  teamId: string
  /** Team source row の base-table sort key です。 */
  teamSourceEntryKey: string
  /** Project source row の base-table sort key です。 */
  projectSourceEntryKey: string
}

/**
 * サイドバーに表示するプロジェクト行です。
 */
export type ProjectDirectoryProjectResponse = {
  /**
   * タスク一覧の projectId として使う一意な ID です。
   */
  id: string
  /**
   * サイドバーと画面タイトルに表示するプロジェクト名です。
   */
  name: string
  /**
   * サイドバー上のプロジェクトアイコン色です。
   */
  tone?: ProjectTone
  /** Current lifecycle state of the Project. */
  lifecycleState: ProjectLifecycleState
  /** Charter fields shown in the Project directory, when any is set. */
  charter?: ProjectCharterSummary
}

/**
 * サイドバーに表示するチーム行です。
 */
export type ProjectDirectoryTeamResponse = {
  /**
   * チームを識別する一意な ID です。
   */
  id: string
  /**
   * サイドバーに表示するチーム名です。
   */
  name: string
  /**
   * 初期表示時にチーム配下を展開するかどうかです。
   */
  expanded: boolean
  /**
   * チームに紐づくプロジェクト一覧です。
   */
  projects: ProjectDirectoryProjectResponse[]
}

/**
 * チーム/プロジェクト一覧 API が返す response body です。
 */
export type ProjectDirectoryResponse = {
  /**
   * DB に登録されているチームとプロジェクトの階層です。
   */
  teams: ProjectDirectoryTeamResponse[]
}

/**
 * チーム作成 API が受け取る request body です。
 */
export type CreateTeamRequestBody = {
  /**
   * locale 非依存で扱うチーム名です。
   */
  name?: unknown
  /**
   * 日本語表示名です。
   */
  nameJa?: unknown
  /**
   * 英語表示名です。
   */
  nameEn?: unknown
  /**
   * 初期表示時にチーム配下を展開するかどうかです。
   */
  expanded?: unknown
}

/**
 * チーム作成 API が返す response body です。
 */
export type CreateTeamResponse = {
  /**
   * 作成したチーム行です。
   */
  team: ProjectDirectoryTeamResponse
}

/**
 * Most authorization condition checks a directory change carries: the caller's membership, the
 * Enterprise control row, and the OrgUnit structure revision that expanded OrgUnit scopes
 * (ADR 0097). Archiving a Team keeps this room free so its restore still fits one transaction.
 */
const DIRECTORY_RESTORE_AUTHORIZATION_RESERVE = 3

/** Condition checks proving the caller is still authorized when a directory change commits. */
export type DirectoryAuthorizationConditionChecks = NonNullable<
  TransactWriteCommandInput['TransactItems']
>

/** What the search document of a Project is built from, read in one snapshot. */
export type ProjectSearchSource = {
  /** Whether the Project row is archived, so its search document must be absent. */
  archived: boolean
  /** Whether the owning Team row is archived, read in the same snapshot as the Project. */
  teamArchived: boolean
  /** Charter state of the Project. */
  state: ProjectCharterState
  /** Project directory row with the Japanese name. */
  project: ProjectDirectoryProjectResponse
  /** English display name. */
  englishName: string
  /** User who created the Project, when the row records it. */
  creatorUserId?: string
  /**
   * Charter revision plus rename count plus archive and restore count. All only grow, so a later
   * snapshot has a larger value whenever any of them changed.
   */
  sourceRevision: number
}

/** What the search document of a Team is built from, read in one snapshot. */
export type TeamSearchSource = {
  /** Whether the Team row is archived, so its search document must be absent. */
  archived: boolean
  /** Japanese display name. */
  nameJa: string
  /** English display name. */
  nameEn: string
  /** User who created the Team, when the row records it. */
  creatorUserId?: string
  /**
   * Rename count plus archive and restore count. Both only grow, so a later snapshot has a larger
   * value whenever either changed.
   */
  sourceRevision: number
}

/**
 * プロジェクト作成 API が受け取る request body です。
 */
export type CreateProjectRequestBody = {
  /** Internal template application が response-loss retry 間で固定する Project ID です。 */
  idempotencyResourceId?: unknown
  /**
   * locale 非依存で扱うプロジェクト名です。
   */
  name?: unknown
  /**
   * 日本語表示名です。
   */
  nameJa?: unknown
  /**
   * 英語表示名です。
   */
  nameEn?: unknown
  /**
   * サイドバー上のプロジェクト表示色です。
   */
  tone?: unknown
  /** Optional initial lifecycle state: proposed, approved, or active (default). */
  lifecycleState?: unknown
}

/**
 * プロジェクト作成 API が返す response body です。
 */
export type CreateProjectResponse = {
  /**
   * 作成したプロジェクト行です。
   */
  project: ProjectDirectoryProjectResponse
}

/**
 * チームアーカイブ API が返す response body です。
 */
export type ArchiveTeamResponse = {
  /**
   * アーカイブしたチーム ID です。
   */
  teamId: string
  /**
   * アーカイブ日時の ISO 8601 timestamp です。
   */
  archivedAt: string
}

/**
 * プロジェクトアーカイブ API が返す response body です。
 */
export type ArchiveProjectResponse = {
  /**
   * プロジェクトが所属していたチーム ID です。
   */
  teamId: string
  /**
   * アーカイブしたプロジェクト ID です。
   */
  projectId: string
  /**
   * アーカイブ日時の ISO 8601 timestamp です。
   */
  archivedAt: string
}

/** Canonical Work Item revision that must remain unchanged while archiving a Project. */
export type ProjectArchiveWorkItemRevisionGuard = {
  /** Team that owns the dependency endpoint. */
  teamId: string
  /** Team-local canonical Work Item identifier. */
  workItemId: string
  /** Revision observed while checking the Work Item's assigned Project. */
  expectedRevision: number
}

/**
 * プロジェクト権限管理画面に表示する member 行です。
 */
export type ProjectMemberResponseItem = {
  /**
   * 正規化済み member key です。
   */
  id: string
  /**
   * Cognito user のメールアドレスです。
   */
  email: string
  /**
   * Cognito user pool 内の username です。
   */
  username?: string
  /**
   * 画面に表示するメンバー名です。
   */
  name?: string
  /**
   * Cognito user が有効かどうかです。
   */
  enabled?: boolean
  /**
   * Cognito user status です。
   */
  status?: string
  /**
   * Workspace membership の利用状態です。
   */
  workspaceStatus?: WorkspaceMemberStatus
  /**
   * Workspace role of the member, so the Project screen can tell guests apart; absent when the
   * Workspace member row is missing.
   */
  workspaceRole?: 'owner' | 'admin' | 'member' | 'guest'
  /**
   * When the member's Workspace access ends (ISO 8601); absent when it does not end.
   */
  accessExpiresAt?: string
  /**
   * プロジェクト内の権限ロールです。
   */
  role: ProjectRole
  /**
   * member item の更新日時です。
   */
  updatedAt: string
}

/**
 * プロジェクトメンバー一覧 API が返す response body です。
 */
export type ProjectMembersResponse = {
  /**
   * 取得対象の project ID です。
   */
  projectId: string
  /**
   * DynamoDB から取得した member 一覧です。
   */
  members: ProjectMemberResponseItem[]
}

/**
 * プロジェクトメンバー更新 API が受け取る request body です。
 */
export type UpdateProjectMemberRequestBody = {
  /**
   * Cognito user を参照する ID です。
   */
  userId?: unknown
  /**
   * Cognito user のメールアドレスです。旧 client 互換で userId と同義に扱います。
   */
  email?: unknown
  /**
   * 表示名です。Cognito master 化後は保存せず無視します。
   */
  name?: unknown
  /**
   * 付与するプロジェクトロールです。
   */
  role?: unknown
}

/** Options of a Project member role update. */
export type UpdateProjectMemberOptions = {
  /**
   * Refuses the update unless the member already holds a higher role in the Project, so the
   * update never creates a membership or raises a role.
   */
  demotionOnly?: boolean
}

/** Rank of each Project role, higher for more access. */
const projectRoleRank: Readonly<Record<ProjectRole, number>> = { viewer: 1, member: 2, manager: 3 }

/**
 * プロジェクトメンバー更新 API が返す response body です。
 */
export type UpdateProjectMemberResponse = {
  /**
   * 更新した member 行です。
   */
  member: ProjectMemberResponseItem
}

/**
 * プロジェクトメンバー削除 API が返す response body です。
 */
export type RemoveProjectMemberResponse = {
  /**
   * 取得対象の project ID です。
   */
  projectId: string
  /**
   * 削除した member key です。
   */
  memberId: string
}

/**
 * API handler から利用する team/project directory client の最小 interface です。
 */
export type ProjectDirectoryClient = {
  /** Builds commit-time conditions proving a Team and optional Project remain active.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that must remain active through commit.
   * @param projectId - Optional Project that must remain active through commit.
   * @returns DynamoDB condition checks for the dependent transaction.
   */
  createActiveReferenceConditionChecks?(
    directoryId: string,
    teamId: string,
    projectId?: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>>
  /** Builds a commit-time condition proving a Project still accepts new Work Items.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project the new Work Item is assigned to.
   * @returns A DynamoDB condition check for the creating transaction.
   */
  createNewWorkItemProjectConditionCheck?(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]>
  /** Builds a condition proving a Project member retains the requested role at commit time.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param projectId - Project whose membership authorizes the action.
   * @param memberKey - Workspace member key whose role must remain active.
   * @param minimumRole - Minimum role required by the dependent transaction.
   * @returns A membership condition, or undefined when no matching direct grant exists.
   */
  createProjectAccessConditionCheck?(
    directoryId: string,
    projectId: string,
    memberKey: string,
    minimumRole: ProjectRole,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number] | undefined>
  /** Builds a commit-time condition proving a Project charter still names the given owner.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project whose charter is checked.
   * @param ownerUserId - Member key the charter owner must still be.
   * @returns A DynamoDB condition check for the dependent transaction.
   */
  createProjectCharterOwnerConditionCheck?(
    directoryId: string,
    teamId: string,
    projectId: string,
    ownerUserId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]>
  /**
   * Builds a commit-time condition proving a Project charter does not name a precedent yet.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project whose charter is checked.
   * @returns A DynamoDB condition check for the dependent transaction.
   */
  createProjectCharterWithoutPrecedentConditionCheck?(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]>
  /**
   * Builds a commit-time condition proving a Project is closed and not archived.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project checked.
   * @returns A DynamoDB condition check for the dependent transaction.
   */
  createClosedProjectConditionCheck?(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]>
  /**
   * DynamoDB から sidebar 用の team/project 階層を取得します。
   */
  getProjectDirectory(
    directoryId: string,
    locale: Locale,
    consistentRead?: boolean,
  ): Promise<ProjectDirectoryResponse>
  /**
   * Reads the authenticated member's ordered Project quick-access preference.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key that owns the preference.
   * @param consistentRead - Whether DynamoDB must return the latest committed value.
   * @returns The stored preference or the revision-zero default.
   */
  getProjectQuickAccess(
    directoryId: string,
    memberKey: string,
    consistentRead?: boolean,
  ): Promise<ProjectQuickAccessPreferences>
  /**
   * Replaces the authenticated member's complete Project quick-access order.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key that owns the preference.
   * @param input - Complete next order and its expected revision.
   * @returns The committed preference with its incremented revision.
   */
  replaceProjectQuickAccess(
    directoryId: string,
    memberKey: string,
    input: UpdateProjectQuickAccessPreferencesInput,
  ): Promise<ProjectQuickAccessPreferences>
  /**
   * Reads the authenticated member's display preferences.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key that owns the preferences.
   * @param consistentRead - Whether DynamoDB must return the latest committed value.
   * @returns The stored preferences or the revision-zero default.
   */
  getMemberPreferences(
    directoryId: string,
    memberKey: string,
    consistentRead?: boolean,
  ): Promise<MemberPreferences>
  /**
   * Replaces the authenticated member's complete display preferences.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key that owns the preferences.
   * @param input - Complete next preferences and their expected revision.
   * @returns The committed preferences with their incremented revision.
   */
  replaceMemberPreferences(
    directoryId: string,
    memberKey: string,
    input: UpdateMemberPreferencesInput,
  ): Promise<MemberPreferences>
  /**
   * active project と指定 member の role を 1 directory read で取得します。
   */
  getProjectAccess(
    directoryId: string,
    projectId: string,
    memberKey: string,
  ): Promise<ProjectAccessEntry | undefined>
  /**
   * active project と指定 member の role を 1 directory read で取得します。
   */
  getProjectAccessList(directoryId: string, memberKey: string): Promise<ProjectAccessEntry[]>
  /**
   * ユーザーの directory に指定 project ID が含まれるかどうかを判定します。
   */
  hasProjectAccess(directoryId: string, projectId: string): Promise<boolean>
  /**
   * 指定ユーザーが持つ project role を DynamoDB から取得します。
   */
  getProjectRole(
    directoryId: string,
    projectId: string,
    memberKey: string,
  ): Promise<ProjectRole | undefined>
  /**
   * DynamoDB から project member 一覧を取得します。
   */
  getProjectMembers(
    directoryId: string,
    projectId: string,
    teamId?: string,
  ): Promise<ProjectMembersResponse>
  /**
   * Lists every Team that has a directory row for a Project ID, archived Projects and Teams
   * included, so a caller can tell whether member rows, which carry no Team, belong to one Team.
   *
   * @param directoryId - Workspace directory ID.
   * @param projectId - Project ID.
   * @returns Owner Team IDs, sorted and without duplicates.
   */
  listProjectOwnerTeamIds(directoryId: string, projectId: string): Promise<string[]>
  /**
   * DynamoDB の project member role を作成または更新します。
   *
   * With `options.demotionOnly`, only lowers the role of an existing Project member, so a member
   * who may no longer be given anything, such as one whose access expired, can still hand over
   * a manager role (ADR 0095).
   */
  updateProjectMember(
    directoryId: string,
    projectId: string,
    memberKey: string,
    input: UpdateProjectMemberRequestBody,
    expectedWorkspaceMemberVersion: number,
    auditContext?: MutationAuditContext,
    options?: UpdateProjectMemberOptions,
  ): Promise<UpdateProjectMemberResponse>
  /**
   * Grants a Project role only when the member has none, so an existing role is never changed.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team that must own the Project.
   * @param projectId - Project to grant.
   * @param memberKey - Member to add.
   * @param input - Role and display details of the member.
   * @param expectedWorkspaceMemberVersion - Workspace member version read before the grant.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns Whether the role was added; false when the member already belonged to the Project.
   */
  addProjectMemberIfAbsent(
    directoryId: string,
    teamId: string,
    projectId: string,
    memberKey: string,
    input: UpdateProjectMemberRequestBody,
    expectedWorkspaceMemberVersion: number,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<{ added: boolean }>
  /**
   * Binds the idempotency key of a Team-wide grant to its input before any Project is written.
   *
   * @param directoryId - Workspace directory identifier.
   * @param grantRequest - Idempotency key hash and request fingerprint of the grant.
   */
  bindTeamGrantRequest(directoryId: string, grantRequest: TeamGrantRequest): Promise<void>
  /**
   * DynamoDB から project member role を削除します。
   */
  removeProjectMember(
    directoryId: string,
    projectId: string,
    memberKey: string,
    auditContext?: MutationAuditContext,
    expectedWorkspaceMemberGeneration?: WorkspaceMemberAuthorizationGeneration,
  ): Promise<RemoveProjectMemberResponse>
  /**
   * DynamoDB にチームを作成します。
   */
  createTeam(
    directoryId: string,
    input: CreateTeamRequestBody,
    auditContext?: MutationAuditContext,
    creatorUserId?: string,
  ): Promise<CreateTeamResponse>
  /**
   * DynamoDB に指定チーム配下のプロジェクトを作成します。
   */
  createProject(
    directoryId: string,
    teamId: string,
    input: CreateProjectRequestBody,
    creator: ProjectCreatorContext,
    auditContext?: MutationAuditContext,
    completionTransactItems?: NonNullable<TransactWriteCommandInput['TransactItems']>,
  ): Promise<CreateProjectResponse>
  /**
   * DynamoDB 上のチームをアーカイブします。
   */
  archiveTeam(
    directoryId: string,
    teamId: string,
    auditContext: MutationAuditContext | undefined,
    expectedPlanningRevision: number,
  ): Promise<ArchiveTeamResponse>
  /**
   * DynamoDB 上のチーム配下プロジェクトをアーカイブします。
   */
  archiveProject(
    directoryId: string,
    teamId: string,
    projectId: string,
    auditContext: MutationAuditContext | undefined,
    expectedPlanningRevision: number,
    workItemRevisionGuards: readonly ProjectArchiveWorkItemRevisionGuard[],
  ): Promise<ArchiveProjectResponse>
  /**
   * Reads every Team and Project, archived ones included, in display order.
   *
   * @param directoryId - Workspace directory identifier.
   * @returns Team and Project rows with both localized names.
   */
  getDirectoryAdministration(directoryId: string): Promise<DirectoryAdministrationResponse>
  /**
   * Renames an active Team without changing its ID.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team to rename.
   * @param input - Untrusted request body with the new names.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Team identifier and its stored names.
   */
  renameTeam(
    directoryId: string,
    teamId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<RenameDirectoryTeamResponse>
  /**
   * Replaces the description and leader of an active Team.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team to update.
   * @param input - Untrusted request body with the description and leader.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Team identifier and its stored profile.
   */
  updateTeamProfile(
    directoryId: string,
    teamId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<UpdateDirectoryTeamProfileResponse>
  /**
   * Renames an active Project or changes its color without changing its ID.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project to rename.
   * @param input - Untrusted request body with the new names and optional color.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Project identifiers, its stored names, and its color.
   */
  renameProject(
    directoryId: string,
    teamId: string,
    projectId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<RenameDirectoryProjectResponse>
  /**
   * Restores an archived Team.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Archived Team to restore.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Team identifier.
   */
  restoreTeam(
    directoryId: string,
    teamId: string,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<RestoreDirectoryTeamResponse>
  /**
   * Restores an archived Project of an active Team.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Active Team that owns the Project.
   * @param projectId - Archived Project to restore.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The restored Project identifiers.
   */
  restoreProject(
    directoryId: string,
    teamId: string,
    projectId: string,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<RestoreDirectoryProjectResponse>
  /**
   * Sets the display order of every active Team.
   *
   * @param directoryId - Workspace directory identifier.
   * @param input - Untrusted request body listing every active Team ID in the new order.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Team identifiers in their stored order.
   */
  reorderTeams(
    directoryId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<ReorderDirectoryTeamsInput>
  /**
   * Sets the display order of every active Project of one active Team.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Active Team whose Projects are reordered.
   * @param input - Untrusted request body listing every active Project ID in the new order.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Project identifiers in their stored order.
   */
  reorderProjects(
    directoryId: string,
    teamId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<ReorderDirectoryProjectsInput>
  /**
   * Reads, in one strongly consistent read, what the search document of a Project is built from.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @returns The source, or undefined when the Project or its Team is missing.
   */
  getProjectSearchSource(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<ProjectSearchSource | undefined>
  /**
   * Reads, in one strongly consistent read, what the search document of a Team is built from.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team identifier.
   * @returns The source, or undefined when the Team is missing.
   */
  getTeamSearchSource(directoryId: string, teamId: string): Promise<TeamSearchSource | undefined>
  /**
   * Reads the charter and lifecycle of one Team-owned Project, including an archived one.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @returns The current charter state.
   */
  getProjectCharter(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<ProjectCharterState>
  /**
   * Tells whether anyone saved the charter of one Team-owned Project. A lifecycle change shares
   * the charter revision, so only this tells an untouched charter from one saved with its fields
   * cleared.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @returns Whether a charter was ever saved.
   */
  isProjectCharterSaved?(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<boolean>
  /**
   * Reads the charters and lifecycles of several Projects of one Team with one directory read.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Projects.
   * @param projectIds - Project identifiers.
   * @returns Charter states by Project ID; a Project that is not in the Team is left out.
   */
  listProjectCharters(
    directoryId: string,
    teamId: string,
    projectIds: readonly string[],
  ): Promise<Map<string, ProjectCharterState>>
  /**
   * Replaces the charter of an unarchived Project and reserves its Workspace-unique code.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @param expectedRevision - Charter revision read by the caller.
   * @param charter - Validated next charter with resolved people.
   * @param auditContext - Audit context of the mutation.
   * @param personConditionChecks - Membership fences of the owner and sponsor, checked at commit.
   * @param authorizationConditionChecks - Fences of the caller's authorization, checked at commit.
   * @returns The committed charter state.
   */
  updateProjectCharter(
    directoryId: string,
    teamId: string,
    projectId: string,
    expectedRevision: number,
    charter: ProjectCharter,
    auditContext?: MutationAuditContext,
    personConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>,
    authorizationConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>,
  ): Promise<ProjectCharterState>
  /**
   * Stores a lifecycle state the application already decided is allowed.
   *
   * The write is guarded by the charter revision the decision was based on, so a concurrent
   * change fails as `ProjectCharterRevisionConflict` instead of being overwritten.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @param expectedRevision - Charter revision the decision was based on.
   * @param state - Lifecycle state to store.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Fences of the caller's authorization, checked at commit.
   * @returns The committed charter state.
   */
  transitionProjectLifecycle(
    directoryId: string,
    teamId: string,
    projectId: string,
    expectedRevision: number,
    state: StoredProjectLifecycleState,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: NonNullable<TransactWriteCommandInput['TransactItems']>,
  ): Promise<ProjectCharterState>
  /**
   * Reads the OrgUnit tree and Team memberships of a Workspace.
   *
   * @param directoryId - Workspace directory identifier.
   * @param consistentRead - Whether to read the row strongly consistently.
   * @returns The structure, empty with revision 0 before the first save.
   */
  getOrgStructure(directoryId: string, consistentRead?: boolean): Promise<OrgStructure>
  /**
   * Replaces the OrgUnit tree and Team memberships of a Workspace with compare-and-swap.
   *
   * @param directoryId - Workspace directory identifier.
   * @param input - Untrusted request body.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized at commit.
   * @returns The committed structure.
   */
  replaceOrgStructure(
    directoryId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks?: DirectoryAuthorizationConditionChecks,
  ): Promise<OrgStructure>
}

/**
 * チーム/プロジェクト階層の表示 locale です。
 */
export type Locale = 'ja' | 'en'

/** Numeric ordering used when comparing effective Project roles. */
export const projectRoleWeights = {
  viewer: 1,
  member: 2,
  manager: 3,
} as const satisfies Record<ProjectRole, number>

/** DynamoDB TransactWriteItems に含められる action 数の上限です。 */
const DYNAMODB_TRANSACTION_MAX_ACTIONS = 100

function createOptionalAuditTransactItems(
  tableName: string | undefined,
  context: MutationAuditContext | undefined,
  input: MutationAuditEventInput,
) {
  const item = createMutationAuditEventPut(tableName, context, input)

  return item ? [item] : []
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

/**
 * DynamoDB の team/project directory item を読み取る client です。
 */
export class DynamoDbProjectDirectoryClient {
  /**
   * team/project directory item を保存する DynamoDB table 名です。
   */
  private readonly tableName: string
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
  /**
   * project member mutation と競合させる Workspace access table 名です。
   */
  private readonly workspaceAccessTableName: string
  /**
   * Team / Project archive と直列化する Planning table 名です。
   */
  private readonly planningTableName: string
  /**
   * Canonical Work Item table used to fence dependency endpoint Project assignments.
   */
  private readonly workItemsTableName: string

  constructor(
    tableName =
      getEnv('PROJECT_DIRECTORY_TABLE_NAME') ??
      'mukuroji-project-directory-local',
    documentClient = createDynamoDbDocumentClient(),
    dynamoDbClient?: DynamoDBClient,
    bootstrapLocalTables = dynamoDbClient === undefined && shouldBootstrapLocalDynamoDb(),
    auditTableName = getConfiguredAuditTableName(),
    workspaceAccessTableName =
      getEnv('WORKSPACE_ACCESS_TABLE_NAME') ??
      'mukuroji-workspace-access-local',
    planningTableName = getEnv('PLANNING_TABLE_NAME') ?? 'mukuroji-planning-local',
    workItemsTableName =
      getEnv('WORK_ITEMS_TABLE_NAME') ??
      'mukuroji-team-issues-local',
  ) {
    this.tableName = tableName
    this.documentClient = documentClient
    this.dynamoDbClient = dynamoDbClient ?? createDynamoDbClient()
    this.bootstrapLocalTables = bootstrapLocalTables
    this.auditTableName = auditTableName
    this.workspaceAccessTableName = workspaceAccessTableName
    this.planningTableName = planningTableName
    this.workItemsTableName = workItemsTableName
  }

  /**
   * DynamoDB から sidebar 用の team/project 階層を取得します。
   */
  async getProjectDirectory(
    directoryId: string,
    locale: Locale,
    consistentRead = false,
  ) {
    try {
      const items = await this.queryDirectoryItems(directoryId, true, consistentRead)

      return {
        teams: toProjectDirectoryResponse(items, locale, directoryId),
      } satisfies ProjectDirectoryResponse
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /** Builds commit-time guards for active Team and optional Project references.
   *
   * The rows are strongly read before their exact primary keys are bound to active-state
   * conditions, so an archive transaction cannot commit between validation and the caller's
   * dependent write.
   *
   * @param directoryId Owning Workspace directory identifier.
   * @param teamId Team that must remain active through commit.
   * @param projectId Optional Project that must remain active in the Team through commit.
   * @returns DynamoDB condition checks composable with a dependent transaction.
   */
  async createActiveReferenceConditionChecks(
    directoryId: string,
    teamId: string,
    projectId?: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = items.find((item): item is ProjectDirectoryTeamItem =>
      item.entryType === 'team' && item.teamId === teamId && isActiveDirectoryItem(item)
    )
    if (!team) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }
    const checks: NonNullable<TransactWriteCommandInput['TransactItems']> = [{
      ConditionCheck: this.createActiveTeamConditionCheck(directoryId, team.entryKey, teamId),
    }]
    if (projectId === undefined) return checks
    const project = items.find((item): item is ProjectDirectoryProjectItem =>
      item.entryType === 'project' &&
      item.teamId === teamId &&
      item.projectId === projectId &&
      isActiveDirectoryItem(item)
    )
    if (!project) {
      throw new ProjectDataError(
        404,
        'ProjectNotFound',
        `Project "${projectId}" was not found in team "${teamId}".`,
      )
    }
    checks.push({
      ConditionCheck: {
        TableName: this.tableName,
        Key: { directoryId, entryKey: project.entryKey },
        ConditionExpression:
          '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND attribute_not_exists(#archivedAt)',
        ExpressionAttributeNames: {
          '#archivedAt': 'archivedAt',
          '#entryType': 'entryType',
          '#projectId': 'projectId',
          '#teamId': 'teamId',
        },
        ExpressionAttributeValues: {
          ':entryType': 'project',
          ':projectId': projectId,
          ':teamId': teamId,
        },
      },
    })
    return checks
  }

  /** Builds a commit-time condition proving a Project still accepts new Work Items.
   *
   * The Project row is strongly read for its exact key. The condition fails when the Project is
   * archived or its stored lifecycle state rejects new Work Items, so a closure that commits
   * after the caller's directory read cannot be bypassed.
   *
   * @param directoryId Owning Workspace directory identifier.
   * @param teamId Team that owns the Project.
   * @param projectId Project the new Work Item is assigned to.
   * @returns A DynamoDB condition check composable with the creating transaction.
   */
  async createNewWorkItemProjectConditionCheck(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const project = items.find((item): item is ProjectDirectoryProjectItem =>
      item.entryType === 'project' &&
      item.teamId === teamId &&
      item.projectId === projectId
    )
    if (!project) {
      throw new ProjectDataError(
        404,
        'ProjectNotFound',
        `Project "${projectId}" was not found in team "${teamId}".`,
      )
    }
    const rejectingStates = PROJECT_LIFECYCLE_STATES_REJECTING_NEW_WORK_ITEMS
      .filter((state): state is StoredProjectLifecycleState => state !== 'archived')
    const rejectingValues = Object.fromEntries(
      rejectingStates.map((state, index) => [`:rejectingState${index}`, state]),
    )
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { directoryId, entryKey: project.entryKey },
        ConditionExpression:
          '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND ' +
          'attribute_not_exists(#archivedAt) AND ' +
          `(attribute_not_exists(#lifecycleState) OR NOT (#lifecycleState IN (${Object.keys(rejectingValues).join(', ')})))`,
        ExpressionAttributeNames: {
          '#archivedAt': 'archivedAt',
          '#entryType': 'entryType',
          '#lifecycleState': 'lifecycleState',
          '#projectId': 'projectId',
          '#teamId': 'teamId',
        },
        ExpressionAttributeValues: {
          ':entryType': 'project',
          ':projectId': projectId,
          ':teamId': teamId,
          ...rejectingValues,
        },
      },
    }
  }

  /** Builds a commit-time condition for one active direct Project membership. */
  /** Builds a commit-time condition proving a Project charter still names the given owner.
   *
   * A later charter save that moved the owner again fails the dependent transaction, so a
   * superseded save cannot apply its owner elsewhere.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project whose charter is checked.
   * @param ownerUserId - Member key the charter owner must still be.
   * @returns A DynamoDB condition check on the Project row.
   */
  async createProjectCharterOwnerConditionCheck(
    directoryId: string,
    teamId: string,
    projectId: string,
    ownerUserId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]> {
    const { project } = await this.readTeamProjectItem(directoryId, teamId, projectId)
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { directoryId, entryKey: project.entryKey },
        ConditionExpression:
          '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND ' +
          'attribute_not_exists(#archivedAt) AND #charter.#owner.#userId = :ownerUserId',
        ExpressionAttributeNames: {
          '#archivedAt': 'archivedAt',
          '#charter': 'charter',
          '#entryType': 'entryType',
          '#owner': 'owner',
          '#projectId': 'projectId',
          '#teamId': 'teamId',
          '#userId': 'userId',
        },
        ExpressionAttributeValues: {
          ':entryType': 'project',
          ':ownerUserId': ownerUserId,
          ':projectId': projectId,
          ':teamId': teamId,
        },
      },
    }
  }

  /**
   * Builds a commit-time condition proving a Project charter does not name a precedent yet.
   *
   * A copy from a precedent writes the charter that names it last, so a write fenced by this
   * check fails once any attempt of the copy has finished.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project whose charter is checked.
   * @returns A DynamoDB condition check on the Project row.
   */
  async createProjectCharterWithoutPrecedentConditionCheck(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]> {
    const { project } = await this.readTeamProjectItem(directoryId, teamId, projectId)
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { directoryId, entryKey: project.entryKey },
        ConditionExpression:
          '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND ' +
          'attribute_not_exists(#archivedAt) AND attribute_not_exists(#charter.#precedentProjectId)',
        ExpressionAttributeNames: {
          '#archivedAt': 'archivedAt',
          '#charter': 'charter',
          '#entryType': 'entryType',
          '#precedentProjectId': 'precedentProjectId',
          '#projectId': 'projectId',
          '#teamId': 'teamId',
        },
        ExpressionAttributeValues: {
          ':entryType': 'project',
          ':projectId': projectId,
          ':teamId': teamId,
        },
      },
    }
  }

  /**
   * Builds a commit-time condition proving a Project is closed and not archived.
   *
   * A copy from a precedent commits its new Project with this check, so a precedent reopened after
   * the copy read it as closed stops the copy before anything is written.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project checked.
   * @returns A DynamoDB condition check on the Project row.
   */
  async createClosedProjectConditionCheck(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number]> {
    const { project } = await this.readTeamProjectItem(directoryId, teamId, projectId)
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { directoryId, entryKey: project.entryKey },
        ConditionExpression:
          '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND ' +
          'attribute_not_exists(#archivedAt) AND #lifecycleState = :closed',
        ExpressionAttributeNames: {
          '#archivedAt': 'archivedAt',
          '#entryType': 'entryType',
          '#lifecycleState': 'lifecycleState',
          '#projectId': 'projectId',
          '#teamId': 'teamId',
        },
        ExpressionAttributeValues: {
          ':closed': 'closed',
          ':entryType': 'project',
          ':projectId': projectId,
          ':teamId': teamId,
        },
      },
    }
  }

  async createProjectAccessConditionCheck(
    directoryId: string,
    projectId: string,
    memberKey: string,
    minimumRole: ProjectRole,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>[number] | undefined> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const member = items.find((item): item is ProjectMemberItem =>
      item.entryType === 'project-member' &&
      item.projectId === projectId &&
      item.memberKey === normalizeProjectMemberKey(memberKey) &&
      item.archivedAt === undefined &&
      projectRoleWeights[item.role] >= projectRoleWeights[minimumRole]
    )
    if (!member) return undefined
    return {
      ConditionCheck: {
        TableName: this.tableName,
        Key: { directoryId, entryKey: member.entryKey },
        ConditionExpression:
          '#entryType = :entryType AND #projectId = :projectId AND #memberKey = :memberKey AND ' +
          '#role = :role AND attribute_not_exists(#archivedAt)',
        ExpressionAttributeNames: {
          '#archivedAt': 'archivedAt',
          '#entryType': 'entryType',
          '#memberKey': 'memberKey',
          '#projectId': 'projectId',
          '#role': 'role',
        },
        ExpressionAttributeValues: {
          ':entryType': 'project-member',
          ':memberKey': member.memberKey,
          ':projectId': projectId,
          ':role': member.role,
        },
      },
    }
  }

  /**
   * Reads the OrgUnit tree and Team memberships of a Workspace from its sidecar row.
   *
   * @param directoryId - Workspace directory identifier.
   * @param consistentRead - Whether to read the row strongly consistently.
   * @returns The structure, empty with revision 0 before the first save.
   */
  async getOrgStructure(directoryId: string, consistentRead = false): Promise<OrgStructure> {
    try {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        ConsistentRead: consistentRead,
        Key: createOrgStructureKey(directoryId),
      }))
      if (response.Item === undefined) return EMPTY_ORG_STRUCTURE
      if (!isOrgStructureItem(response.Item, directoryId)) {
        throw new ProjectDataError(503, 'OrgStructureUnavailable', 'The stored OrgUnit structure is invalid.')
      }
      return readStoredOrgStructure(response.Item)
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Replaces the OrgUnit tree and Team memberships of a Workspace.
   *
   * Every Team named must exist in the Workspace, archived Teams included. The row is written
   * only when its stored revision still equals the expected one, together with the audit event,
   * the caller's authorization guards, and a receipt that binds the request's idempotency key to
   * its input. A retry of a committed save under the same key and input, whose response was lost,
   * is answered with the structure it saved instead of a conflict with itself; the same key with
   * another input is refused.
   *
   * @param directoryId - Workspace directory identifier.
   * @param input - Untrusted request body.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized at commit.
   * @returns The committed structure.
   */
  async replaceOrgStructure(
    directoryId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<OrgStructure> {
    const command = readReplaceOrgStructureCommand(input)
    await this.ensureLocalAuditTable()
    const requestKey: TeamGrantRequest | undefined = auditContext
      ? { idempotencyKeyHash: auditContext.idempotencyKeyHash, requestFingerprint: auditContext.requestFingerprint }
      : undefined
    if (requestKey) {
      const replayed = await this.readOrgStructureReplay(directoryId, command, requestKey)
      if (replayed) return replayed
    }
    const items = await this.readValidDirectoryItems(directoryId, true)
    const teamIds = new Set(items.flatMap((item) => item.entryType === 'team' ? [item.teamId] : []))
    if (listUnknownOrgStructureTeamIds(command.teamAssignments, teamIds).length > 0) {
      throw new ProjectDataError(409, 'OrgStructureTeamNotFound', 'A Team in the OrgUnit structure does not exist.')
    }
    const current = await this.getOrgStructure(directoryId, true)
    if (current.revision !== command.expectedRevision) {
      // The same request may have committed after the receipt check above: only its receipt
      // tells that success apart from a save by someone else.
      if (requestKey) {
        const replayed = await this.readOrgStructureReplay(directoryId, command, requestKey)
        if (replayed) return replayed
      }
      throw createOrgStructureConflictError()
    }
    const updatedAt = new Date().toISOString()
    const next: OrgStructure = {
      orgUnits: command.orgUnits,
      teamAssignments: command.teamAssignments,
      revision: command.expectedRevision + 1,
      updatedAt,
    }
    const isFirstSave = command.expectedRevision === 0
    // The Put below already conditions the structure row, and a transaction may name a row once,
    // so a caller fence on the same row is dropped. Replacing it needs Workspace administration,
    // which no OrgUnit-derived permission grants.
    const structureKey = createOrgStructureKey(directoryId)
    const callerChecks = authorizationConditionChecks.filter((item) =>
      item.ConditionCheck?.TableName !== this.tableName ||
      item.ConditionCheck.Key?.directoryId !== structureKey.directoryId ||
      item.ConditionCheck.Key?.entryKey !== structureKey.entryKey
    )
    try {
      await this.sendDirectoryAdministrationTransaction(callerChecks, [
        {
          Put: {
            TableName: this.tableName,
            Item: createOrgStructureItem(directoryId, next),
            ConditionExpression: isFirstSave
              ? 'attribute_not_exists(entryKey)'
              : '#revision = :expectedRevision AND #entryType = :entryType',
            ...(isFirstSave
              ? {}
              : {
                  ExpressionAttributeNames: { '#revision': 'revision', '#entryType': 'entryType' },
                  ExpressionAttributeValues: {
                    ':expectedRevision': command.expectedRevision,
                    ':entryType': ORG_STRUCTURE_ENTRY_TYPE,
                  },
                }),
          },
        },
        // The receipt commits with the structure, so a retry finds it only after the save did.
        ...(requestKey
          ? [{
              Put: {
                TableName: this.tableName,
                Item: createTeamGrantRequestItem(directoryId, requestKey, updatedAt),
                ConditionExpression: 'attribute_not_exists(#entryKey)',
                ExpressionAttributeNames: { '#entryKey': 'entryKey' },
              },
            }]
          : []),
        ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
          directoryId,
          eventType: 'org-structure.updated',
          entityType: 'org-structure',
          entityId: 'org-structure',
          action: 'updated',
          // Counts keep the event small; a full structure can exceed the audit row size.
          changes: createAuditFieldChanges(
            {
              orgUnitCount: current.orgUnits.length,
              teamAssignmentCount: current.teamAssignments.length,
            },
            {
              orgUnitCount: next.orgUnits.length,
              teamAssignmentCount: next.teamAssignments.length,
            },
            ['orgUnitCount', 'teamAssignmentCount'],
          ),
          metadata: { revision: next.revision },
        }),
      ])
    } catch (error) {
      if (error instanceof ProjectDataError && error.code === 'ConditionalCheckFailedException') {
        // The same request sent twice at once: one commits, the other loses its conditions. Only a
        // receipt of this key and input proves the save committed; anything else stays a conflict.
        if (requestKey) {
          const replayed = await this.readOrgStructureReplay(directoryId, command, requestKey)
          if (replayed) return replayed
        }
        throw createOrgStructureConflictError()
      }
      throw error
    }
    return next
  }

  /**
   * Reads the receipt of an OrgUnit structure save under the request's idempotency key.
   *
   * The receipt is written in the transaction that saves the structure, so finding it with the
   * same request fingerprint proves that this request already committed. The fingerprint covers
   * the expected revision and the whole structure, so the saved structure is rebuilt from the
   * command and the receipt time.
   *
   * @param directoryId - Workspace directory identifier.
   * @param command - Validated request.
   * @param requestKey - Idempotency key hash and request fingerprint of the request.
   * @returns The structure the earlier request saved, or undefined when the key was never used.
   * @throws ProjectDataError 409 `IdempotencyKeyConflict` when the key was used with another request.
   * @throws ProjectDataError 503 `OrgStructureUnavailable` when the stored receipt is malformed.
   */
  private async readOrgStructureReplay(
    directoryId: string,
    command: ReplaceOrgStructureCommand,
    requestKey: TeamGrantRequest,
  ): Promise<OrgStructure | undefined> {
    let receipt: unknown
    try {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        ConsistentRead: true,
        Key: createTeamGrantRequestKey(directoryId, requestKey.idempotencyKeyHash),
      }))
      receipt = response.Item
    } catch (error) {
      throw toProjectDataError(error)
    }
    if (receipt === undefined) return undefined
    if (
      !isRecord(receipt) ||
      receipt.entryType !== 'team-grant-request' ||
      receipt.workspaceId !== directoryId ||
      typeof receipt.requestFingerprint !== 'string' ||
      typeof receipt.createdAt !== 'string'
    ) {
      throw new ProjectDataError(503, 'OrgStructureUnavailable', 'The stored OrgUnit structure receipt is invalid.')
    }
    if (receipt.requestFingerprint !== requestKey.requestFingerprint) {
      throw new ProjectDataError(409, 'IdempotencyKeyConflict', 'The key was used with another request.')
    }
    return {
      orgUnits: command.orgUnits,
      teamAssignments: command.teamAssignments,
      revision: command.expectedRevision + 1,
      updatedAt: receipt.createdAt,
    }
  }

  /**
   * Reads one viewer's ordered quick-access preference.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key.
   * @param consistentRead - Whether DynamoDB must return the latest committed value.
   * @returns The stored preference or the revision-zero default.
   */
  async getProjectQuickAccess(
    directoryId: string,
    memberKey: string,
    consistentRead = false,
  ): Promise<ProjectQuickAccessPreferences> {
    try {
      const preferenceDirectoryId = createProjectQuickAccessDirectoryId(directoryId, memberKey)
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        ConsistentRead: consistentRead,
        Key: {
          directoryId: preferenceDirectoryId,
          entryKey: projectQuickAccessEntryKey,
        },
      }))

      if (response.Item === undefined) {
        return { items: [], revision: 0 }
      }

      if (!isProjectQuickAccessPreferencesItem(response.Item, directoryId, memberKey)) {
        throw new ProjectDataError(
          503,
          'InvalidProjectQuickAccess',
          'Project quick-access preference is missing or invalid.',
        )
      }

      return toProjectQuickAccessPreferences(response.Item)
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Replaces one viewer's complete quick-access order with compare-and-swap protection.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key.
   * @param input - Complete next order and its expected revision.
   * @returns The committed preference with its incremented revision.
   */
  async replaceProjectQuickAccess(
    directoryId: string,
    memberKey: string,
    input: UpdateProjectQuickAccessPreferencesInput,
  ): Promise<ProjectQuickAccessPreferences> {
    if (
      !Number.isSafeInteger(input.revision) ||
      input.revision < 0 ||
      input.revision >= PROJECT_QUICK_ACCESS_MAX_REVISION ||
      !isProjectQuickAccessItems(input.items)
    ) {
      throw new ProjectDataError(
        400,
        'InvalidProjectQuickAccessInput',
        'Project quick-access input is invalid.',
      )
    }
    const preferenceDirectoryId = createProjectQuickAccessDirectoryId(directoryId, memberKey)
    const nextItem: ProjectQuickAccessPreferencesItem = {
      directoryId: preferenceDirectoryId,
      entryKey: projectQuickAccessEntryKey,
      entryType: 'project-quick-access',
      items: input.items.map((item) => ({ ...item })),
      memberKey,
      revision: input.revision + 1,
      updatedAt: new Date().toISOString(),
      workspaceId: directoryId,
    }
    const conditionExpression = input.revision === 0
      ? 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)'
      : '#revision = :expectedRevision AND #entryType = :entryType AND #workspaceId = :workspaceId AND #memberKey = :memberKey'

    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: nextItem,
              ConditionExpression: conditionExpression,
              ExpressionAttributeNames: input.revision === 0
                ? undefined
                : {
                    '#entryType': 'entryType',
                    '#memberKey': 'memberKey',
                    '#revision': 'revision',
                    '#workspaceId': 'workspaceId',
                  },
              ExpressionAttributeValues: input.revision === 0
                ? undefined
                : {
                    ':entryType': 'project-quick-access',
                    ':expectedRevision': input.revision,
                    ':memberKey': memberKey,
                    ':workspaceId': directoryId,
                  },
            },
          },
        ],
      }))
      return toProjectQuickAccessPreferences(nextItem)
    } catch (error) {
      if (hasTransactionConditionalFailure(error)) {
        const current = await this.getProjectQuickAccess(directoryId, memberKey, true)

        if (
          current.revision === nextItem.revision &&
          projectQuickAccessItemsEqual(current.items, nextItem.items)
        ) {
          return current
        }

        throw new ProjectDataError(
          409,
          'ProjectQuickAccessConflict',
          'Project quick access changed before this update was saved.',
        )
      }

      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Reads one member's display preferences.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key.
   * @param consistentRead - Whether DynamoDB must return the latest committed value.
   * @returns The stored preferences or the revision-zero default.
   */
  async getMemberPreferences(
    directoryId: string,
    memberKey: string,
    consistentRead = false,
  ): Promise<MemberPreferences> {
    try {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        ConsistentRead: consistentRead,
        Key: {
          directoryId: createMemberPreferencesDirectoryId(directoryId, memberKey),
          entryKey: memberPreferencesEntryKey,
        },
      }))

      if (response.Item === undefined) {
        return { revision: 0 }
      }

      const preferences = readMemberPreferencesItem(response.Item, directoryId, memberKey)
      if (!preferences) {
        throw new ProjectDataError(
          503,
          'InvalidMemberPreferences',
          'Member preferences are missing or invalid.',
        )
      }

      return preferences
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Replaces one member's complete display preferences with compare-and-swap protection.
   *
   * @param directoryId - Authenticated Workspace directory ID.
   * @param memberKey - Authenticated member key.
   * @param input - Complete next preferences and their expected revision.
   * @returns The committed preferences with their incremented revision.
   */
  async replaceMemberPreferences(
    directoryId: string,
    memberKey: string,
    input: UpdateMemberPreferencesInput,
  ): Promise<MemberPreferences> {
    const validated = readUpdateMemberPreferencesInput(input)
    if (!validated) {
      throw new ProjectDataError(
        400,
        'InvalidMemberPreferencesInput',
        'Member preferences input is invalid.',
      )
    }
    const nextItem: MemberPreferencesItem = {
      ...toMemberPreferenceValues(validated),
      directoryId: createMemberPreferencesDirectoryId(directoryId, memberKey),
      entryKey: memberPreferencesEntryKey,
      entryType: 'member-preferences',
      memberKey,
      revision: validated.revision + 1,
      updatedAt: new Date().toISOString(),
      workspaceId: directoryId,
    }
    const isFirstSave = validated.revision === 0

    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: nextItem,
              ConditionExpression: isFirstSave
                ? 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)'
                : '#revision = :expectedRevision AND #entryType = :entryType AND #workspaceId = :workspaceId AND #memberKey = :memberKey',
              ExpressionAttributeNames: isFirstSave
                ? undefined
                : {
                    '#entryType': 'entryType',
                    '#memberKey': 'memberKey',
                    '#revision': 'revision',
                    '#workspaceId': 'workspaceId',
                  },
              ExpressionAttributeValues: isFirstSave
                ? undefined
                : {
                    ':entryType': 'member-preferences',
                    ':expectedRevision': validated.revision,
                    ':memberKey': memberKey,
                    ':workspaceId': directoryId,
                  },
            },
          },
        ],
      }))
      return { ...toMemberPreferenceValues(nextItem), revision: nextItem.revision }
    } catch (error) {
      if (hasTransactionConditionalFailure(error)) {
        const current = await this.getMemberPreferences(directoryId, memberKey, true)

        if (
          current.revision === nextItem.revision &&
          memberPreferenceValuesEqual(current, nextItem)
        ) {
          return current
        }

        throw new ProjectDataError(
          409,
          'MemberPreferencesConflict',
          'Member preferences changed before this update was saved.',
        )
      }
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * active project と指定 member の role を 1 directory read で取得します。
   */
  async getProjectAccess(directoryId: string, projectId: string, memberKey: string) {
    try {
      const normalizedMemberKey = normalizeProjectMemberKey(memberKey)
      const items = await this.readValidDirectoryItems(directoryId, true)

      return toProjectAccessEntries(items, normalizedMemberKey).find((access) => {
        return access.projectId === projectId
      })
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * active project と指定 member の role を 1 directory read で取得します。
   */
  async getProjectAccessList(directoryId: string, memberKey: string) {
    try {
      const normalizedMemberKey = normalizeProjectMemberKey(memberKey)
      const items = await this.readValidDirectoryItems(directoryId, true)

      return toProjectAccessEntries(items, normalizedMemberKey)
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * ユーザーの directory に指定 project ID が含まれるかどうかを判定します。
   */
  async hasProjectAccess(directoryId: string, projectId: string) {
    try {
      return await this.getProjectAccess(
        directoryId,
        projectId,
        'project-access-check@example.invalid',
      ) !== undefined
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * ユーザーの project role を取得します。
   */
  async getProjectRole(directoryId: string, projectId: string, memberKey: string) {
    try {
      return (await this.getProjectAccess(directoryId, projectId, memberKey))?.role
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Lists every Team that has a directory row for a Project ID, archived rows included.
   *
   * @param directoryId - Workspace directory ID.
   * @param projectId - Project ID.
   * @returns Owner Team IDs, sorted and without duplicates.
   */
  async listProjectOwnerTeamIds(directoryId: string, projectId: string) {
    const items = await this.readValidDirectoryItems(directoryId, true)
    return [...new Set(items.flatMap((item) =>
      item.entryType === 'project' && item.projectId === projectId ? [item.teamId] : []))].sort()
  }

  /**
   * DynamoDB から project member 一覧を取得します。
   */
  async getProjectMembers(directoryId: string, projectId: string, teamId?: string) {
    try {
      const items = await this.readValidDirectoryItems(directoryId, true)
      this.requireActiveProject(items, projectId, teamId)
      const members = items
        .filter((item): item is ProjectMemberItem =>
          item.entryType === 'project-member' &&
          item.projectId === projectId &&
          isActiveDirectoryItem(item)
        )
        .sort(compareProjectMemberItems)
        .map(toProjectMemberResponseItem)

      return {
        projectId,
        members,
      } satisfies ProjectMembersResponse
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * DynamoDB の project member role を作成または更新します。
   */
  async updateProjectMember(
    directoryId: string,
    projectId: string,
    memberKey: string,
    input: UpdateProjectMemberRequestBody,
    expectedWorkspaceMemberVersion: number,
    auditContext?: MutationAuditContext,
    options: UpdateProjectMemberOptions = {},
  ) {
    await this.ensureLocalAuditTable()
    const normalizedMemberKey = normalizeProjectMemberKey(memberKey)
    const email = readProjectMemberEmail(input.email, normalizedMemberKey)
    const name = readOptionalProjectMemberName(input.name)
    const role = readProjectRole(input.role)
    let existingMemberExpected = false
    let managerGuarded = false

    try {
      const items = await this.readValidDirectoryItems(directoryId, true)
      this.requireActiveProject(items, projectId)
      const projectGrantSources = getActiveProjectGrantSources(items, projectId)
      const existingMember = items.find((item): item is ProjectMemberItem =>
        item.entryType === 'project-member' &&
        item.projectId === projectId &&
        item.memberKey === normalizedMemberKey &&
        isActiveDirectoryItem(item),
      )
      existingMemberExpected = existingMember !== undefined
      // The member Put is conditioned on the row this read returned, so the check holds at write.
      if (
        options.demotionOnly &&
        (!existingMember || projectRoleRank[role] >= projectRoleRank[existingMember.role])
      ) {
        throw new ProjectDataError(
          409,
          'ProjectMemberDemotionOnly',
          'Only a lower Project role can be given to a member who is not an active Workspace member.',
        )
      }

      const guardManager = (
        existingMember?.role === 'manager' &&
        role !== 'manager'
      )
        ? await this.requireAnotherProjectManager(directoryId, items, projectId, normalizedMemberKey)
        : undefined
      managerGuarded = guardManager !== undefined

      const updatedAt = new Date().toISOString()
      const item: ProjectMemberItem = {
        directoryId,
        entryKey: createProjectMemberEntryKey(projectId, normalizedMemberKey),
        entryType: 'project-member',
        webhookAuthorizationKey: createWebhookMemberAuthorizationKey(
          directoryId,
          normalizedMemberKey,
        ),
        webhookAuthorizationSortKey: createWebhookProjectAuthorizationSortKey(projectId),
        projectId,
        memberKey: normalizedMemberKey,
        email,
        name,
        role,
        createdAt: existingMember?.createdAt ?? updatedAt,
        updatedAt,
      }
      const auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
        directoryId,
        eventType: existingMember ? 'member.updated' : 'member.added',
        entityType: 'member',
        entityId: `${projectId}/${normalizedMemberKey}`,
        action: existingMember ? 'updated' : 'created',
        occurredAt: updatedAt,
        changes: createAuditFieldChanges(existingMember, item, ['email', 'name', 'role']),
        metadata: { projectId, memberKey: normalizedMemberKey },
      })
      const memberPut = {
        TableName: this.tableName,
        Item: item,
        ConditionExpression: existingMember
          ? '#updatedAt = :expectedUpdatedAt'
          : 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)',
        ...(existingMember
          ? {
              ExpressionAttributeNames: { '#updatedAt': 'updatedAt' },
              ExpressionAttributeValues: { ':expectedUpdatedAt': existingMember.updatedAt },
            }
          : {}),
      }

      const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = []

      if (guardManager) {
        transactItems.push(...this.createRemainingProjectManagerConditionChecks(directoryId, guardManager))
      }

      transactItems.push(
        {
          Put: memberPut,
        },
        {
          Update: this.createActiveWorkspaceMemberVersionUpdate(
            directoryId,
            normalizedMemberKey,
            expectedWorkspaceMemberVersion,
            updatedAt,
          ),
        },
        ...projectGrantSources.flatMap((source) =>
          createWebhookTeamGrantTransactItems(
            this.tableName,
            directoryId,
            projectId,
            normalizedMemberKey,
            source,
          )
        ),
        ...(auditPut ? [auditPut] : []),
      )
      requireDynamoDbTransactionCapacity(transactItems)
      if (guardManager) requireRemainingProjectManagerSendBudget(guardManager)
      const guardItemCount = guardManager ? remainingProjectManagerGuardItemCount : 0
      const workspaceUpdateIndex = guardItemCount + 1

      try {
        await this.documentClient.send(
          new TransactWriteCommand({ TransactItems: transactItems }),
        )
      } catch (error) {
        if (isTransactionConditionalFailureAt(error, workspaceUpdateIndex)) {
          await this.requireUnchangedActiveWorkspaceMember(
            directoryId,
            normalizedMemberKey,
            expectedWorkspaceMemberVersion,
          )
        }

        if (
          guardManager &&
          isTransactionConditionalFailureBefore(error, guardItemCount + 1)
        ) {
          await this.throwProjectManagerTransactionCancellationResult(
            directoryId,
            projectId,
            normalizedMemberKey,
            error,
          )
        }

        throw error
      }

      return {
        member: toProjectMemberResponseItem(item),
      } satisfies UpdateProjectMemberResponse
    } catch (error) {
      if (!managerGuarded && isTransactionConditionalFailureAt(error, 0)) {
        await this.throwUpdateProjectMemberTransactionCancellationResult(
          directoryId,
          projectId,
          normalizedMemberKey,
          existingMemberExpected,
          error,
        )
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
   * Grants a Project role only when the member has none. The member row is written with an
   * insert-only condition, so a role granted concurrently is kept and reported as existing.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team that must own the Project.
   * @param projectId - Project to grant.
   * @param memberKey - Member to add.
   * @param input - Role and display details of the member.
   * @param expectedWorkspaceMemberVersion - Workspace member version read before the grant.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns Whether the role was added; false when the member already belonged to the Project.
   */
  async addProjectMemberIfAbsent(
    directoryId: string,
    teamId: string,
    projectId: string,
    memberKey: string,
    input: UpdateProjectMemberRequestBody,
    expectedWorkspaceMemberVersion: number,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<{ added: boolean }> {
    await this.ensureLocalAuditTable()
    const normalizedMemberKey = normalizeProjectMemberKey(memberKey)
    const email = readProjectMemberEmail(input.email, normalizedMemberKey)
    const name = readOptionalProjectMemberName(input.name)
    const role = readProjectRole(input.role)
    const items = await this.readValidDirectoryItems(directoryId, true)
    this.requireActiveProject(items, projectId, teamId)
    if (hasActiveProjectMember(items, projectId, normalizedMemberKey)) {
      return { added: false }
    }

    const updatedAt = new Date().toISOString()
    const item: ProjectMemberItem = {
      directoryId,
      entryKey: createProjectMemberEntryKey(projectId, normalizedMemberKey),
      entryType: 'project-member',
      webhookAuthorizationKey: createWebhookMemberAuthorizationKey(directoryId, normalizedMemberKey),
      webhookAuthorizationSortKey: createWebhookProjectAuthorizationSortKey(projectId),
      projectId,
      memberKey: normalizedMemberKey,
      email,
      name,
      role,
      createdAt: updatedAt,
      updatedAt,
    }
    const auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
      directoryId,
      eventType: 'member.added',
      entityType: 'member',
      entityId: `${projectId}/${normalizedMemberKey}`,
      action: 'created',
      occurredAt: updatedAt,
      changes: createAuditFieldChanges(undefined, item, ['email', 'name', 'role']),
      metadata: { projectId, memberKey: normalizedMemberKey },
    })
    // The target's own row is already guarded active by the version update below, and one
    // transaction cannot touch a row twice, so a caller adding themselves drops that check.
    const callerChecks = authorizationConditionChecks.filter((check) =>
      !isWorkspaceMemberRowCheck(check, this.workspaceAccessTableName, directoryId, normalizedMemberKey)
    )
    const stateItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      {
        Put: {
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)',
        },
      },
      {
        Update: this.createActiveWorkspaceMemberVersionUpdate(
          directoryId,
          normalizedMemberKey,
          expectedWorkspaceMemberVersion,
          updatedAt,
        ),
      },
      ...getActiveProjectGrantSources(items, projectId).flatMap((source) =>
        createWebhookTeamGrantTransactItems(
          this.tableName,
          directoryId,
          projectId,
          normalizedMemberKey,
          source,
        )
      ),
      ...(auditPut ? [auditPut] : []),
    ]
    const transactItems = [...stateItems, ...callerChecks]
    requireDynamoDbTransactionCapacity(transactItems)

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactItems }))
      return { added: true }
    } catch (error) {
      if (isTransactionConditionalFailureAt(error, 0)) {
        const latest = await this.readValidDirectoryItems(directoryId, true)
        this.requireActiveProject(latest, projectId, teamId)
        if (hasActiveProjectMember(latest, projectId, normalizedMemberKey)) {
          return { added: false }
        }
      }
      if (callerChecks.some((_, index) =>
        isTransactionConditionalFailureAt(error, stateItems.length + index)
      )) {
        throw new ProjectDataError(
          403,
          'DirectoryAuthorizationChanged',
          'Your permission changed. Reload and try again.',
        )
      }
      if (isTransactionConditionalFailureAt(error, 1)) {
        await this.requireUnchangedActiveWorkspaceMember(
          directoryId,
          normalizedMemberKey,
          expectedWorkspaceMemberVersion,
        )
      }
      if (hasTransactionConditionalFailure(error)) {
        throw createProjectDataConflictError()
      }
      throw toProjectDataError(error)
    }
  }

  /**
   * Binds the idempotency key of a Team-wide grant to its input before any Project is written.
   *
   * The receipt is written with a condition that only the same input may meet, so of two requests
   * under one key with different inputs only the first proceeds, even when they run concurrently,
   * and a retry of the same input passes again.
   *
   * @param directoryId - Workspace directory identifier.
   * @param grantRequest - Idempotency key hash and request fingerprint of the grant.
   */
  async bindTeamGrantRequest(directoryId: string, grantRequest: TeamGrantRequest): Promise<void> {
    await this.bindTeamRequestKey(directoryId, grantRequest)
  }

  /**
   * Writes the receipt that binds a Team administration request's idempotency key to its input.
   * Team-wide grants and Team profile saves share the receipts, so one key names one request.
   *
   * @param directoryId - Workspace directory identifier.
   * @param grantRequest - Idempotency key hash and request fingerprint of the request.
   */
  private async bindTeamRequestKey(directoryId: string, grantRequest: TeamGrantRequest): Promise<void> {
    const item = createTeamGrantRequestItem(directoryId, grantRequest, new Date().toISOString())
    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [{
          Put: {
            TableName: this.tableName,
            Item: item,
            ConditionExpression: 'attribute_not_exists(#entryKey) OR #requestFingerprint = :requestFingerprint',
            ExpressionAttributeNames: {
              '#entryKey': 'entryKey',
              '#requestFingerprint': 'requestFingerprint',
            },
            ExpressionAttributeValues: { ':requestFingerprint': grantRequest.requestFingerprint },
          },
        }],
      }))
    } catch (error) {
      if (isTransactionConditionalFailureAt(error, 0)) {
        throw new ProjectDataError(409, 'IdempotencyKeyConflict', 'The key was used with another request.')
      }
      throw toProjectDataError(error)
    }
  }

  /**
   * DynamoDB から project member role を削除します。
   */
  async removeProjectMember(
    directoryId: string,
    projectId: string,
    memberKey: string,
    auditContext?: MutationAuditContext,
    expectedWorkspaceMemberGeneration?: WorkspaceMemberAuthorizationGeneration,
  ) {
    await this.ensureLocalAuditTable()
    const normalizedMemberKey = normalizeProjectMemberKey(memberKey)
    let managerGuarded = false
    let workspaceAuthorizationGuardIndex: number | undefined

    try {
      const items = await this.readValidDirectoryItems(directoryId, true)
      this.requireActiveProject(items, projectId)
      const projectTeamIds = getProjectTeamIds(items, projectId)
      const member = items.find((item): item is ProjectMemberItem =>
        item.entryType === 'project-member' &&
        item.projectId === projectId &&
        item.memberKey === normalizedMemberKey &&
        isActiveDirectoryItem(item),
      )

      if (!member) {
        throw new ProjectDataError(
          404,
          'ProjectMemberNotFound',
          `Project member "${normalizedMemberKey}" was not found in project "${projectId}".`,
        )
      }

      const guardManager = member.role === 'manager'
        ? await this.requireAnotherProjectManager(directoryId, items, projectId, normalizedMemberKey)
        : undefined
      managerGuarded = guardManager !== undefined
      const removedAt = new Date().toISOString()
      const auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'member.removed',
        entityType: 'member',
        entityId: `${projectId}/${normalizedMemberKey}`,
        action: 'deleted',
        occurredAt: removedAt,
        changes: createAuditFieldChanges(member, undefined, ['email', 'name', 'role']),
        metadata: { projectId, memberKey: normalizedMemberKey },
      })
      const memberDelete = {
        TableName: this.tableName,
        Key: {
          directoryId,
          entryKey: member.entryKey,
        },
        ConditionExpression:
          'attribute_exists(directoryId) AND attribute_exists(entryKey) AND #updatedAt = :expectedUpdatedAt AND #role = :expectedRole',
        ExpressionAttributeNames: {
          '#updatedAt': 'updatedAt',
          '#role': 'role',
        },
        ExpressionAttributeValues: {
          ':expectedUpdatedAt': member.updatedAt,
          ':expectedRole': member.role,
        },
      }
      const grantDeletes = projectTeamIds.map((teamId) => {
        return {
          Delete: {
            TableName: this.tableName,
            Key: {
              directoryId: createWebhookTeamGrantDirectoryId(
                directoryId,
                normalizedMemberKey,
              ),
              entryKey: createWebhookTeamGrantEntryKey(teamId, projectId),
            },
          },
        }
      })
      const workspaceAuthorizationItem = expectedWorkspaceMemberGeneration === undefined
        ? undefined
        : this.createWorkspaceMemberAuthorizationTransactionItem(
            directoryId,
            normalizedMemberKey,
            expectedWorkspaceMemberGeneration,
            removedAt,
          )
      const cleanupLocatorDeletes = projectTeamIds.map((teamId) => ({
        Delete: {
          TableName: this.tableName,
          Key: {
            directoryId: createWebhookGrantCleanupDirectoryId(
              directoryId,
              teamId,
            ),
            entryKey: createWebhookGrantCleanupEntryKey(
              projectId,
              normalizedMemberKey,
            ),
          },
        },
      }))

      const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
        ...(guardManager
          ? this.createRemainingProjectManagerConditionChecks(directoryId, guardManager)
          : []),
        {
          Delete: memberDelete,
        },
        ...(workspaceAuthorizationItem === undefined ? [] : [workspaceAuthorizationItem]),
        ...grantDeletes,
        ...cleanupLocatorDeletes,
        ...(auditPut ? [auditPut] : []),
      ]
      workspaceAuthorizationGuardIndex = workspaceAuthorizationItem === undefined
        ? undefined
        : (guardManager ? remainingProjectManagerGuardItemCount : 0) + 1
      requireDynamoDbTransactionCapacity(transactItems)
      if (guardManager) requireRemainingProjectManagerSendBudget(guardManager)
      await this.documentClient.send(
        new TransactWriteCommand({ TransactItems: transactItems }),
      )

      return {
        projectId,
        memberId: normalizedMemberKey,
      } satisfies RemoveProjectMemberResponse
    } catch (error) {
      if (
        workspaceAuthorizationGuardIndex !== undefined &&
        expectedWorkspaceMemberGeneration !== undefined &&
        isTransactionConditionalFailureAt(error, workspaceAuthorizationGuardIndex)
      ) {
        await this.requireUnchangedWorkspaceMemberGeneration(
          directoryId,
          normalizedMemberKey,
          expectedWorkspaceMemberGeneration,
        )
      }
      if (
        isTransactionConditionalFailureBefore(
          error,
          (managerGuarded ? remainingProjectManagerGuardItemCount : 0) + 1,
        )
      ) {
        await this.throwProjectManagerTransactionCancellationResult(
          directoryId,
          projectId,
          normalizedMemberKey,
          error,
        )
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
   * DynamoDB にチームを作成します。
   */
  async createTeam(
    directoryId: string,
    input: CreateTeamRequestBody,
    auditContext?: MutationAuditContext,
    creatorUserId?: string,
  ) {
    await this.ensureLocalAuditTable()
    const names = readLocalizedNames(input)

    try {
      const items = await this.readValidDirectoryItems(directoryId)
      const teamId = createDirectoryResourceId(
        'team',
        [names.nameJa, names.nameEn],
        items
          .filter((item) => item.entryType === 'team')
          .map((item) => item.teamId),
      )
      const teamSortOrder =
        Math.max(0, ...items.filter((item) => item.entryType === 'team').map((item) => item.teamSortOrder)) +
        10
      const item: ProjectDirectoryItem = {
        directoryId,
        entryKey: createTeamEntryKey(teamSortOrder, teamId),
        entryType: 'team',
        webhookAuthorizationKey: createWebhookResourceAuthorizationKey(directoryId),
        webhookAuthorizationSortKey: createWebhookTeamAuthorizationSortKey(teamId),
        teamId,
        teamSortOrder,
        nameJa: names.nameJa,
        nameEn: names.nameEn,
        expanded: typeof input.expanded === 'boolean' ? input.expanded : true,
        ...(creatorUserId ? { creatorUserId } : {}),
      }

      const statePut = {
        Put: {
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)',
        },
      }
      const auditPut = createMutationAuditEventPut(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.created',
        entityType: 'project',
        entityId: `team/${teamId}`,
        action: 'created',
        changes: createAuditFieldChanges(undefined, {
          kind: 'team',
          teamId,
          name: names.nameJa,
          expanded: item.expanded ?? false,
        }),
        metadata: { kind: 'team', teamId },
      })

      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: [statePut, ...(auditPut ? [auditPut] : [])],
        }),
      )

      return {
        team: {
          id: item.teamId,
          name: item.nameJa,
          expanded: item.expanded ?? false,
          projects: [],
        },
      } satisfies CreateTeamResponse
    } catch (error) {
      if (
        isAwsNamedError(error, 'TransactionCanceledException') &&
        hasTransactionConditionalFailure(error)
      ) {
        throw createProjectDataConflictError()
      }

      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Creates a Project under an active Team, with its creator as manager, in one transaction.
   *
   * The Project ID is reserved across every Team of the Workspace. A generated ID that another
   * Team reserved first is replaced with a fresh one, up to three attempts. A fixed
   * `idempotencyResourceId` is never replaced: when a Project with that ID and the same input
   * already exists it is returned (after committing `completionTransactItems` against it), and any
   * other reservation conflict fails with 409.
   *
   * @param directoryId - Workspace directory ID.
   * @param teamId - Team that owns the new Project.
   * @param input - Names, tone, lifecycle state, and optional fixed ID.
   * @param creator - Creator member key and the Workspace member version it was authorized with.
   * @param auditContext - Audit metadata written in the same transaction.
   * @param completionTransactItems - Caller writes committed atomically with the creation or replay.
   * @returns The created or replayed Project.
   */
  async createProject(
    directoryId: string,
    teamId: string,
    input: CreateProjectRequestBody,
    creator: ProjectCreatorContext,
    auditContext?: MutationAuditContext,
    completionTransactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [],
  ) {
    await this.ensureLocalAuditTable()
    const names = readLocalizedNames(input)
    const tone = readProjectTone(input.tone)
    const initialLifecycle = readInitialProjectLifecycleState(input.lifecycleState)
    if (!initialLifecycle.ok) {
      throw new ProjectDataError(400, initialLifecycle.code, initialLifecycle.message)
    }
    const lifecycleState = initialLifecycle.value
    const idempotencyResourceId = readIdempotencyResourceId(input.idempotencyResourceId)
    const creatorMemberKey = normalizeProjectMemberKey(creator.userKey)

    if (!creatorMemberKey) {
      throw new ProjectDataError(
        400,
        'ProjectCreatorInvalid',
        'Project creator member key is required.',
      )
    }

    try {
      const unavailableProjectIds = new Set<string>()
      for (let attempt = 1; ; attempt += 1) {
        // Strongly consistent so an ID committed before this read, which may predate reservation
        // rows, is never offered again.
        const items = await this.readValidDirectoryItems(directoryId, true)
        const team = items.find((item): item is ProjectDirectoryTeamItem =>
          item.entryType === 'team' && item.teamId === teamId && isActiveDirectoryItem(item),
        )

        if (!team) {
          throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
        }

        if (idempotencyResourceId) {
          const existingProject = items.find((item): item is ProjectDirectoryProjectItem =>
            item.entryType === 'project' && item.projectId === idempotencyResourceId,
          )
          if (existingProject) {
            if (
              existingProject.teamId !== teamId ||
              existingProject.nameJa !== names.nameJa ||
              existingProject.nameEn !== names.nameEn ||
              (existingProject.tone ?? 'blue') !== tone ||
              resolveProjectLifecycleState(existingProject) !== lifecycleState ||
              existingProject.archivedAt
            ) {
              throw createProjectDataConflictError()
            }
            if (completionTransactItems.length > 0) {
              try {
                await this.documentClient.send(new TransactWriteCommand({
                  TransactItems: [
                    {
                      ConditionCheck: {
                        TableName: this.tableName,
                        Key: { directoryId, entryKey: existingProject.entryKey },
                        ConditionExpression:
                          '#entryType = :entryType AND #projectId = :projectId AND #teamId = :teamId AND #nameJa = :nameJa AND #nameEn = :nameEn AND #tone = :tone AND attribute_not_exists(#archivedAt)',
                        ExpressionAttributeNames: {
                          '#archivedAt': 'archivedAt',
                          '#entryType': 'entryType',
                          '#nameEn': 'nameEn',
                          '#nameJa': 'nameJa',
                          '#projectId': 'projectId',
                          '#teamId': 'teamId',
                          '#tone': 'tone',
                        },
                        ExpressionAttributeValues: {
                          ':entryType': 'project',
                          ':nameEn': names.nameEn,
                          ':nameJa': names.nameJa,
                          ':projectId': idempotencyResourceId,
                          ':teamId': teamId,
                          ':tone': tone,
                        },
                      },
                    },
                    ...completionTransactItems,
                  ],
                }))
              } catch (error) {
                if (hasTransactionConditionalFailure(error)) {
                  throw createProjectDataConflictError()
                }
                throw error
              }
            }
            return {
              project: toProjectDirectoryProjectResponse(existingProject, 'ja'),
            } satisfies CreateProjectResponse
          }
        }

        const projectId = idempotencyResourceId ?? createDirectoryResourceId(
          'project',
          [names.nameJa, names.nameEn],
          items
            .filter((item): item is ProjectDirectoryProjectItem =>
              item.entryType === 'project'
            )
            .flatMap((item) => (item.projectId ? [item.projectId] : []))
            .concat([...unavailableProjectIds]),
        )
        const projectSortOrder =
          Math.max(
            0,
            ...items
              .filter((item): item is ProjectDirectoryProjectItem =>
                item.entryType === 'project' && item.teamId === teamId
              )
              .map((item) => item.projectSortOrder ?? 0),
          ) + 10
        const item: ProjectDirectoryProjectItem = {
          directoryId,
          entryKey: createProjectEntryKey(team.teamSortOrder, projectSortOrder, projectId),
          entryType: 'project',
          webhookAuthorizationKey: createWebhookResourceAuthorizationKey(directoryId),
          webhookAuthorizationSortKey: createWebhookProjectAuthorizationSortKey(projectId),
          teamId,
          teamSortOrder: team.teamSortOrder,
          nameJa: names.nameJa,
          nameEn: names.nameEn,
          projectId,
          projectSortOrder,
          tone,
          ...(lifecycleState === 'active' ? {} : { lifecycleState }),
          creatorUserId: creator.userKey,
        }
        const updatedAt = new Date().toISOString()
        const projectIdReservationItem = createProjectIdReservationItem(
          directoryId,
          projectId,
          updatedAt,
        )
        const creatorMemberItem: ProjectMemberItem = {
          directoryId,
          entryKey: createProjectMemberEntryKey(projectId, creatorMemberKey),
          entryType: 'project-member',
          webhookAuthorizationKey: createWebhookMemberAuthorizationKey(
            directoryId,
            creatorMemberKey,
          ),
          webhookAuthorizationSortKey: createWebhookProjectAuthorizationSortKey(projectId),
          projectId,
          memberKey: creatorMemberKey,
          email: creatorMemberKey,
          role: 'manager',
          createdAt: updatedAt,
          updatedAt,
        }

        let projectIdReservationIndex = -1
        try {
          const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
            {
              ConditionCheck: this.createActiveTeamConditionCheck(directoryId, team.entryKey),
            },
            {
              Put: {
                TableName: this.tableName,
                Item: item,
                ConditionExpression: 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)',
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: creatorMemberItem,
                ConditionExpression: 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)',
              },
            },
            {
              Update: this.createActiveWorkspaceMemberVersionUpdate(
                directoryId,
                creatorMemberKey,
                creator.workspaceMemberVersion,
                updatedAt,
              ),
            },
            {
              Put: {
                TableName: this.tableName,
                Item: createWebhookTeamGrantItem({
                  workspaceId: directoryId,
                  teamId,
                  projectId,
                  memberKey: creatorMemberKey,
                  teamSourceEntryKey: team.entryKey,
                  projectSourceEntryKey: item.entryKey,
                }),
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: createWebhookGrantCleanupItem({
                  workspaceId: directoryId,
                  teamId,
                  projectId,
                  memberKey: creatorMemberKey,
                }),
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: projectIdReservationItem,
                ConditionExpression: 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)',
              },
            },
            ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
              directoryId,
              eventType: 'project.created',
              entityType: 'project',
              entityId: projectId,
              action: 'created',
              occurredAt: updatedAt,
              changes: createAuditFieldChanges(undefined, {
                projectId,
                teamId,
                name: names.nameJa,
                tone,
                lifecycleState,
                creatorMemberKey,
                creatorRole: 'manager',
              }),
              metadata: { kind: 'project', projectId, teamId },
            }),
            ...completionTransactItems,
          ]
          projectIdReservationIndex = transactItems.findIndex((transactItem) =>
            transactItem.Put?.Item === projectIdReservationItem,
          )
          requireDynamoDbTransactionCapacity(transactItems)
          await this.documentClient.send(
            new TransactWriteCommand({ TransactItems: transactItems }),
          )
        } catch (error) {
          // Checked by reason code alone: a concurrent reservation's TransactionConflict must not
          // hide a changed creator or Team behind an ID retry.
          if (hasCancellationReasonAt(error, 3, 'ConditionalCheckFailed')) {
            await this.requireUnchangedActiveWorkspaceMember(
              directoryId,
              creatorMemberKey,
              creator.workspaceMemberVersion,
            )
          }

          if (hasCancellationReasonAt(error, 0, 'ConditionalCheckFailed')) {
            await this.throwCreateProjectTransactionCancellationResult(directoryId, teamId, error)
          }

          if (isProjectIdReservationTakenAt(error, projectIdReservationIndex)) {
            if (idempotencyResourceId === undefined && attempt < PROJECT_ID_RESERVATION_MAX_ATTEMPTS) {
              // Another Team's creation owns this ID, or is committing it right now; pick another.
              unavailableProjectIds.add(projectId)
              continue
            }

            throw createProjectDataConflictError()
          }

          if (hasTransactionConditionalFailure(error)) {
            throw createProjectDataConflictError()
          }

          throw error
        }

        return {
          project: toProjectDirectoryProjectResponse(item, 'ja'),
        } satisfies CreateProjectResponse
      }
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * DynamoDB 上のチームをアーカイブします。
   */
  async archiveTeam(
    directoryId: string,
    teamId: string,
    auditContext: MutationAuditContext | undefined,
    expectedPlanningRevision: number,
  ) {
    await this.ensureLocalAuditTable()
    let planningRevisionItemIndex: number | undefined
    try {
      const items = await this.readValidDirectoryItems(directoryId)
      const team = items.find((item) =>
        item.entryType === 'team' && item.teamId === teamId && isActiveDirectoryItem(item),
      )

      if (!team) {
        throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
      }

      const archivedAt = new Date().toISOString()

      const stateUpdate = {
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: team.entryKey },
          UpdateExpression: 'SET archivedAt = :archivedAt ADD lifecycleRevision :one',
          ConditionExpression:
            'attribute_exists(directoryId) AND attribute_exists(entryKey) AND attribute_not_exists(archivedAt)',
          ExpressionAttributeValues: { ':archivedAt': archivedAt, ':one': 1 },
        },
      }
      const auditItems = createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.archived',
        entityType: 'project',
        entityId: `team/${teamId}`,
        action: 'archived',
        occurredAt: archivedAt,
        changes: createAuditFieldChanges(team, { ...team, archivedAt }, ['archivedAt']),
        metadata: { kind: 'team', teamId },
      })
      const planningRevisionMutation = createPlanningRevisionBump(
        this.planningTableName,
        directoryId,
        expectedPlanningRevision,
        archivedAt,
      )
      const planningTargetUpdates = await Promise.all(
        items
          .filter((item): item is ProjectDirectoryProjectItem =>
            item.entryType === 'project' && item.teamId === teamId && isActiveDirectoryItem(item)
          )
          .map((project) => this.readPlanningProjectArchiveUpdate(
            directoryId,
            teamId,
            project.projectId,
            archivedAt,
          )),
      )
      const planningTargetMutations = planningTargetUpdates.flatMap((update) =>
        update === undefined ? [] : [update]
      )
      planningRevisionItemIndex = 1 + auditItems.length
      // The limit leaves room for a later restore, which writes the Team, its audit event, the
      // Planning revision, and the same targets, plus the caller's authorization checks.
      if (
        3 + planningTargetMutations.length + DIRECTORY_RESTORE_AUTHORIZATION_RESERVE >
        DYNAMODB_TRANSACTION_MAX_ACTIONS
      ) {
        throw new ProjectDataError(
          413,
          'PlanningProjectTargetArchiveLimitExceeded',
          'The Team has too many Project update targets to archive atomically.',
        )
      }

      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: [
            stateUpdate,
            ...auditItems,
            planningRevisionMutation,
            ...planningTargetMutations,
          ],
        }),
      )

      return {
        teamId,
        archivedAt,
      } satisfies ArchiveTeamResponse
    } catch (error) {
      if (isTransactionConditionalFailureAt(error, 0)) {
        await this.throwArchiveTeamTransactionCancellationResult(directoryId, teamId, error)
      }

      if (
        planningRevisionItemIndex !== undefined &&
        isTransactionConditionalFailureAt(error, planningRevisionItemIndex)
      ) {
        throw new ProjectDataError(
          409,
          'PlanningRevisionConflict',
          'Planning changed. Reload and try again.',
        )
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
   * DynamoDB 上のチーム配下プロジェクトをアーカイブします。
   */
  async archiveProject(
    directoryId: string,
    teamId: string,
    projectId: string,
    auditContext: MutationAuditContext | undefined,
    expectedPlanningRevision: number,
    workItemRevisionGuards: readonly ProjectArchiveWorkItemRevisionGuard[] = [],
  ) {
    await this.ensureLocalAuditTable()
    let planningRevisionItemIndex: number | undefined
    let workItemRevisionGuardStartIndex: number | undefined
    try {
      const items = await this.readValidDirectoryItems(directoryId)
      const team = items.find((item) =>
        item.entryType === 'team' && item.teamId === teamId && isActiveDirectoryItem(item),
      )

      if (!team) {
        throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
      }

      const project = items.find((item) =>
        item.entryType === 'project' &&
        item.teamId === teamId &&
        item.projectId === projectId &&
        isActiveDirectoryItem(item),
      )

      if (!project) {
        throw new ProjectDataError(
          404,
          'ProjectNotFound',
          `Project "${projectId}" was not found in team "${teamId}".`,
        )
      }

      const archivedAt = new Date().toISOString()

      const stateUpdate = {
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: project.entryKey },
          UpdateExpression: 'SET archivedAt = :archivedAt ADD lifecycleRevision :one',
          ConditionExpression:
            'attribute_exists(directoryId) AND attribute_exists(entryKey) AND attribute_not_exists(archivedAt)',
          ExpressionAttributeValues: { ':archivedAt': archivedAt, ':one': 1 },
        },
      }
      const auditItems = createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.archived',
        entityType: 'project',
        entityId: projectId,
        action: 'archived',
        occurredAt: archivedAt,
        changes: createAuditFieldChanges(project, { ...project, archivedAt }, ['archivedAt']),
        metadata: { kind: 'project', projectId, teamId },
      })
      const planningRevisionMutation = createPlanningRevisionBump(
        this.planningTableName,
        directoryId,
        expectedPlanningRevision,
        archivedAt,
      )
      const planningTargetUpdate = await this.readPlanningProjectArchiveUpdate(
        directoryId,
        teamId,
        projectId,
        archivedAt,
      )
      planningRevisionItemIndex = 1 + auditItems.length
      const workItemRevisionConditions = workItemRevisionGuards.map((guard) => ({
        ConditionCheck: {
          TableName: this.workItemsTableName,
          Key: {
            directoryTeamId: `${directoryId}#team#${guard.teamId}`,
            issueId: guard.workItemId,
          },
          ConditionExpression:
            'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND ' +
            '#revision = :expectedRevision',
          ExpressionAttributeNames: { '#revision': 'revision' },
          ExpressionAttributeValues: { ':expectedRevision': guard.expectedRevision },
        },
      }))
      workItemRevisionGuardStartIndex = planningRevisionItemIndex + 1 +
        (planningTargetUpdate === undefined ? 0 : 1)
      const transactItems = [
        stateUpdate,
        ...auditItems,
        planningRevisionMutation,
        ...(planningTargetUpdate === undefined ? [] : [planningTargetUpdate]),
        ...workItemRevisionConditions,
      ]
      if (transactItems.length > DYNAMODB_TRANSACTION_MAX_ACTIONS) {
        throw new ProjectDataError(
          413,
          'PlanningProjectScopeDependencyLimitExceeded',
          'The Project has too many dependency endpoints to archive atomically.',
        )
      }

      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: transactItems,
        }),
      )

      return {
        teamId,
        projectId,
        archivedAt,
      } satisfies ArchiveProjectResponse
    } catch (error) {
      if (isTransactionConditionalFailureAt(error, 0)) {
        await this.throwArchiveProjectTransactionCancellationResult(
          directoryId,
          teamId,
          projectId,
          error,
        )
      }

      if (
        planningRevisionItemIndex !== undefined &&
        isTransactionConditionalFailureAt(error, planningRevisionItemIndex)
      ) {
        throw new ProjectDataError(
          409,
          'PlanningRevisionConflict',
          'Planning changed. Reload and try again.',
        )
      }

      const guardStartIndex = workItemRevisionGuardStartIndex
      if (
        guardStartIndex !== undefined &&
        workItemRevisionGuards.some((_, index) =>
          isTransactionConditionalFailureAt(error, guardStartIndex + index)
        )
      ) {
        throw new ProjectDataError(
          409,
          'WorkItemRevisionConflict',
          'Work Item changed. Reload and try again.',
        )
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
   * Reads every Team and Project, archived ones included, in display order.
   *
   * @param directoryId - Workspace directory identifier.
   * @returns Team and Project rows with both localized names.
   */
  async getDirectoryAdministration(directoryId: string): Promise<DirectoryAdministrationResponse> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const teamItems = sortDirectoryItemsForDisplay(
      items.filter((item): item is ProjectDirectoryTeamItem => item.entryType === 'team'),
    )
    const projectItems = sortDirectoryItemsForDisplay(
      items.filter((item): item is ProjectDirectoryProjectItem => item.entryType === 'project'),
    )

    return {
      teams: teamItems.map((team) => ({
        id: team.teamId,
        nameJa: team.nameJa,
        nameEn: team.nameEn,
        ...(team.archivedAt === undefined ? {} : { archivedAt: team.archivedAt }),
        ...(team.description === undefined ? {} : { description: team.description }),
        ...(team.leaderMemberKey === undefined ? {} : { leaderMemberKey: team.leaderMemberKey }),
        profileRevision: team.profileRevision ?? 0,
        projects: projectItems
          .filter((project) => project.teamId === team.teamId)
          .map((project) => ({
            id: project.projectId,
            nameJa: project.nameJa,
            nameEn: project.nameEn,
            tone: project.tone ?? 'blue',
            ...(project.archivedAt === undefined ? {} : { archivedAt: project.archivedAt }),
          })),
      })),
    }
  }

  /**
   * Renames an active Team. Its ID, and so every URL and link, stays the same.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team to rename.
   * @param input - Untrusted request body with the new names.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Team identifier and its stored names.
   */
  async renameTeam(
    directoryId: string,
    teamId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<RenameDirectoryTeamResponse> {
    await this.ensureLocalAuditTable()
    const names = readDirectoryDisplayNames(input)
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = items.find((item): item is ProjectDirectoryTeamItem =>
      item.entryType === 'team' && item.teamId === teamId && isActiveDirectoryItem(item),
    )

    if (!team) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    const readNameRevision = team.nameRevision ?? 0
    if (team.nameJa === names.nameJa && team.nameEn === names.nameEn) {
      return { teamId, nameJa: names.nameJa, nameEn: names.nameEn }
    }

    // The names and rename count read above must still be stored, so a stale rename cannot
    // overwrite a newer one.
    const nameRevision = readNameRevision + 1
    const condition = withReadNamesCondition(createActiveTeamRowCondition(teamId), team)
    await this.sendDirectoryAdministrationTransaction(authorizationConditionChecks, [
      {
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: team.entryKey },
          UpdateExpression: 'SET nameJa = :nameJa, nameEn = :nameEn, #nameRevision = :nameRevision',
          ...condition,
          ExpressionAttributeValues: {
            ...condition.ExpressionAttributeValues,
            ':nameJa': names.nameJa,
            ':nameEn': names.nameEn,
            ':nameRevision': nameRevision,
          },
        },
      },
      ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.renamed',
        entityType: 'project',
        entityId: `team/${teamId}`,
        action: 'renamed',
        changes: createAuditFieldChanges(team, { ...team, ...names }, ['nameJa', 'nameEn']),
        metadata: { kind: 'team', teamId },
      }),
    ])

    return { teamId, nameJa: names.nameJa, nameEn: names.nameEn }
  }

  /**
   * Replaces the description and leader of an active Team. The leader must be an active
   * Workspace member when the update commits.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team to update.
   * @param input - Untrusted request body with the description and leader.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Team identifier, its stored profile, and the stored profile revision.
   */
  async updateTeamProfile(
    directoryId: string,
    teamId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<UpdateDirectoryTeamProfileResponse> {
    await this.ensureLocalAuditTable()
    const profile = readDirectoryTeamProfile(input)
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = items.find((item): item is ProjectDirectoryTeamItem =>
      item.entryType === 'team' && item.teamId === teamId && isActiveDirectoryItem(item),
    )

    if (!team) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }
    /**
     * Builds the response for the stored profile.
     *
     * @param profileRevision - Profile revision now stored.
     * @returns The Team identifier, its stored profile, and that revision.
     */
    const respond = (profileRevision: number): UpdateDirectoryTeamProfileResponse => ({
      teamId,
      ...(profile.description === undefined ? {} : { description: profile.description }),
      ...(profile.leaderMemberKey === undefined ? {} : { leaderMemberKey: profile.leaderMemberKey }),
      profileRevision,
    })
    const requestKey = auditContext
      ? `${auditContext.idempotencyKeyHash}:${auditContext.requestFingerprint}`
      : undefined
    // One key is one request: a key already used with another input is refused before anything
    // else, whether or not audit events are stored (ADR 0080).
    if (auditContext) {
      await this.bindTeamRequestKey(directoryId, {
        idempotencyKeyHash: auditContext.idempotencyKeyHash,
        requestFingerprint: auditContext.requestFingerprint,
      })
    }
    // A retry of the request that stored the current revision, whose response was lost, is
    // answered as the success it was instead of as a conflict with itself.
    if (
      requestKey !== undefined &&
      team.profileRequestKey === requestKey &&
      team.profileRevision === profile.expectedProfileRevision + 1
    ) {
      return respond(team.profileRevision)
    }
    // The editor's form must show the stored profile, so a save from a stale form cannot
    // silently restore a field another administrator changed.
    if ((team.profileRevision ?? 0) !== profile.expectedProfileRevision) {
      throw new ProjectDataError(
        409,
        'TeamProfileConflict',
        'The Team profile was changed by someone else. Reload and try again.',
      )
    }

    if (
      team.description === profile.description &&
      team.leaderMemberKey === profile.leaderMemberKey
    ) {
      // Nothing is written, so the revision stays as it is.
      return respond(profile.expectedProfileRevision)
    }

    const setClauses = ['#profileRevision = :profileRevision']
    const removeClauses: string[] = []
    const values: Record<string, unknown> = { ':profileRevision': (team.profileRevision ?? 0) + 1 }
    if (requestKey === undefined) {
      removeClauses.push('#profileRequestKey')
    } else {
      setClauses.push('#profileRequestKey = :profileRequestKey')
      values[':profileRequestKey'] = requestKey
    }
    if (profile.description === undefined) {
      removeClauses.push('#description')
    } else {
      setClauses.push('#description = :description')
      values[':description'] = profile.description
    }
    if (profile.leaderMemberKey === undefined) {
      removeClauses.push('#leaderMemberKey')
    } else {
      setClauses.push('#leaderMemberKey = :leaderMemberKey')
      values[':leaderMemberKey'] = profile.leaderMemberKey
    }

    // The revision read above must still be stored, so a stale update cannot overwrite a newer one.
    const condition = createActiveTeamRowCondition(teamId)
    const revisionClause = team.profileRevision === undefined
      ? 'attribute_not_exists(#profileRevision)'
      : '#profileRevision = :readProfileRevision'
    try {
      await this.sendTeamProfileTransaction(
        directoryId,
        teamId,
        team,
        profile,
        auditContext,
        authorizationConditionChecks,
        { setClauses, removeClauses, values, condition, revisionClause },
      )
    } catch (error) {
      // The same request sent twice at once: one commits, the other loses the revision condition.
      // It is answered as the success the first one recorded; any other conflict stays refused.
      if (
        requestKey !== undefined &&
        error instanceof ProjectDataError &&
        error.code === 'ConditionalCheckFailedException'
      ) {
        const latest = (await this.readValidDirectoryItems(directoryId, true)).find(
          (item): item is ProjectDirectoryTeamItem =>
            item.entryType === 'team' && item.teamId === teamId && isActiveDirectoryItem(item),
        )
        if (
          latest?.profileRequestKey === requestKey &&
          latest.profileRevision === profile.expectedProfileRevision + 1
        ) {
          return respond(latest.profileRevision)
        }
      }
      throw error
    }

    return respond(profile.expectedProfileRevision + 1)
  }

  /**
   * Sends the transaction that stores a Team profile.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team to update.
   * @param team - Team row read before the update.
   * @param profile - Validated description, leader, and expected revision.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @param update - Update clauses, values, and conditions of the Team row.
   */
  private async sendTeamProfileTransaction(
    directoryId: string,
    teamId: string,
    team: ProjectDirectoryTeamItem,
    profile: ReturnType<typeof readDirectoryTeamProfile>,
    auditContext: MutationAuditContext | undefined,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks,
    update: {
      /** SET clauses of the Team row. */
      setClauses: string[]
      /** REMOVE clauses of the Team row. */
      removeClauses: string[]
      /** Values of the SET clauses. */
      values: Record<string, unknown>
      /** Active Team row condition. */
      condition: ReturnType<typeof createActiveTeamRowCondition>
      /** Condition on the revision read before the update. */
      revisionClause: string
    },
  ) {
    const { setClauses, removeClauses, values, condition, revisionClause } = update
    await this.sendDirectoryAdministrationTransaction(authorizationConditionChecks, [
      {
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: team.entryKey },
          UpdateExpression: `SET ${setClauses.join(', ')}` +
            (removeClauses.length > 0 ? ` REMOVE ${removeClauses.join(', ')}` : ''),
          ConditionExpression: `${condition.ConditionExpression} AND ${revisionClause}`,
          ExpressionAttributeNames: {
            ...condition.ExpressionAttributeNames,
            '#description': 'description',
            '#leaderMemberKey': 'leaderMemberKey',
            '#profileRevision': 'profileRevision',
            '#profileRequestKey': 'profileRequestKey',
          },
          ExpressionAttributeValues: {
            ...condition.ExpressionAttributeValues,
            ...values,
            ...(team.profileRevision === undefined
              ? {}
              : { ':readProfileRevision': team.profileRevision }),
          },
        },
      },
      // A leader who is also the caller is already guarded active by the caller's own check, and
      // one transaction cannot touch a row twice.
      ...(profile.leaderMemberKey === undefined ||
        authorizationConditionChecks.some((check) => isWorkspaceMemberRowCheck(
          check,
          this.workspaceAccessTableName,
          directoryId,
          profile.leaderMemberKey ?? '',
        ))
        ? []
        : [{ ConditionCheck: this.createActiveWorkspaceMemberConditionCheck(directoryId, profile.leaderMemberKey) }]),
      ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.updated',
        entityType: 'project',
        entityId: `team/${teamId}`,
        action: 'updated',
        changes: createAuditFieldChanges(
          team,
          { ...team, description: profile.description, leaderMemberKey: profile.leaderMemberKey },
          ['description', 'leaderMemberKey'],
        ),
        metadata: { kind: 'team', teamId },
      }),
    ])
  }

  /**
   * Renames an active Project or changes its color. Its ID, and so every URL and link, stays
   * the same.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project to rename.
   * @param input - Untrusted request body with the new names and optional color.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Project identifiers, its stored names, and its color.
   */
  async renameProject(
    directoryId: string,
    teamId: string,
    projectId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<RenameDirectoryProjectResponse> {
    await this.ensureLocalAuditTable()
    const names = readDirectoryDisplayNames(input)
    const requestedTone = isRecord(input) && input.tone !== undefined
      ? readProjectTone(input.tone)
      : undefined
    const items = await this.readValidDirectoryItems(directoryId, true)
    const project = this.requireActiveTeamProject(items, teamId, projectId)
    const tone = requestedTone ?? project.tone ?? 'blue'
    const response = { teamId, projectId, nameJa: names.nameJa, nameEn: names.nameEn, tone }

    if (
      project.nameJa === names.nameJa &&
      project.nameEn === names.nameEn &&
      (project.tone ?? 'blue') === tone
    ) {
      return response
    }

    // The names and color read above must still be stored, so a stale rename cannot overwrite a
    // concurrent change, such as restoring an old color the request did not mention.
    const condition = withReadNamesCondition(
      createActiveProjectRowCondition(teamId, projectId),
      project,
    )
    await this.sendDirectoryAdministrationTransaction(authorizationConditionChecks, [
      {
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: project.entryKey },
          UpdateExpression:
            'SET nameJa = :nameJa, nameEn = :nameEn, tone = :tone, #nameRevision = :nameRevision',
          ...condition,
          ExpressionAttributeValues: {
            ...condition.ExpressionAttributeValues,
            ':nameJa': names.nameJa,
            ':nameEn': names.nameEn,
            ':tone': tone,
            ':nameRevision': (project.nameRevision ?? 0) + 1,
          },
        },
      },
      // The Team must still be active when the rename commits, not only when it was read.
      {
        ConditionCheck: this.createActiveTeamConditionCheck(
          directoryId,
          this.requireDirectoryTeam(items, teamId).entryKey,
          teamId,
        ),
      },
      ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.renamed',
        entityType: 'project',
        entityId: projectId,
        action: 'renamed',
        changes: createAuditFieldChanges(
          project,
          { ...project, ...names, tone },
          ['nameJa', 'nameEn', 'tone'],
        ),
        metadata: { kind: 'project', projectId, teamId },
      }),
    ])

    return response
  }

  /**
   * Restores an archived Team. Its Projects, Work Items, and Project roles were kept while it
   * was archived, so they become visible again unchanged.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Archived Team to restore.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The restored Team identifier.
   */
  async restoreTeam(
    directoryId: string,
    teamId: string,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<RestoreDirectoryTeamResponse> {
    await this.ensureLocalAuditTable()
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = items.find((item): item is ProjectDirectoryTeamItem =>
      item.entryType === 'team' && item.teamId === teamId,
    )

    if (!team) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    if (isRestoreReplay(team, auditContext)) return { teamId }

    if (team.archivedAt === undefined) {
      throw new ProjectDataError(409, 'TeamNotArchived', `Team "${teamId}" is not archived.`)
    }
    const receipt = createRestoreReceiptUpdate(auditContext)

    await this.requireFinishedWebhookGrantCleanup(directoryId, teamId)

    // Projects that were active when the Team was archived become visible again, so their
    // Planning update targets, archived together with the Team, become usable again too.
    const planningItems = await this.readPlanningProjectRestoreItems(
      directoryId,
      teamId,
      items
        .filter((item): item is ProjectDirectoryProjectItem =>
          item.entryType === 'project' && item.teamId === teamId && isActiveDirectoryItem(item)
        )
        .map((project) => project.projectId),
      new Date().toISOString(),
    )

    await this.sendDirectoryAdministrationTransaction(authorizationConditionChecks, [
      {
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: team.entryKey },
          UpdateExpression: `${receipt.set}REMOVE archivedAt ADD lifecycleRevision :one`,
          // Bound to the archive read, so a delayed restore cannot undo a newer archive.
          ConditionExpression:
            '#entryType = :entryType AND #teamId = :teamId AND #archivedAt = :readArchivedAt',
          ExpressionAttributeNames: {
            '#archivedAt': 'archivedAt',
            '#entryType': 'entryType',
            '#teamId': 'teamId',
          },
          ExpressionAttributeValues: {
            ':entryType': 'team',
            ':teamId': teamId,
            ':readArchivedAt': team.archivedAt,
            ':one': 1,
            ...receipt.values,
          },
        },
      },
      ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.restored',
        entityType: 'project',
        entityId: `team/${teamId}`,
        action: 'restored',
        changes: createAuditFieldChanges(team, { ...team, archivedAt: undefined }, ['archivedAt']),
        metadata: { kind: 'team', teamId },
      }),
      ...planningItems,
    ])

    return { teamId }
  }

  /**
   * Restores an archived Project of an active Team. Its Work Items and Project roles were kept
   * while it was archived, so they become effective again unchanged.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Active Team that owns the Project.
   * @param projectId - Archived Project to restore.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The restored Project identifiers.
   */
  async restoreProject(
    directoryId: string,
    teamId: string,
    projectId: string,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<RestoreDirectoryProjectResponse> {
    await this.ensureLocalAuditTable()
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = this.requireDirectoryTeam(items, teamId)
    const restored = items.find((item): item is ProjectDirectoryProjectItem =>
      item.entryType === 'project' && item.teamId === teamId && item.projectId === projectId,
    )
    if (restored && isRestoreReplay(restored, auditContext)) return { teamId, projectId }

    if (!isActiveDirectoryItem(team)) {
      throw new ProjectDataError(
        409,
        'TeamArchived',
        `Team "${teamId}" is archived. Restore the Team first.`,
      )
    }

    const project = restored

    if (!project) {
      throw new ProjectDataError(
        404,
        'ProjectNotFound',
        `Project "${projectId}" was not found in team "${teamId}".`,
      )
    }

    if (project.archivedAt === undefined) {
      throw new ProjectDataError(
        409,
        'ProjectNotArchived',
        `Project "${projectId}" is not archived.`,
      )
    }
    const receipt = createRestoreReceiptUpdate(auditContext)

    await this.requireFinishedWebhookGrantCleanup(directoryId, teamId, projectId)

    const planningItems = await this.readPlanningProjectRestoreItems(
      directoryId,
      teamId,
      [projectId],
      new Date().toISOString(),
    )

    await this.sendDirectoryAdministrationTransaction(authorizationConditionChecks, [
      {
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: project.entryKey },
          UpdateExpression: `${receipt.set}REMOVE archivedAt ADD lifecycleRevision :one`,
          // Bound to the archive read, so a delayed restore cannot undo a newer archive.
          ConditionExpression:
            '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND ' +
            '#archivedAt = :readArchivedAt',
          ExpressionAttributeNames: {
            '#archivedAt': 'archivedAt',
            '#entryType': 'entryType',
            '#projectId': 'projectId',
            '#teamId': 'teamId',
          },
          ExpressionAttributeValues: {
            ':entryType': 'project',
            ':projectId': projectId,
            ':teamId': teamId,
            ':readArchivedAt': project.archivedAt,
            ':one': 1,
            ...receipt.values,
          },
        },
      },
      { ConditionCheck: this.createActiveTeamConditionCheck(directoryId, team.entryKey, teamId) },
      ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.restored',
        entityType: 'project',
        entityId: projectId,
        action: 'restored',
        changes: createAuditFieldChanges(
          project,
          { ...project, archivedAt: undefined },
          ['archivedAt'],
        ),
        metadata: { kind: 'project', projectId, teamId },
      }),
      ...planningItems,
    ])

    return { teamId, projectId }
  }

  /**
   * Sets the display order of every active Team.
   *
   * The new order reuses the positions the Teams already hold, so a Team created later still
   * sorts last and an archived Team returns near its old place when restored.
   *
   * @param directoryId - Workspace directory identifier.
   * @param input - Untrusted request body listing every active Team ID in the new order.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Team identifiers in their stored order.
   */
  async reorderTeams(
    directoryId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<ReorderDirectoryTeamsInput> {
    await this.ensureLocalAuditTable()
    const teamIds = readDirectoryOrderIds(input, 'teamIds')
    const items = await this.readValidDirectoryItems(directoryId, true)
    const teams = sortDirectoryItemsForDisplay(
      items.filter((item): item is ProjectDirectoryTeamItem =>
        item.entryType === 'team' && isActiveDirectoryItem(item)
      ),
    )
    const currentIds = teams.map((team) => team.teamId)
    const nextTeams = orderDirectoryItems(teams, currentIds, teamIds)
    const positions = createReorderedDisplayPositions(teams.map(resolveDirectoryDisplayOrder))
    const writes = createDisplayOrderTransactItems(
      this.tableName,
      directoryId,
      nextTeams,
      positions,
      (team) => createActiveTeamRowCondition(team.teamId),
    )

    if (writes.changed) {
      await this.sendDirectoryAdministrationTransaction(authorizationConditionChecks, [
        ...writes.items,
        ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
          directoryId,
          eventType: 'project.reordered',
          entityType: 'project',
          entityId: 'team-order',
          action: 'reordered',
          changes: createAuditFieldChanges({ order: currentIds }, { order: teamIds }, ['order']),
          metadata: { kind: 'team-order' },
        }),
      ])
    }

    return { teamIds }
  }

  /**
   * Sets the display order of every active Project of one active Team.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Active Team whose Projects are reordered.
   * @param input - Untrusted request body listing every active Project ID in the new order.
   * @param auditContext - Audit context of the mutation.
   * @param authorizationConditionChecks - Guards that the caller is still authorized when it commits.
   * @returns The Project identifiers in their stored order.
   */
  async reorderProjects(
    directoryId: string,
    teamId: string,
    input: unknown,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks = [],
  ): Promise<ReorderDirectoryProjectsInput> {
    await this.ensureLocalAuditTable()
    const projectIds = readDirectoryOrderIds(input, 'projectIds')
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = this.requireDirectoryTeam(items, teamId)

    if (!isActiveDirectoryItem(team)) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    const projects = sortDirectoryItemsForDisplay(
      items.filter((item): item is ProjectDirectoryProjectItem =>
        item.entryType === 'project' && item.teamId === teamId && isActiveDirectoryItem(item)
      ),
    )
    const currentIds = projects.map((project) => project.projectId)
    const nextProjects = orderDirectoryItems(projects, currentIds, projectIds)
    const positions = createReorderedDisplayPositions(projects.map(resolveDirectoryDisplayOrder))
    const writes = createDisplayOrderTransactItems(
      this.tableName,
      directoryId,
      nextProjects,
      positions,
      (project) => createActiveProjectRowCondition(teamId, project.projectId),
    )

    if (writes.changed) {
      await this.sendDirectoryAdministrationTransaction(authorizationConditionChecks, [
        ...writes.items,
        { ConditionCheck: this.createActiveTeamConditionCheck(directoryId, team.entryKey, teamId) },
        ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
          directoryId,
          eventType: 'project.reordered',
          entityType: 'project',
          entityId: `team/${teamId}/project-order`,
          action: 'reordered',
          changes: createAuditFieldChanges(
            { order: currentIds },
            { order: projectIds },
            ['order'],
          ),
          metadata: { kind: 'project-order', teamId },
        }),
      ])
    }

    return { projectIds }
  }

  /**
   * Reads, in one strongly consistent read, what the search document of a Project is built from.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @returns The source, or undefined when the Project or its Team is missing.
   */
  async getProjectSearchSource(
    directoryId: string,
    teamId: string,
    projectId: string,
  ): Promise<ProjectSearchSource | undefined> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = items.find((item) => item.entryType === 'team' && item.teamId === teamId)
    const project = items.find((item): item is ProjectDirectoryProjectItem =>
      item.entryType === 'project' && item.teamId === teamId && item.projectId === projectId
    )

    // A Team archive leaves its Projects' rows and documents as they are, so a Project under an
    // archived Team is still synced: a rename committed before the Team archive is projected.
    if (!team || !project) return undefined

    const state = toProjectCharterState(project)
    return {
      archived: !isActiveDirectoryItem(project),
      teamArchived: !isActiveDirectoryItem(team),
      state,
      project: toProjectDirectoryProjectResponse(project, 'ja'),
      englishName: localizedName(project, 'en'),
      ...(project.creatorUserId === undefined ? {} : { creatorUserId: project.creatorUserId }),
      sourceRevision:
        state.revision + (project.nameRevision ?? 0) + (project.lifecycleRevision ?? 0),
    }
  }

  /**
   * Reads, in one strongly consistent read, what the search document of a Team is built from.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team identifier.
   * @returns The source, or undefined when the Team is missing.
   */
  async getTeamSearchSource(
    directoryId: string,
    teamId: string,
  ): Promise<TeamSearchSource | undefined> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const team = items.find((item): item is ProjectDirectoryTeamItem =>
      item.entryType === 'team' && item.teamId === teamId
    )
    if (!team) return undefined

    return {
      archived: !isActiveDirectoryItem(team),
      nameJa: team.nameJa,
      nameEn: team.nameEn,
      ...(team.creatorUserId === undefined ? {} : { creatorUserId: team.creatorUserId }),
      sourceRevision: (team.nameRevision ?? 0) + (team.lifecycleRevision ?? 0),
    }
  }

  /** Reads the charter and lifecycle of one Team-owned Project, including an archived one. */
  async getProjectCharter(directoryId: string, teamId: string, projectId: string) {
    try {
      return toProjectCharterState((await this.readTeamProjectItem(directoryId, teamId, projectId)).project)
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Tells whether anyone saved the charter of one Team-owned Project.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @returns Whether the Project row holds a saved charter.
   */
  async isProjectCharterSaved(directoryId: string, teamId: string, projectId: string) {
    try {
      return (await this.readTeamProjectItem(directoryId, teamId, projectId)).project.charter !== undefined
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /** Reads the charters and lifecycles of several Projects of one Team with one directory read. */
  async listProjectCharters(directoryId: string, teamId: string, projectIds: readonly string[]) {
    try {
      const wanted = new Set(projectIds)
      const states = new Map<string, ProjectCharterState>()
      if (wanted.size === 0) return states
      for (const item of await this.readValidDirectoryItems(directoryId, true)) {
        if (item.entryType === 'project' && item.teamId === teamId && wanted.has(item.projectId)) {
          states.set(item.projectId, toProjectCharterState(item))
        }
      }
      return states
    } catch (error) {
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Replaces the charter of an unarchived Project.
   *
   * The Project row, the Workspace-unique code reservation, and the audit event commit in one
   * transaction guarded by the charter revision, so a stale editor or a concurrent code claim
   * cannot overwrite a newer charter.
   */
  async updateProjectCharter(
    directoryId: string,
    teamId: string,
    projectId: string,
    expectedRevision: number,
    charter: ProjectCharter,
    auditContext?: MutationAuditContext,
    personConditionChecks: NonNullable<TransactWriteCommandInput['TransactItems']> = [],
    authorizationConditionChecks: NonNullable<TransactWriteCommandInput['TransactItems']> = [],
  ) {
    await this.ensureLocalAuditTable()
    let codeReservationIndex: number | undefined
    let personConditionStartIndex: number | undefined
    let authorizationConditionStartIndex: number | undefined
    let teamConditionIndex: number | undefined
    try {
      const { project, team } = await this.readMutableTeamProjectItem(
        directoryId,
        teamId,
        projectId,
        expectedRevision,
      )
      const before = project.charter ?? createEmptyProjectCharter()
      const updatedAt = new Date().toISOString()
      const nextRevision = expectedRevision + 1
      const condition = this.createCharterRevisionCondition(teamId, projectId, expectedRevision)
      const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [{
        Update: {
          TableName: this.tableName,
          Key: { directoryId, entryKey: project.entryKey },
          UpdateExpression:
            'SET #charter = :charter, #charterRevision = :nextRevision, #charterUpdatedAt = :updatedAt',
          ConditionExpression: condition.ConditionExpression,
          ExpressionAttributeNames: {
            ...condition.ExpressionAttributeNames,
            '#charter': 'charter',
            '#charterUpdatedAt': 'charterUpdatedAt',
          },
          ExpressionAttributeValues: {
            ...condition.ExpressionAttributeValues,
            ':charter': charter,
            ':nextRevision': nextRevision,
            ':updatedAt': updatedAt,
          },
        },
      }]
      if (before.code !== charter.code) {
        if (charter.code !== undefined) {
          codeReservationIndex = transactItems.length
          transactItems.push({
            Put: {
              TableName: this.tableName,
              Item: {
                directoryId: createProjectCodeDirectoryId(directoryId),
                entryKey: createProjectCodeEntryKey(charter.code),
                entryType: 'project-code',
                workspaceId: directoryId,
                teamId,
                projectId,
                code: charter.code,
                createdAt: updatedAt,
              },
              ConditionExpression: 'attribute_not_exists(directoryId) AND attribute_not_exists(entryKey)',
            },
          })
        }
        if (before.code !== undefined) {
          transactItems.push({
            Delete: {
              TableName: this.tableName,
              Key: {
                directoryId: createProjectCodeDirectoryId(directoryId),
                entryKey: createProjectCodeEntryKey(before.code),
              },
              ConditionExpression: '#teamId = :teamId AND #projectId = :projectId',
              ExpressionAttributeNames: { '#projectId': 'projectId', '#teamId': 'teamId' },
              ExpressionAttributeValues: { ':projectId': projectId, ':teamId': teamId },
            },
          })
        }
      }
      personConditionStartIndex = transactItems.length
      transactItems.push(...personConditionChecks)
      authorizationConditionStartIndex = transactItems.length
      transactItems.push(...authorizationConditionChecks)
      teamConditionIndex = transactItems.length
      transactItems.push({
        ConditionCheck: this.createActiveTeamConditionCheck(directoryId, team.entryKey, teamId),
      })
      const changedFields = listChangedProjectCharterFields(before, charter)
      transactItems.push(...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
        directoryId,
        eventType: 'project.charter_updated',
        entityType: 'project',
        entityId: projectId,
        action: 'charter_updated',
        occurredAt: updatedAt,
        changes: createAuditFieldChanges(
          { ...before, revision: expectedRevision },
          { ...charter, revision: nextRevision },
          [...changedFields, 'revision'],
          ['owner', 'sponsor'],
        ),
        metadata: { kind: 'project', projectId, teamId },
      }))
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactItems }))
      return toProjectCharterState({
        ...project,
        charter,
        charterRevision: nextRevision,
        charterUpdatedAt: updatedAt,
      })
    } catch (error) {
      if (codeReservationIndex !== undefined && isTransactionConditionalFailureAt(error, codeReservationIndex)) {
        throw new ProjectDataError(
          409,
          'ProjectCodeAlreadyUsed',
          'The Project code is already used in this Workspace.',
        )
      }
      if (failedAnyConditionFrom(error, authorizationConditionStartIndex, authorizationConditionChecks)) {
        throw createProjectCharterAuthorizationChangedError()
      }
      if (teamConditionIndex !== undefined && isTransactionConditionalFailureAt(error, teamConditionIndex)) {
        throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
      }
      if (failedAnyConditionFrom(error, personConditionStartIndex, personConditionChecks)) {
        throw new ProjectDataError(
          409,
          'ProjectCharterPersonInactive',
          'The Project manager and sponsor must be active Workspace members.',
        )
      }
      if (hasTransactionConditionalFailure(error)) {
        throw createProjectCharterRevisionConflictError()
      }
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /** Stores a decided lifecycle state behind the charter revision the decision was based on. */
  async transitionProjectLifecycle(
    directoryId: string,
    teamId: string,
    projectId: string,
    expectedRevision: number,
    state: StoredProjectLifecycleState,
    auditContext?: MutationAuditContext,
    authorizationConditionChecks: NonNullable<TransactWriteCommandInput['TransactItems']> = [],
  ) {
    await this.ensureLocalAuditTable()
    // The Project update comes first, then the caller's fences, then the active Team check.
    const authorizationConditionStartIndex = 1
    const teamConditionIndex = authorizationConditionStartIndex + authorizationConditionChecks.length
    try {
      const { project, team } = await this.readMutableTeamProjectItem(
        directoryId,
        teamId,
        projectId,
        expectedRevision,
      )
      const from = resolveProjectLifecycleState(project)
      const updatedAt = new Date().toISOString()
      const nextRevision = expectedRevision + 1
      const condition = this.createCharterRevisionCondition(teamId, projectId, expectedRevision)
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.tableName,
              Key: { directoryId, entryKey: project.entryKey },
              UpdateExpression:
                'SET #lifecycleState = :lifecycleState, #charterRevision = :nextRevision, #charterUpdatedAt = :updatedAt',
              ConditionExpression: condition.ConditionExpression,
              ExpressionAttributeNames: {
                ...condition.ExpressionAttributeNames,
                '#charterUpdatedAt': 'charterUpdatedAt',
                '#lifecycleState': 'lifecycleState',
              },
              ExpressionAttributeValues: {
                ...condition.ExpressionAttributeValues,
                ':lifecycleState': state,
                ':nextRevision': nextRevision,
                ':updatedAt': updatedAt,
              },
            },
          },
          ...authorizationConditionChecks,
          { ConditionCheck: this.createActiveTeamConditionCheck(directoryId, team.entryKey, teamId) },
          ...createOptionalAuditTransactItems(this.auditTableName, auditContext, {
            directoryId,
            eventType: 'project.lifecycle_changed',
            entityType: 'project',
            entityId: projectId,
            action: 'lifecycle_changed',
            occurredAt: updatedAt,
            changes: createAuditFieldChanges(
              { lifecycleState: from, revision: expectedRevision },
              { lifecycleState: state, revision: nextRevision },
            ),
            metadata: { kind: 'project', projectId, teamId },
          }),
        ],
      }))
      return toProjectCharterState({
        ...project,
        lifecycleState: state,
        charterRevision: nextRevision,
        charterUpdatedAt: updatedAt,
      })
    } catch (error) {
      if (failedAnyConditionFrom(error, authorizationConditionStartIndex, authorizationConditionChecks)) {
        throw createProjectCharterAuthorizationChangedError()
      }
      if (isTransactionConditionalFailureAt(error, teamConditionIndex)) {
        throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
      }
      if (hasTransactionConditionalFailure(error)) {
        throw createProjectCharterRevisionConflictError()
      }
      if (error instanceof ProjectDataError) throw error
      throw toProjectDataError(error)
    }
  }

  /**
   * Strongly reads one Team-owned Project row, including an archived one.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @returns The validated Project row and, when present, its owning Team row.
   */
  private async readTeamProjectItem(directoryId: string, teamId: string, projectId: string) {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const project = items.find((item): item is ProjectDirectoryProjectItem =>
      item.entryType === 'project' && item.teamId === teamId && item.projectId === projectId
    )
    if (!project) {
      throw new ProjectDataError(
        404,
        'ProjectNotFound',
        `Project "${projectId}" was not found in team "${teamId}".`,
      )
    }
    const team = items.find((item): item is ProjectDirectoryTeamItem =>
      item.entryType === 'team' && item.teamId === teamId
    )
    return { project, team }
  }

  /**
   * Reads an unarchived Project row whose charter revision matches the caller's revision.
   *
   * @param directoryId - Owning Workspace directory identifier.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @param expectedRevision - Charter revision read by the caller.
   * @returns The validated Project row and its active owning Team row.
   */
  private async readMutableTeamProjectItem(
    directoryId: string,
    teamId: string,
    projectId: string,
    expectedRevision: number,
  ) {
    const { project, team } = await this.readTeamProjectItem(directoryId, teamId, projectId)
    // Archiving a Team marks only the Team row, so its Projects stay unarchived but are no longer
    // in the directory; like other Project writes, a charter write needs an active owning Team.
    if (!team || !isActiveDirectoryItem(team)) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }
    if (project.archivedAt !== undefined) {
      throw new ProjectDataError(409, 'ProjectArchived', 'An archived Project cannot be changed.')
    }
    if ((project.charterRevision ?? 0) !== expectedRevision) {
      throw createProjectCharterRevisionConflictError()
    }
    return { project, team }
  }


  /**
   * Builds the commit-time guard binding a charter write to the revision the caller read.
   *
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @param expectedRevision - Charter revision read by the caller.
   * @returns Condition expression parts for an Update.
   */
  private createCharterRevisionCondition(teamId: string, projectId: string, expectedRevision: number) {
    const ExpressionAttributeValues: Record<string, unknown> = {
      ':expectedRevision': expectedRevision,
      ':projectEntryType': 'project',
      ':projectId': projectId,
      ':teamId': teamId,
    }
    const revisionCondition = expectedRevision === 0
      ? '(attribute_not_exists(#charterRevision) OR #charterRevision = :expectedRevision)'
      : '#charterRevision = :expectedRevision'
    return {
      ConditionExpression:
        '#entryType = :projectEntryType AND #teamId = :teamId AND #projectId = :projectId AND ' +
        `attribute_not_exists(#archivedAt) AND ${revisionCondition}`,
      ExpressionAttributeNames: {
        '#archivedAt': 'archivedAt',
        '#charterRevision': 'charterRevision',
        '#entryType': 'entryType',
        '#projectId': 'projectId',
        '#teamId': 'teamId',
      },
      ExpressionAttributeValues,
    }
  }

  /**
   * local runtime で audit table が未作成なら mutation 前に初期化します。
   */
  private async ensureLocalAuditTable() {
    await ensureConfiguredAuditTable(
      this.auditTableName,
      this.dynamoDbClient,
      this.bootstrapLocalTables,
    )
  }

  /**
   * directory partition 内の全 item を検証済み item として取得します。
   */
  private async readValidDirectoryItems(directoryId: string, consistentRead = false) {
    try {
      const items = await this.queryDirectoryItems(directoryId, true, consistentRead)

      return readProjectDirectoryItems(items, directoryId)
    } catch (error) {
      if (error instanceof ProjectDataError) {
        throw error
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * Reads one current Project update target before an archive transaction.
   *
   * @param directoryId - Planning Workspace partition.
   * @param teamId - Owning Team identifier.
   * @param projectId - Team-qualified Project identifier.
   * @param archivedAt - Archive timestamp to write when a target exists.
   * @returns Conditional Planning target update, or undefined when cadence is not configured.
   */
  private async readPlanningProjectArchiveUpdate(
    directoryId: string,
    teamId: string,
    projectId: string,
    archivedAt: string,
  ) {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.planningTableName,
      Key: {
        workspaceId: directoryId,
        recordKey: createPlanningUpdateProjectTargetRecordKey(teamId, projectId),
      },
      ConsistentRead: true,
    }))
    const item = response.Item
    if (
      !item ||
      item.entryType !== 'planning-update-target' ||
      !isRecord(item.target) ||
      item.target.type !== 'project' ||
      item.target.teamId !== teamId ||
      item.target.projectId !== projectId ||
      item.archivedAt !== undefined
    ) {
      return undefined
    }
    return {
      Update: {
        TableName: this.planningTableName,
        Key: {
          workspaceId: directoryId,
          recordKey: createPlanningUpdateProjectTargetRecordKey(teamId, projectId),
        },
        UpdateExpression: 'SET archivedAt = :archivedAt REMOVE updateScheduleShard, nextNotificationAtRecordKey',
        ConditionExpression:
          'attribute_exists(workspaceId) AND attribute_exists(recordKey) AND ' +
          'attribute_not_exists(archivedAt) AND #entryType = :entryType AND ' +
          '#target.#type = :targetType AND #target.#teamId = :teamId AND ' +
          '#target.#projectId = :projectId',
        ExpressionAttributeNames: {
          '#entryType': 'entryType',
          '#target': 'target',
          '#type': 'type',
          '#teamId': 'teamId',
          '#projectId': 'projectId',
        },
        ExpressionAttributeValues: {
          ':archivedAt': archivedAt,
          ':entryType': 'planning-update-target',
          ':targetType': 'project',
          ':teamId': teamId,
          ':projectId': projectId,
        },
      },
    }
  }

  /**
   * Reads the Planning writes that make archived Project update targets usable again after a
   * restore. The targets lose their cadence, because archiving removed their schedule; an
   * administrator sets it again. The Planning revision is bumped so a Planning mutation that read
   * the archived targets fails and reloads.
   *
   * @param directoryId - Planning Workspace partition.
   * @param teamId - Owning Team identifier.
   * @param projectIds - Projects being restored or becoming visible again.
   * @param restoredAt - Restore timestamp.
   * @returns Conditional Planning writes, empty when no target was archived.
   */
  private async readPlanningProjectRestoreItems(
    directoryId: string,
    teamId: string,
    projectIds: readonly string[],
    restoredAt: string,
  ): Promise<NonNullable<TransactWriteCommandInput['TransactItems']>> {
    const targetUpdates = await Promise.all(projectIds.map(async (projectId) => {
      const recordKey = createPlanningUpdateProjectTargetRecordKey(teamId, projectId)
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.planningTableName,
        Key: { workspaceId: directoryId, recordKey },
        ConsistentRead: true,
      }))
      const item = response.Item
      if (
        !item ||
        item.entryType !== 'planning-update-target' ||
        !isRecord(item.target) ||
        item.target.type !== 'project' ||
        item.target.teamId !== teamId ||
        item.target.projectId !== projectId ||
        item.archivedAt === undefined
      ) {
        return []
      }
      return [{
        Update: {
          TableName: this.planningTableName,
          Key: { workspaceId: directoryId, recordKey },
          UpdateExpression:
            'SET updatedAt = :restoredAt REMOVE archivedAt, cadence, cadenceAnchorDay, ' +
            'updateScheduleShard, nextNotificationAtRecordKey',
          ConditionExpression:
            'attribute_exists(archivedAt) AND #entryType = :entryType AND ' +
            '#target.#type = :targetType AND #target.#teamId = :teamId AND ' +
            '#target.#projectId = :projectId',
          ExpressionAttributeNames: {
            '#entryType': 'entryType',
            '#target': 'target',
            '#type': 'type',
            '#teamId': 'teamId',
            '#projectId': 'projectId',
          },
          ExpressionAttributeValues: {
            ':restoredAt': restoredAt,
            ':entryType': 'planning-update-target',
            ':targetType': 'project',
            ':teamId': teamId,
            ':projectId': projectId,
          },
        },
      }]
    }))
    const updates = targetUpdates.flat()

    if (updates.length === 0) {
      return []
    }

    const meta = await this.documentClient.send(new GetCommand({
      TableName: this.planningTableName,
      Key: { workspaceId: `FENCE#${directoryId}`, recordKey: 'META' },
      ConsistentRead: true,
    }))
    const revision = meta.Item?.revision
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
      throw new ProjectDataError(
        503,
        'PlanningUnavailable',
        'Planning data is unavailable. Try again later.',
      )
    }

    return [
      createPlanningRevisionBump(this.planningTableName, directoryId, revision, restoredAt),
      ...updates,
    ]
  }

  /**
   * Rejects a restore while the archive's Webhook grant cleanup is still running.
   *
   * An archived Team or Project gets no new Webhook grants, so any cleanup locator left in its
   * scope belongs to the archive's cleanup. Restoring before it finishes would reactivate those
   * grants, and the cleanup could later delete grants rebuilt after the restore.
   *
   * @param directoryId - Workspace directory identifier.
   * @param teamId - Archived Team, or the Team of the archived Project.
   * @param projectId - Archived Project, when restoring a Project.
   */
  private async requireFinishedWebhookGrantCleanup(
    directoryId: string,
    teamId: string,
    projectId?: string,
  ) {
    const response = await this.documentClient.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: projectId === undefined
        ? 'directoryId = :directoryId'
        : 'directoryId = :directoryId AND begins_with(entryKey, :entryKeyPrefix)',
      ExpressionAttributeValues: {
        ':directoryId': createWebhookGrantCleanupDirectoryId(directoryId, teamId),
        ...(projectId === undefined
          ? {}
          : { ':entryKeyPrefix': createWebhookGrantCleanupEntryKeyPrefix(projectId) }),
      },
      ConsistentRead: true,
      Limit: 1,
    }))

    if ((response.Items ?? []).length > 0) {
      throw new ProjectDataError(
        409,
        'DirectoryArchiveCleanupPending',
        'The archive is still being cleaned up. Try again in a few minutes.',
      )
    }
  }

  /**
   * Finds a Team row, archived or not.
   *
   * @param items - Validated directory rows.
   * @param teamId - Team identifier.
   * @returns The Team row.
   */
  private requireDirectoryTeam(items: ProjectDirectoryItem[], teamId: string) {
    const team = items.find((item): item is ProjectDirectoryTeamItem =>
      item.entryType === 'team' && item.teamId === teamId,
    )

    if (!team) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    return team
  }

  /**
   * Finds an active Project of an active Team.
   *
   * @param items - Validated directory rows.
   * @param teamId - Team that owns the Project.
   * @param projectId - Project identifier.
   * @returns The Project row.
   */
  private requireActiveTeamProject(
    items: ProjectDirectoryItem[],
    teamId: string,
    projectId: string,
  ) {
    const team = this.requireDirectoryTeam(items, teamId)

    if (!isActiveDirectoryItem(team)) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    const project = items.find((item): item is ProjectDirectoryProjectItem =>
      item.entryType === 'project' &&
      item.teamId === teamId &&
      item.projectId === projectId &&
      isActiveDirectoryItem(item),
    )

    if (!project) {
      throw new ProjectDataError(
        404,
        'ProjectNotFound',
        `Project "${projectId}" was not found in team "${teamId}".`,
      )
    }

    return project
  }

  /**
   * Commits a rename, restore, or reorder and maps a lost condition to a conflict.
   *
   * @param authorizationConditionChecks - Guards that the caller is still authorized.
   * @param stateItems - State updates, guards, and audit events to commit together.
   */
  private async sendDirectoryAdministrationTransaction(
    authorizationConditionChecks: DirectoryAuthorizationConditionChecks,
    stateItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
  ) {
    const transactItems = [...stateItems, ...authorizationConditionChecks]
    if (transactItems.length > DYNAMODB_TRANSACTION_MAX_ACTIONS) {
      throw new ProjectDataError(
        413,
        'DirectoryOrderLimitExceeded',
        'Too many rows to change atomically.',
      )
    }

    try {
      await this.documentClient.send(new TransactWriteCommand({ TransactItems: transactItems }))
    } catch (error) {
      const failedAuthorization = authorizationConditionChecks.some((_, index) =>
        isTransactionConditionalFailureAt(error, stateItems.length + index)
      )
      if (failedAuthorization) {
        throw new ProjectDataError(
          403,
          'DirectoryAuthorizationChanged',
          'Your permission changed. Reload and try again.',
        )
      }

      if (hasTransactionConditionalFailure(error)) {
        throw createProjectDataConflictError()
      }

      throw toProjectDataError(error)
    }
  }

  /**
   * 指定 project ID が active な project として存在することを検証します。
   */
  private requireActiveProject(items: ProjectDirectoryItem[], projectId: string, teamId?: string) {
    const activeTeamIds = new Set(
      items
        .filter((item): item is ProjectDirectoryTeamItem =>
          item.entryType === 'team' && isActiveDirectoryItem(item)
        )
        .map((item) => item.teamId),
    )
    const project = items.find((item) =>
      item.entryType === 'project' &&
      item.projectId === projectId &&
      (teamId === undefined || item.teamId === teamId) &&
      activeTeamIds.has(item.teamId) &&
      isActiveDirectoryItem(item),
    )

    if (!project) {
      throw new ProjectDataError(404, 'ProjectNotFound', `Project "${projectId}" was not found.`)
    }
  }

  /**
   * Finds a manager who keeps the Project managed once the target member steps down.
   *
   * @param directoryId - Workspace directory identifier.
   * @param items - Directory snapshot read for the write.
   * @param projectId - Project whose manager is demoted or removed.
   * @param memberKey - Member who steps down.
   * @returns The remaining manager and the time until which the membership stays active.
   * @throws ProjectDataError `ProjectLastManager` when no other active manager remains.
   */
  private async requireAnotherProjectManager(
    directoryId: string,
    items: ProjectDirectoryItem[],
    projectId: string,
    memberKey: string,
  ): Promise<RemainingProjectManager> {
    const manager = await this.findAnotherProjectManager(directoryId, items, projectId, memberKey)

    if (!manager) {
      throw this.createProjectLastManagerError()
    }

    return manager
  }

  /**
   * Finds another Project manager whose Workspace membership is active and does not expire
   * within `remainingProjectManagerExpiryMarginMs`. A manager row of an expired or deactivated
   * member does not keep the Project managed.
   *
   * @param directoryId - Workspace directory identifier.
   * @param items - Directory snapshot read for the write.
   * @param projectId - Project whose manager is demoted or removed.
   * @param memberKey - Member who steps down.
   * @returns The remaining manager, or undefined when none is active.
   */
  private async findAnotherProjectManager(
    directoryId: string,
    items: ProjectDirectoryItem[],
    projectId: string,
    memberKey: string,
  ): Promise<RemainingProjectManager | undefined> {
    const candidates = items
      .filter((item): item is ProjectMemberItem =>
        item.entryType === 'project-member' &&
        item.projectId === projectId &&
        item.memberKey !== memberKey &&
        item.role === 'manager' &&
        isActiveDirectoryItem(item),
      )
      .sort(compareProjectMemberItems)
    const activeUntil = new Date(Date.now() + remainingProjectManagerExpiryMarginMs)

    for (const candidate of candidates) {
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.workspaceAccessTableName,
        Key: {
          workspaceId: directoryId,
          recordKey: `MEMBER#${normalizeProjectMemberKey(candidate.memberKey)}`,
        },
        ConsistentRead: true,
      }))
      const row = response.Item
      if (row?.entryType === 'workspace-member' && isWorkspaceMemberRowActive(row, activeUntil)) {
        return {
          entryKey: candidate.entryKey,
          memberKey: candidate.memberKey,
          activeUntil: activeUntil.toISOString(),
        }
      }
    }

    return undefined
  }

  /**
   * project 作成 transaction 失敗後の最新状態から team archive と重複を切り分けます。
   */
  private async throwCreateProjectTransactionCancellationResult(
    directoryId: string,
    teamId: string,
    originalError: unknown,
  ): Promise<never> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const activeTeam = items.find((item) =>
      item.entryType === 'team' &&
      item.teamId === teamId &&
      isActiveDirectoryItem(item),
    )

    if (!activeTeam) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    if (hasTransactionConditionalFailure(originalError)) {
      throw createProjectDataConflictError()
    }

    throw toProjectDataError(originalError)
  }

  /**
   * team archive transaction 失敗後の最新状態から not-found と競合を切り分けます。
   */
  private async throwArchiveTeamTransactionCancellationResult(
    directoryId: string,
    teamId: string,
    originalError: unknown,
  ): Promise<never> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const activeTeam = items.find((item) =>
      item.entryType === 'team' &&
      item.teamId === teamId &&
      isActiveDirectoryItem(item),
    )

    if (!activeTeam) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    if (hasTransactionConditionalFailure(originalError)) {
      throw createProjectDataConflictError()
    }

    throw toProjectDataError(originalError)
  }

  /**
   * project archive transaction 失敗後の最新状態から not-found と競合を切り分けます。
   */
  private async throwArchiveProjectTransactionCancellationResult(
    directoryId: string,
    teamId: string,
    projectId: string,
    originalError: unknown,
  ): Promise<never> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    const activeTeam = items.find((item) =>
      item.entryType === 'team' &&
      item.teamId === teamId &&
      isActiveDirectoryItem(item),
    )

    if (!activeTeam) {
      throw new ProjectDataError(404, 'TeamNotFound', `Team "${teamId}" was not found.`)
    }

    const activeProject = items.find((item) =>
      item.entryType === 'project' &&
      item.teamId === teamId &&
      item.projectId === projectId &&
      isActiveDirectoryItem(item),
    )

    if (!activeProject) {
      throw new ProjectDataError(
        404,
        'ProjectNotFound',
        `Project "${projectId}" was not found in team "${teamId}".`,
      )
    }

    if (hasTransactionConditionalFailure(originalError)) {
      throw createProjectDataConflictError()
    }

    throw toProjectDataError(originalError)
  }

  /**
   * project member upsert transaction 失敗後の最新状態から not-found と競合を切り分けます。
   */
  private async throwUpdateProjectMemberTransactionCancellationResult(
    directoryId: string,
    projectId: string,
    memberKey: string,
    existingMemberExpected: boolean,
    originalError: unknown,
  ): Promise<never> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    this.requireActiveProject(items, projectId)
    const member = items.find((item): item is ProjectMemberItem =>
      item.entryType === 'project-member' &&
      item.projectId === projectId &&
      item.memberKey === memberKey &&
      isActiveDirectoryItem(item),
    )

    if (existingMemberExpected && !member) {
      throw new ProjectDataError(
        404,
        'ProjectMemberNotFound',
        `Project member "${memberKey}" was not found in project "${projectId}".`,
      )
    }

    if (hasTransactionConditionalFailure(originalError)) {
      throw createProjectDataConflictError()
    }

    throw toProjectDataError(originalError)
  }

  /**
   * project member transaction 失敗後の最新状態から 404 と last-manager conflict を切り分けます。
   */
  private async throwProjectManagerTransactionCancellationResult(
    directoryId: string,
    projectId: string,
    memberKey: string,
    originalError: unknown,
  ): Promise<never> {
    const items = await this.readValidDirectoryItems(directoryId, true)
    this.requireActiveProject(items, projectId)
    const member = items.find((item): item is ProjectMemberItem =>
      item.entryType === 'project-member' &&
      item.projectId === projectId &&
      item.memberKey === memberKey &&
      isActiveDirectoryItem(item),
    )

    if (!member) {
      throw new ProjectDataError(
        404,
        'ProjectMemberNotFound',
        `Project member "${memberKey}" was not found in project "${projectId}".`,
      )
    }

    if (
      member.role === 'manager' &&
      !await this.findAnotherProjectManager(directoryId, items, projectId, memberKey)
    ) {
      throw this.createProjectLastManagerError()
    }

    if (hasTransactionConditionalFailure(originalError)) {
      throw createProjectDataConflictError()
    }

    throw toProjectDataError(originalError)
  }

  /** Builds a commit-time guard for an active Team row.
   *
   * @param directoryId Owning Workspace directory identifier.
   * @param entryKey Physical sort key obtained from the validated directory snapshot.
   * @param expectedTeamId Optional semantic Team identifier bound to the row.
   * @returns A DynamoDB condition check for the source transaction.
   */
  private createActiveTeamConditionCheck(
    directoryId: string,
    entryKey: string,
    expectedTeamId?: string,
  ) {
    return {
      TableName: this.tableName,
      Key: {
        directoryId,
        entryKey,
      },
      ConditionExpression: expectedTeamId === undefined
        ? 'attribute_exists(directoryId) AND attribute_exists(entryKey) AND attribute_not_exists(archivedAt)'
        : '#entryType = :entryType AND #teamId = :teamId AND attribute_not_exists(#archivedAt)',
      ...(expectedTeamId === undefined
        ? {}
        : {
            ExpressionAttributeNames: {
              '#archivedAt': 'archivedAt',
              '#entryType': 'entryType',
              '#teamId': 'teamId',
            },
            ExpressionAttributeValues: {
              ':entryType': 'team',
              ':teamId': expectedTeamId,
            },
          }),
    }
  }

  /**
   * Builds the guards that the remaining manager still holds the manager role and an active,
   * unexpired Workspace membership when the write commits.
   *
   * @param directoryId - Workspace directory identifier.
   * @param manager - Remaining manager found before the write.
   * @returns Exactly `remainingProjectManagerGuardItemCount` ConditionCheck items.
   */
  private createRemainingProjectManagerConditionChecks(
    directoryId: string,
    manager: RemainingProjectManager,
  ): NonNullable<TransactWriteCommandInput['TransactItems']> {
    return [
      {
        ConditionCheck: {
          TableName: this.tableName,
          Key: {
            directoryId,
            entryKey: manager.entryKey,
          },
          ConditionExpression: '#role = :manager',
          ExpressionAttributeNames: {
            '#role': 'role',
          },
          ExpressionAttributeValues: {
            ':manager': 'manager',
          },
        },
      },
      {
        ConditionCheck: {
          TableName: this.workspaceAccessTableName,
          Key: {
            workspaceId: directoryId,
            recordKey: `MEMBER#${normalizeProjectMemberKey(manager.memberKey)}`,
          },
          ConditionExpression:
            '#entryType = :memberEntryType AND #status = :active AND ' +
            '(attribute_not_exists(#accessExpiresAt) OR #accessExpiresAt > :activeUntil)',
          ExpressionAttributeNames: {
            '#entryType': 'entryType',
            '#status': 'status',
            '#accessExpiresAt': 'accessExpiresAt',
          },
          ExpressionAttributeValues: {
            ':memberEntryType': 'workspace-member',
            ':active': 'active',
            ':activeUntil': manager.activeUntil,
          },
        },
      },
    ]
  }

  /**
   * project member 書き込みと同時に active Workspace member の version を進めます。
   */
  /**
   * Builds the guard that a member is still an active Workspace member when a write commits.
   *
   * @param workspaceId - Workspace identifier.
   * @param memberKey - Member key to check.
   * @returns ConditionCheck input for the Workspace access table.
   */
  private createActiveWorkspaceMemberConditionCheck(workspaceId: string, memberKey: string) {
    return {
      TableName: this.workspaceAccessTableName,
      Key: {
        workspaceId,
        recordKey: `MEMBER#${normalizeProjectMemberKey(memberKey)}`,
      },
      ConditionExpression: '#entryType = :memberEntryType AND #status = :active',
      ExpressionAttributeNames: { '#entryType': 'entryType', '#status': 'status' },
      ExpressionAttributeValues: { ':memberEntryType': 'workspace-member', ':active': 'active' },
    }
  }

    private createActiveWorkspaceMemberVersionUpdate(
    workspaceId: string,
    memberKey: string,
    expectedVersion: number,
    updatedAt: string,
  ) {
    return {
      TableName: this.workspaceAccessTableName,
      Key: {
        workspaceId,
        recordKey: `MEMBER#${normalizeProjectMemberKey(memberKey)}`,
      },
      UpdateExpression: 'SET updatedAt = :updatedAt ADD #version :one',
      ConditionExpression:
        '#entryType = :memberEntryType AND #status = :active AND #version = :expectedVersion',
      ExpressionAttributeNames: {
        '#entryType': 'entryType',
        '#status': 'status',
        '#version': 'version',
      },
      ExpressionAttributeValues: {
        ':memberEntryType': 'workspace-member',
        ':active': 'active',
        ':expectedVersion': expectedVersion,
        ':updatedAt': updatedAt,
        ':one': 1,
      },
    }
  }

  /**
   * Project role 削除を Workspace member row の存在世代と直列化します。
   */
  private createWorkspaceMemberAuthorizationTransactionItem(
    workspaceId: string,
    memberKey: string,
    expected: WorkspaceMemberAuthorizationGeneration,
    updatedAt: string,
  ) {
    if (!expected.exists) {
      return {
        ConditionCheck: {
          TableName: this.workspaceAccessTableName,
          Key: {
            workspaceId,
            recordKey: `MEMBER#${normalizeProjectMemberKey(memberKey)}`,
          },
          ConditionExpression: 'attribute_not_exists(workspaceId)',
        },
      }
    }

    return {
      Update: this.createWorkspaceMemberVersionUpdate(
        workspaceId,
        memberKey,
        expected,
        updatedAt,
      ),
    }
  }

  /**
   * Project role 削除と同時に現在 lifecycle の Workspace member version を進めます。
   */
  private createWorkspaceMemberVersionUpdate(
    workspaceId: string,
    memberKey: string,
    expected: Extract<WorkspaceMemberAuthorizationGeneration, { exists: true }>,
    updatedAt: string,
  ) {
    return {
      TableName: this.workspaceAccessTableName,
      Key: {
        workspaceId,
        recordKey: `MEMBER#${normalizeProjectMemberKey(memberKey)}`,
      },
      UpdateExpression: 'SET updatedAt = :updatedAt ADD #version :one',
      ConditionExpression:
        '#entryType = :memberEntryType AND #status = :expectedStatus AND #version = :expectedVersion',
      ExpressionAttributeNames: {
        '#entryType': 'entryType',
        '#status': 'status',
        '#version': 'version',
      },
      ExpressionAttributeValues: {
        ':memberEntryType': 'workspace-member',
        ':expectedStatus': expected.status,
        ':expectedVersion': expected.version,
        ':updatedAt': updatedAt,
        ':one': 1,
      },
    }
  }

  /** transaction cancel 後に対象 Workspace member の active/version を再確認します。 */
  private async requireUnchangedActiveWorkspaceMember(
    workspaceId: string,
    memberKey: string,
    expectedVersion: number,
  ) {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.workspaceAccessTableName,
      Key: {
        workspaceId,
        recordKey: `MEMBER#${normalizeProjectMemberKey(memberKey)}`,
      },
      ConsistentRead: true,
    }))
    const item = response.Item

    if (item?.entryType !== 'workspace-member' || item.status !== 'active') {
      throw new ProjectDataError(
        409,
        'WorkspaceMemberInactive',
        'Only active Workspace members can be assigned to a project.',
      )
    }

    if (item.version !== expectedVersion) {
      throw new ProjectDataError(
        409,
        'WorkspaceMemberVersionConflict',
        'Workspace member changed. Reload and try again.',
      )
    }
  }

  /** transaction cancel 後に対象 Workspace member generation を再確認します。 */
  private async requireUnchangedWorkspaceMemberGeneration(
    workspaceId: string,
    memberKey: string,
    expected: WorkspaceMemberAuthorizationGeneration,
  ) {
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.workspaceAccessTableName,
      Key: {
        workspaceId,
        recordKey: `MEMBER#${normalizeProjectMemberKey(memberKey)}`,
      },
      ConsistentRead: true,
    }))
    const item = response.Item

    if (!expected.exists) {
      if (item !== undefined) {
        throw new ProjectDataError(
          409,
          'WorkspaceMemberVersionConflict',
          'Workspace member changed. Reload and try again.',
        )
      }

      return
    }

    if (
      item?.entryType !== 'workspace-member' ||
      item.status !== expected.status ||
      item.version !== expected.version
    ) {
      throw new ProjectDataError(
        409,
        'WorkspaceMemberVersionConflict',
        'Workspace member changed. Reload and try again.',
      )
    }
  }

  /**
   * project に manager が残らなくなる操作を表す domain error を作ります。
   */
  private createProjectLastManagerError() {
    return new ProjectDataError(
      409,
      'ProjectLastManager',
      'At least one project manager is required.',
    )
  }

  /**
   * directory partition 内の全 item を LastEvaluatedKey がなくなるまで取得します。
   */
  private async queryDirectoryItems(
    directoryId: string,
    canBootstrapLocalTable = true,
    consistentRead = false,
  ): Promise<unknown[]> {
    try {
      const items: unknown[] = []
      let exclusiveStartKey: Record<string, unknown> | undefined

      do {
        const response = await this.documentClient.send(
          new QueryCommand({
            TableName: this.tableName,
            KeyConditionExpression: 'directoryId = :directoryId',
            ExpressionAttributeValues: {
              ':directoryId': directoryId,
            },
            ExclusiveStartKey: exclusiveStartKey,
            ScanIndexForward: true,
            ...(consistentRead ? { ConsistentRead: true } : {}),
          }),
        )

        items.push(...(response.Items ?? []))
        exclusiveStartKey = response.LastEvaluatedKey
      } while (exclusiveStartKey)

      return items
    } catch (error) {
      if (
        canBootstrapLocalTable &&
        this.bootstrapLocalTables &&
        isResourceNotFoundError(error) &&
        await ensureLocalProjectDirectoryTable(this.tableName, this.dynamoDbClient)
      ) {
        return this.queryDirectoryItems(directoryId, false, consistentRead)
      }

      throw error
    }
  }
}

function createDynamoDbClient() {
  return createConfiguredDynamoDbClient()
}

function createDynamoDbDocumentClient(dynamoDbClient = createDynamoDbClient()) {
  return createPlanningRevisionFenceWriterDynamoDbDocumentClient(dynamoDbClient)
}

const localDynamoDbTableInitializers = new Map<string, Promise<void>>()

async function ensureLocalProjectDirectoryTable(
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
          { AttributeName: 'directoryId', AttributeType: 'S' },
          { AttributeName: 'entryKey', AttributeType: 'S' },
          { AttributeName: 'webhookAuthorizationKey', AttributeType: 'S' },
          { AttributeName: 'webhookAuthorizationSortKey', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'directoryId', KeyType: 'HASH' },
          { AttributeName: 'entryKey', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [{
          IndexName: 'WebhookAuthorizationIndex',
          KeySchema: [
            { AttributeName: 'webhookAuthorizationKey', KeyType: 'HASH' },
            { AttributeName: 'webhookAuthorizationSortKey', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        }],
        BillingMode: 'PAY_PER_REQUEST',
      }),
    isProjectDirectoryTableDescription,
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

  const initializer = createLocalDynamoDbTable(tableName, dynamoDbClient, createCommand, validateTable)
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

function isProjectDirectoryTableDescription(table: TableDescription | undefined) {
  return hasKeySchema(table, [
    ['directoryId', 'HASH'],
    ['entryKey', 'RANGE'],
  ]) && table?.GlobalSecondaryIndexes?.some((index) =>
    index.IndexName === 'WebhookAuthorizationIndex' &&
    hasKeySchema(index, [
      ['webhookAuthorizationKey', 'HASH'],
      ['webhookAuthorizationSortKey', 'RANGE'],
    ])
  ) === true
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

function isResourceNotFoundError(error: unknown) {
  return isAwsNamedError(error, 'ResourceNotFoundException')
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
 * Tells whether a Project already has an active role for a member.
 *
 * @param items - Directory rows read in one snapshot.
 * @param projectId - Project to look in.
 * @param memberKey - Normalized member key.
 * @returns Whether an active member row exists.
 */
function hasActiveProjectMember(items: ProjectDirectoryItem[], projectId: string, memberKey: string) {
  return items.some((item) =>
    item.entryType === 'project-member' &&
    item.projectId === projectId &&
    item.memberKey === memberKey &&
    isActiveDirectoryItem(item)
  )
}

/**
 * Creates the sidecar partition of a Workspace's Team-wide grant receipts.
 *
 * @param workspaceId - Workspace that owns the receipts.
 * @returns A partition key that cannot overlap canonical directory rows.
 */
function createTeamGrantRequestDirectoryId(workspaceId: string) {
  return `TEAM_GRANT_REQUEST#${encodeURIComponent(workspaceId)}`
}

/**
 * Creates the primary key of the receipt that binds one idempotency key of a Workspace.
 *
 * @param workspaceId - Workspace that owns the receipt.
 * @param idempotencyKeyHash - Hash of the caller's idempotency key.
 * @returns The partition and sort key.
 */
function createTeamGrantRequestKey(workspaceId: string, idempotencyKeyHash: string) {
  return {
    directoryId: createTeamGrantRequestDirectoryId(workspaceId),
    entryKey: `KEY#${idempotencyKeyHash}`,
  }
}

/**
 * Builds the receipt row that binds an administration request's idempotency key to its input.
 *
 * @param workspaceId - Workspace that owns the receipt.
 * @param request - Idempotency key hash and request fingerprint.
 * @param createdAt - ISO 8601 time the key was accepted.
 * @returns The receipt row.
 */
function createTeamGrantRequestItem(
  workspaceId: string,
  request: TeamGrantRequest,
  createdAt: string,
): TeamGrantRequestItem {
  return {
    ...createTeamGrantRequestKey(workspaceId, request.idempotencyKeyHash),
    entryType: 'team-grant-request',
    workspaceId,
    requestFingerprint: request.requestFingerprint,
    createdAt,
  }
}

/**
 * Tells whether a transaction item is a condition check on one Workspace member row.
 *
 * @param check - Transaction item to inspect.
 * @param workspaceAccessTableName - Workspace access table name.
 * @param workspaceId - Workspace identifier.
 * @param memberKey - Member key of the row.
 * @returns Whether the item checks that member's row.
 */
function isWorkspaceMemberRowCheck(
  check: NonNullable<TransactWriteCommandInput['TransactItems']>[number],
  workspaceAccessTableName: string,
  workspaceId: string,
  memberKey: string,
) {
  const condition = check.ConditionCheck
  return condition !== undefined &&
    condition.TableName === workspaceAccessTableName &&
    condition.Key?.workspaceId === workspaceId &&
    condition.Key?.recordKey === `MEMBER#${normalizeProjectMemberKey(memberKey)}`
}

/**
 * Reports whether any of the first items of a canceled transaction failed its condition, even
 * when another item of the same transaction reported a different reason such as
 * `TransactionConflict`.
 *
 * @param error - Error thrown by a transaction.
 * @param count - Number of leading items to look at.
 * @returns True when one of items `0..count-1` reported `ConditionalCheckFailed`.
 */
function isTransactionConditionalFailureBefore(error: unknown, count: number) {
  return Array.from({ length: count }, (_, index) => index)
    .some((index) => hasCancellationReasonAt(error, index, 'ConditionalCheckFailed'))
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

/**
 * Checks one item's cancellation reason, whatever the other items report.
 *
 * @param error - Error thrown by a transaction.
 * @param index - Position of the item in the transaction.
 * @param code - DynamoDB cancellation reason code to look for.
 * @returns True when the transaction was canceled and that item reported the code.
 */
function hasCancellationReasonAt(error: unknown, index: number, code: string) {
  if (!isAwsNamedError(error, 'TransactionCanceledException') || !isRecord(error)) {
    return false
  }

  const reasons = error.CancellationReasons
  const reason = Array.isArray(reasons) ? reasons[index] : undefined

  return isRecord(reason) && reason.Code === code
}

/** Cancellation reasons that mean another creation holds the same keys, not a failed request. */
const PROJECT_ID_CONTENTION_REASON_CODES = new Set(['ConditionalCheckFailed', 'TransactionConflict'])

/**
 * Checks whether a Project creation was canceled because its Project ID reservation is taken,
 * either committed by an earlier creation or held by a concurrent transaction.
 *
 * Every other item must have succeeded or failed for the same contention reasons; a validation,
 * throughput, or other infrastructure failure on any item is not classified as an ID conflict.
 *
 * @param error - Error thrown by the creation transaction.
 * @param index - Position of the reservation Put in the transaction.
 * @returns True when the reservation, and no unrelated failure, blocked the creation.
 */
function isProjectIdReservationTakenAt(error: unknown, index: number) {
  if (!isAwsNamedError(error, 'TransactionCanceledException') || !isRecord(error)) {
    return false
  }

  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return false
  const codes = reasons.map((reason) => isRecord(reason) ? reason.Code : undefined)

  return PROJECT_ID_CONTENTION_REASON_CODES.has(String(codes[index])) &&
    codes.every((code) =>
      code === undefined || code === 'None' || PROJECT_ID_CONTENTION_REASON_CODES.has(String(code))
    )
}

function requireDynamoDbTransactionCapacity(
  transactItems: NonNullable<TransactWriteCommandInput['TransactItems']>,
) {
  if (transactItems.length > DYNAMODB_TRANSACTION_MAX_ACTIONS) {
    throw new ProjectDataError(
      409,
      'ProjectMembershipTransactionTooLarge',
      `Project membership would require ${transactItems.length} atomic writes; ` +
        `the supported maximum is ${DYNAMODB_TRANSACTION_MAX_ACTIONS}.`,
    )
  }
}

/**
 * Creates the error raised when the caller's authorization changed before the write committed.
 *
 * @returns A 409 error that asks the caller to reload.
 */
function createProjectCharterAuthorizationChangedError() {
  return new ProjectDataError(
    409,
    'ProjectCharterAuthorizationChanged',
    'Your access to this Project changed. Reload and try again.',
  )
}

/**
 * Checks whether a transaction failed on one of a run of condition checks.
 *
 * @param error - Transaction failure.
 * @param start - Index of the first check in the transaction, if the checks were added.
 * @param checks - The run of condition checks.
 * @returns Whether one of those checks failed.
 */
function failedAnyConditionFrom(
  error: unknown,
  start: number | undefined,
  checks: readonly unknown[],
) {
  return start !== undefined &&
    checks.some((_, index) => isTransactionConditionalFailureAt(error, start + index))
}

/**
 * Creates the conflict raised when a charter or lifecycle write used a stale revision.
 *
 * @returns A retry-after-reload conflict error.
 */
function createProjectCharterRevisionConflictError() {
  return new ProjectDataError(
    409,
    'ProjectCharterRevisionConflict',
    'The Project charter changed. Reload and try again.',
  )
}

/**
 * Creates the conflict answered when the OrgUnit structure changed since the caller read it.
 *
 * @returns The 409 error with code `OrgStructureConflict`.
 */
function createOrgStructureConflictError() {
  return new ProjectDataError(409, 'OrgStructureConflict', 'The OrgUnit structure changed. Reload and try again.')
}

/**
 * Rejects a manager demotion or removal whose check is too old to send: the commit-time guard
 * only proves the remaining manager stays active until `activeUntil`, so the transaction must be
 * sent with `remainingProjectManagerSendBudgetMs` of that time left.
 *
 * @param manager - Remaining manager found before the write.
 * @throws ProjectDataError `ProjectManagerCheckExpired` when too little time is left; the
 *   caller can retry.
 */
function requireRemainingProjectManagerSendBudget(manager: RemainingProjectManager) {
  if (Date.now() > Date.parse(manager.activeUntil) - remainingProjectManagerSendBudgetMs) {
    throw new ProjectDataError(
      409,
      'ProjectManagerCheckExpired',
      'The check of the remaining project manager took too long. Try again.',
    )
  }
}

function createProjectDataConflictError() {
  return new ProjectDataError(
    409,
    'ConditionalCheckFailedException',
    'The transaction condition failed.',
  )
}

function createPlanningRevisionBump(
  tableName: string,
  workspaceId: string,
  expectedRevision: number,
  updatedAt: string,
) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new ProjectDataError(
      400,
      'InvalidPlanningRevision',
      'Planning revision must be a non-negative safe integer.',
    )
  }
  return {
    Put: {
      TableName: tableName,
      Item: {
        workspaceId: `FENCE#${workspaceId}`,
        recordKey: 'META',
        entryType: 'planning-meta',
        schemaVersion: PLANNING_STORAGE_SCHEMA_VERSION,
        revision: expectedRevision + 1,
        updatedAt,
      },
      ...(expectedRevision === 0
        ? {
            ConditionExpression:
              'attribute_not_exists(workspaceId) AND attribute_not_exists(recordKey)',
          }
        : {
            ConditionExpression: '#revision = :expectedPlanningRevision',
            ExpressionAttributeNames: { '#revision': 'revision' },
            ExpressionAttributeValues: { ':expectedPlanningRevision': expectedRevision },
          }),
    },
  }
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function toProjectDataError(error: unknown) {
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

function readProjectDirectoryItems(values: unknown[], directoryId: string) {
  const directoryItems: ProjectDirectoryItem[] = []

  for (const value of values) {
    if (isProjectDirectoryItem(value, directoryId)) {
      directoryItems.push(value)
      continue
    }

    if (isWorkspaceBootstrapItem(value, directoryId)) {
      continue
    }

    throw new ProjectDataError(
      503,
      'InvalidProjectDirectory',
      'Project directory item is missing or invalid.',
    )
  }

  return directoryItems
}

/**
 * Creates the isolated partition key for one authenticated member's preference.
 *
 * @param workspaceId - Workspace that owns the preference.
 * @param memberKey - Authenticated member key.
 * @returns A sidecar partition key that cannot overlap canonical directory rows.
 */
function createProjectQuickAccessDirectoryId(workspaceId: string, memberKey: string) {
  return `PROJECT_QUICK_ACCESS#${encodeURIComponent(workspaceId)}#${encodeURIComponent(memberKey)}`
}

const projectQuickAccessEntryKey = 'PREFERENCE'

/**
 * Creates the synthetic partition key that holds one member's display preferences.
 *
 * @param workspaceId - Workspace directory ID.
 * @param memberKey - Member key that owns the preferences.
 * @returns The member preference partition key.
 */
function createMemberPreferencesDirectoryId(workspaceId: string, memberKey: string) {
  return `MEMBER_PREFERENCES#${encodeURIComponent(workspaceId)}#${encodeURIComponent(memberKey)}`
}

/** Sort key of the single member preference row. */
const memberPreferencesEntryKey = 'PREFERENCE'

/**
 * Validates a stored member preference row and copies it into the public contract.
 *
 * @param value - Candidate DynamoDB value.
 * @param directoryId - Expected Workspace directory ID.
 * @param memberKey - Expected preference owner.
 * @returns The detached preferences, or undefined when the row is invalid.
 */
function readMemberPreferencesItem(
  value: unknown,
  directoryId: string,
  memberKey: string,
): MemberPreferences | undefined {
  if (
    !isRecord(value) ||
    value.directoryId !== createMemberPreferencesDirectoryId(directoryId, memberKey) ||
    value.workspaceId !== directoryId ||
    value.memberKey !== memberKey ||
    value.entryType !== 'member-preferences' ||
    value.entryKey !== memberPreferencesEntryKey ||
    !isMemberPreferencesRevision(value.revision) ||
    value.revision === 0 ||
    typeof value.updatedAt !== 'string'
  ) {
    return undefined
  }
  const values = readMemberPreferenceValues(value)
  return values ? { ...values, revision: value.revision } : undefined
}

/**
 * Copies only the preference fields, leaving out storage and revision attributes.
 *
 * @param value - Validated preferences or a stored row.
 * @returns The preference fields that hold a value.
 */
function toMemberPreferenceValues(value: MemberPreferenceValues): MemberPreferenceValues {
  return {
    ...(value.locale ? { locale: value.locale } : {}),
    ...(value.timeZone ? { timeZone: value.timeZone } : {}),
    ...(value.theme ? { theme: value.theme } : {}),
    ...(value.fontSize ? { fontSize: value.fontSize } : {}),
  }
}

/**
 * Validates a stored quick-access sidecar row.
 *
 * @param value - Candidate DynamoDB value.
 * @param directoryId - Expected Workspace partition key.
 * @param memberKey - Optional expected preference owner.
 * @returns Whether the value is a valid quick-access row.
 */
function isProjectQuickAccessPreferencesItem(
  value: unknown,
  directoryId: string,
  memberKey?: string,
): value is ProjectQuickAccessPreferencesItem {
  if (!isRecord(value)) {
    return false
  }

  const storedMemberKey = value.memberKey
  if (typeof storedMemberKey !== 'string') {
    return false
  }

  return (
    value.directoryId === createProjectQuickAccessDirectoryId(directoryId, storedMemberKey) &&
    value.workspaceId === directoryId &&
    value.entryType === 'project-quick-access' &&
    value.entryKey === projectQuickAccessEntryKey &&
    (memberKey === undefined || storedMemberKey === memberKey) &&
    Number.isSafeInteger(value.revision) &&
    typeof value.revision === 'number' &&
    value.revision > 0 &&
    value.revision <= PROJECT_QUICK_ACCESS_MAX_REVISION &&
    typeof value.updatedAt === 'string' &&
    Array.isArray(value.items) &&
    isProjectQuickAccessItems(value.items)
  )
}

/**
 * Copies a storage row into the public preference contract.
 *
 * @param item - Valid stored preference row.
 * @returns A detached public preference value.
 */
function toProjectQuickAccessPreferences(
  item: ProjectQuickAccessPreferencesItem,
): ProjectQuickAccessPreferences {
  return {
    items: item.items.map((value) => ({ ...value })),
    revision: item.revision,
  }
}

/**
 * Compares two ordered quick-access collections.
 *
 * @param first - First ordered collection.
 * @param second - Second ordered collection.
 * @returns Whether both collections contain the same identities in the same order.
 */
function projectQuickAccessItemsEqual(
  first: readonly ProjectQuickAccessItem[],
  second: readonly ProjectQuickAccessItem[],
) {
  return first.length === second.length && first.every((item, index) => {
    const candidate = second[index]
    return candidate?.projectId === item.projectId && candidate.teamId === item.teamId
  })
}

function toProjectDirectoryResponse(
  values: unknown[],
  locale: Locale,
  directoryId: string,
): ProjectDirectoryTeamResponse[] {
  const teams: ProjectDirectoryTeamResponse[] = []
  const teamById = new Map<string, ProjectDirectoryTeamResponse>()
  const teamItems: ProjectDirectoryTeamItem[] = []
  const projectItems: ProjectDirectoryProjectItem[] = []

  for (const value of readProjectDirectoryItems(values, directoryId)) {
    if (value.entryType === 'project-member') {
      continue
    }

    if (!isActiveDirectoryItem(value)) {
      continue
    }

    if (value.entryType === 'team') {
      teamItems.push(value)
      continue
    }

    projectItems.push(value)
  }

  for (const value of sortDirectoryItemsForDisplay(teamItems)) {
    const team = {
      id: value.teamId,
      name: localizedName(value, locale),
      expanded: value.expanded ?? false,
      projects: [],
    }

    teamById.set(team.id, team)
    teams.push(team)
  }

  for (const item of sortDirectoryItemsForDisplay(projectItems)) {
    const team = teamById.get(item.teamId)

    if (!team || !item.projectId) {
      continue
    }

    team.projects.push(toProjectDirectoryProjectResponse(item, locale))
  }

  return teams
}

/**
 * Maps a stored Project row to its directory response.
 *
 * @param item - Validated Project row.
 * @param locale - Display locale of the name.
 * @returns The directory row with lifecycle and charter summary.
 */
function toProjectDirectoryProjectResponse(
  item: ProjectDirectoryProjectItem,
  locale: Locale,
): ProjectDirectoryProjectResponse {
  const charter = toProjectCharterSummary(item.charter)
  return {
    id: item.projectId,
    name: localizedName(item, locale),
    tone: item.tone,
    lifecycleState: resolveProjectLifecycleState(item),
    ...(charter === undefined ? {} : { charter }),
  }
}

/**
 * Maps a stored Project row to its full charter state.
 *
 * @param item - Validated Project row.
 * @returns The charter state.
 */
function toProjectCharterState(item: ProjectDirectoryProjectItem): ProjectCharterState {
  return {
    teamId: item.teamId,
    projectId: item.projectId,
    lifecycleState: resolveProjectLifecycleState(item),
    charter: item.charter ?? createEmptyProjectCharter(),
    revision: item.charterRevision ?? 0,
    ...(item.charterUpdatedAt === undefined ? {} : { updatedAt: item.charterUpdatedAt }),
  }
}

/**
 * Creates the sidecar partition that reserves Workspace-unique Project codes.
 *
 * @param workspaceId - Workspace that owns the codes.
 * @returns A partition key that cannot overlap canonical directory rows.
 */
function createProjectCodeDirectoryId(workspaceId: string) {
  return `PROJECT_CODE#${encodeURIComponent(workspaceId)}`
}

/**
 * Creates the reservation key of one normalized Project code.
 *
 * @param code - Normalized upper-case code.
 * @returns The sort key of the reservation row.
 */
function createProjectCodeEntryKey(code: string) {
  return `CODE#${code}`
}

/** Project creations tried with a fresh ID before a reservation conflict is reported. */
const PROJECT_ID_RESERVATION_MAX_ATTEMPTS = 3

/** Row that reserves one Project ID across every Team of a Workspace. */
type ProjectIdReservationItem = {
  /** Sidecar partition of the Workspace's Project ID reservations. */
  directoryId: string
  /** Reservation key derived from the Project ID. */
  entryKey: string
  /** Row discriminator. */
  entryType: 'project-id'
  /** Workspace that owns the Project. */
  workspaceId: string
  /** Reserved Project ID. */
  projectId: string
  /** Time the reservation was written. */
  createdAt: string
}

/**
 * Creates the sidecar partition that reserves Workspace-unique Project IDs.
 *
 * Project rows are keyed by their Team's sort order, so two Teams could otherwise commit the same
 * Project ID at once; member, watch, and notification rows are keyed by the Project ID alone.
 *
 * @param workspaceId - Workspace that owns the Projects.
 * @returns A partition key that cannot overlap canonical directory rows.
 */
function createProjectIdDirectoryId(workspaceId: string) {
  return `PROJECT_ID#${encodeURIComponent(workspaceId)}`
}

/**
 * Creates the reservation row of one Project ID.
 *
 * @param workspaceId - Workspace that owns the Project.
 * @param projectId - Project ID to reserve.
 * @param createdAt - Creation timestamp.
 * @returns The row written with `attribute_not_exists` in the creation transaction.
 */
function createProjectIdReservationItem(
  workspaceId: string,
  projectId: string,
  createdAt: string,
): ProjectIdReservationItem {
  return {
    directoryId: createProjectIdDirectoryId(workspaceId),
    entryKey: `PROJECT#${projectId}`,
    entryType: 'project-id',
    workspaceId,
    projectId,
    createdAt,
  }
}

function toProjectMemberResponseItem(item: ProjectMemberItem): ProjectMemberResponseItem {
  const member: ProjectMemberResponseItem = {
    id: item.memberKey,
    email: item.email ?? item.memberKey,
    role: item.role,
    updatedAt: item.updatedAt,
  }

  if (item.name) {
    member.name = item.name
  }

  return member
}

function toProjectAccessEntries(items: ProjectDirectoryItem[], memberKey: string) {
  const activeTeamIds = new Set(
    items
      .filter((item): item is ProjectDirectoryTeamItem =>
        item.entryType === 'team' && isActiveDirectoryItem(item)
      )
      .map((item) => item.teamId),
  )
  const roleByProjectId = new Map(
    items
      .filter((item): item is ProjectMemberItem => {
        return item.entryType === 'project-member' &&
          item.memberKey === memberKey &&
          item.archivedAt === undefined
      })
      .map((item) => [item.projectId, item.role] as const),
  )
  const seenProjectIds = new Set<string>()
  const accessEntries: ProjectAccessEntry[] = []

  for (const item of items) {
    if (
      item.entryType !== 'project' ||
      seenProjectIds.has(item.projectId) ||
      !isActiveDirectoryItem(item) ||
      !activeTeamIds.has(item.teamId)
    ) {
      continue
    }

    seenProjectIds.add(item.projectId)
    accessEntries.push({
      projectId: item.projectId,
      role: roleByProjectId.get(item.projectId),
    })
  }

  return accessEntries
}

function getProjectTeamIds(
  items: ProjectDirectoryItem[],
  projectId: string,
) {
  return [...new Set(items
    .filter((item): item is ProjectDirectoryProjectItem =>
      item.entryType === 'project' &&
      item.projectId === projectId
    )
    .map((item) => item.teamId))]
}

function getActiveProjectGrantSources(
  items: ProjectDirectoryItem[],
  projectId: string,
) {
  const activeTeams = new Map(
    items
      .filter((item): item is ProjectDirectoryTeamItem =>
        item.entryType === 'team' && isActiveDirectoryItem(item)
      )
      .map((item) => [item.teamId, item] as const),
  )
  const sourcesByTeamId = new Map<string, ProjectWebhookGrantSource>()
  for (const item of items) {
    if (
      item.entryType !== 'project' ||
      item.projectId !== projectId ||
      !isActiveDirectoryItem(item)
    ) {
      continue
    }
    const team = activeTeams.get(item.teamId)
    if (!team || sourcesByTeamId.has(item.teamId)) continue
    sourcesByTeamId.set(item.teamId, {
      teamId: item.teamId,
      teamSourceEntryKey: team.entryKey,
      projectSourceEntryKey: item.entryKey,
    })
  }
  return [...sourcesByTeamId.values()]
}

function createWebhookTeamGrantTransactItems(
  tableName: string,
  workspaceId: string,
  projectId: string,
  memberKey: string,
  source: ProjectWebhookGrantSource,
): NonNullable<TransactWriteCommandInput['TransactItems']> {
  return [
    {
      ConditionCheck: {
        TableName: tableName,
        Key: {
          directoryId: workspaceId,
          entryKey: source.teamSourceEntryKey,
        },
        ConditionExpression:
          '#entryType = :teamEntryType AND attribute_not_exists(archivedAt)',
        ExpressionAttributeNames: { '#entryType': 'entryType' },
        ExpressionAttributeValues: { ':teamEntryType': 'team' },
      },
    },
    {
      ConditionCheck: {
        TableName: tableName,
        Key: {
          directoryId: workspaceId,
          entryKey: source.projectSourceEntryKey,
        },
        ConditionExpression:
          '#entryType = :projectEntryType AND attribute_not_exists(archivedAt)',
        ExpressionAttributeNames: { '#entryType': 'entryType' },
        ExpressionAttributeValues: { ':projectEntryType': 'project' },
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: createWebhookTeamGrantItem({
          workspaceId,
          teamId: source.teamId,
          projectId,
          memberKey,
          teamSourceEntryKey: source.teamSourceEntryKey,
          projectSourceEntryKey: source.projectSourceEntryKey,
        }),
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: createWebhookGrantCleanupItem({
          workspaceId,
          teamId: source.teamId,
          projectId,
          memberKey,
        }),
      },
    },
  ]
}

function compareProjectMemberItems(first: ProjectMemberItem, second: ProjectMemberItem) {
  const roleDelta = projectRoleWeights[second.role] - projectRoleWeights[first.role]

  if (roleDelta !== 0) {
    return roleDelta
  }

  return (first.name ?? first.email ?? first.memberKey).localeCompare(
    second.name ?? second.email ?? second.memberKey,
    'ja',
  )
}

function localizedName(item: ProjectDirectoryTeamItem | ProjectDirectoryProjectItem, locale: Locale) {
  return locale === 'en' ? item.nameEn || item.nameJa : item.nameJa || item.nameEn
}

function isActiveDirectoryItem(item: { archivedAt?: string }) {
  return item.archivedAt === undefined
}

function isWorkspaceBootstrapItem(value: unknown, directoryId: string) {
  if (
    !isRecord(value) ||
    value.directoryId !== directoryId ||
    value.workspaceId !== directoryId ||
    typeof value.entryKey !== 'string'
  ) {
    return false
  }

  if (value.entryType === 'workspace-metadata') {
    return value.entryKey === 'WORKSPACE#METADATA'
  }

  if (value.entryType === 'workspace-member') {
    return (
      typeof value.memberKey === 'string' &&
      typeof value.email === 'string' &&
      value.email === value.memberKey &&
      typeof value.username === 'string' &&
      value.role === 'owner' &&
      value.entryKey === `WORKSPACE_MEMBER#${value.memberKey}`
    )
  }

  if (value.entryType === 'email-alias') {
    return (
      typeof value.memberKey === 'string' &&
      typeof value.email === 'string' &&
      value.email === value.memberKey &&
      typeof value.username === 'string' &&
      value.entryKey === `EMAIL_ALIAS#${value.email}`
    )
  }

  return false
}

function isProjectDirectoryItem(value: unknown, directoryId: string): value is ProjectDirectoryItem {
  if (!isRecord(value)) {
    return false
  }

  if (
    value.directoryId !== directoryId ||
    typeof value.entryKey !== 'string' ||
    (
      value.entryType !== 'team' &&
      value.entryType !== 'project' &&
      value.entryType !== 'project-member'
    )
  ) {
    return false
  }

  if (value.entryType === 'project-member') {
    return (
      typeof value.projectId === 'string' &&
      typeof value.memberKey === 'string' &&
      (value.email === undefined || typeof value.email === 'string') &&
      (value.name === undefined || typeof value.name === 'string') &&
      isProjectRole(value.role) &&
      typeof value.createdAt === 'string' &&
      typeof value.updatedAt === 'string' &&
      (value.archivedAt === undefined || typeof value.archivedAt === 'string')
    )
  }

  if (
    typeof value.teamId !== 'string' ||
    typeof value.teamSortOrder !== 'number' ||
    typeof value.nameJa !== 'string' ||
    typeof value.nameEn !== 'string' ||
    (value.archivedAt !== undefined && typeof value.archivedAt !== 'string') ||
    (value.displayOrder !== undefined && !Number.isSafeInteger(value.displayOrder)) ||
    (value.nameRevision !== undefined &&
      !(Number.isSafeInteger(value.nameRevision) && Number(value.nameRevision) >= 0)) ||
    (value.creatorUserId !== undefined && typeof value.creatorUserId !== 'string') ||
    (value.lifecycleRevision !== undefined &&
      !(Number.isSafeInteger(value.lifecycleRevision) && Number(value.lifecycleRevision) >= 0)) ||
    (value.restoreReceipt !== undefined && !isDirectoryRestoreReceipt(value.restoreReceipt))
  ) {
    return false
  }

  if (value.entryType === 'team') {
    return (value.expanded === undefined || typeof value.expanded === 'boolean') &&
      (value.description === undefined || typeof value.description === 'string') &&
      (value.leaderMemberKey === undefined || typeof value.leaderMemberKey === 'string') &&
      (value.profileRevision === undefined ||
        (Number.isSafeInteger(value.profileRevision) && Number(value.profileRevision) >= 0)) &&
      (value.profileRequestKey === undefined || typeof value.profileRequestKey === 'string')
  }

  return (
    typeof value.projectId === 'string' &&
    typeof value.projectSortOrder === 'number' &&
    isProjectTone(value.tone) &&
    (
      value.lifecycleState === undefined ||
      (isProjectLifecycleState(value.lifecycleState) && value.lifecycleState !== 'archived')
    ) &&
    (value.charter === undefined || isStoredProjectCharter(value.charter)) &&
    (
      value.charterRevision === undefined ||
      (Number.isSafeInteger(value.charterRevision) &&
        typeof value.charterRevision === 'number' &&
        value.charterRevision >= 0)
    ) &&
    (value.charterUpdatedAt === undefined || typeof value.charterUpdatedAt === 'string')
  )
}

function isProjectRole(value: unknown): value is ProjectRole {
  return value === 'manager' || value === 'member' || value === 'viewer'
}

function isProjectTone(value: unknown): value is ProjectTone {
  return value === 'blue' || value === 'purple' || value === 'green' || value === 'yellow'
}

/** Control characters a Team description may not contain; line breaks and tabs are allowed. */
const DIRECTORY_TEAM_DESCRIPTION_CONTROL_CHARACTER = /[^\P{Cc}\n\t]/u

/**
 * Reads and validates the body of a Team profile update.
 *
 * @param input - Untrusted request body.
 * @returns The trimmed description and leader, each undefined when cleared.
 */
function readDirectoryTeamProfile(input: unknown) {
  if (!isRecord(input) || typeof input.description !== 'string') {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'description must be a string.')
  }
  const normalized = input.description.replace(/\r\n?/g, '\n')
  // Checked before trimming, which would otherwise drop a leading or trailing control character.
  const hasControlCharacter = DIRECTORY_TEAM_DESCRIPTION_CONTROL_CHARACTER.test(normalized)
  const description = normalized.trim()
  if (description.length > DIRECTORY_TEAM_DESCRIPTION_MAX_LENGTH || hasControlCharacter) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      `description must be ${DIRECTORY_TEAM_DESCRIPTION_MAX_LENGTH} characters or fewer without control characters other than line breaks and tabs.`,
    )
  }
  if (input.leaderMemberKey !== null && typeof input.leaderMemberKey !== 'string') {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'leaderMemberKey must be a string or null.')
  }
  const leaderMemberKey = input.leaderMemberKey === null
    ? undefined
    : normalizeProjectMemberKey(input.leaderMemberKey)
  const expectedProfileRevision = input.expectedProfileRevision
  if (
    typeof expectedProfileRevision !== 'number' ||
    !Number.isSafeInteger(expectedProfileRevision) ||
    expectedProfileRevision < 0
  ) {
    throw new ProjectDataError(
      400,
      'InvalidProjectWrite',
      'expectedProfileRevision must be a non-negative integer.',
    )
  }

  return {
    description: description === '' ? undefined : description,
    leaderMemberKey,
    expectedProfileRevision,
  }
}

/** Control characters a Team or Project name may not contain, such as line breaks and NUL. */
const DIRECTORY_DISPLAY_NAME_CONTROL_CHARACTER = /\p{Cc}/u

/**
 * Reads and validates localized names from a Team or Project create or rename request.
 *
 * Creating, renaming, and applying a Project template share the same limits, so a name that a
 * rename would refuse can never be stored by a creation.
 *
 * @param input - Request containing either a shared name or localized names.
 * @returns Normalized Japanese and English names.
 */
export function readLocalizedNames(input: CreateTeamRequestBody | CreateProjectRequestBody) {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const nameJa = typeof input.nameJa === 'string' ? input.nameJa.trim() : ''
  const nameEn = typeof input.nameEn === 'string' ? input.nameEn.trim() : ''
  const primaryName = nameJa || name || nameEn

  if (!primaryName) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Name is required.')
  }

  const names = {
    nameJa: primaryName,
    nameEn: nameEn || name || primaryName,
  }

  for (const value of [name, names.nameJa, names.nameEn]) {
    if (value.length > DIRECTORY_DISPLAY_NAME_MAX_LENGTH) {
      throw new ProjectDataError(
        400,
        'InvalidProjectWrite',
        `Name must be at most ${DIRECTORY_DISPLAY_NAME_MAX_LENGTH} characters.`,
      )
    }
    if (DIRECTORY_DISPLAY_NAME_CONTROL_CHARACTER.test(value)) {
      throw new ProjectDataError(
        400,
        'InvalidProjectWrite',
        'Name must not contain line breaks or other control characters.',
      )
    }
  }

  return names
}

function readProjectTone(value: unknown): ProjectTone {
  if (value === undefined) {
    return 'blue'
  }

  if (!isProjectTone(value)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Project tone is invalid.')
  }

  return value
}

function readProjectRole(value: unknown): ProjectRole {
  if (!isProjectRole(value)) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Project role is invalid.')
  }

  return value
}

function readProjectMemberEmail(value: unknown, fallbackMemberKey: string) {
  if (value === undefined) {
    return fallbackMemberKey
  }

  if (typeof value !== 'string' || !value.trim()) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Project member email is required.')
  }

  return normalizeProjectMemberKey(value)
}

function readOptionalProjectMemberName(value: unknown) {
  if (value === undefined) {
    return undefined
  }

  if (typeof value !== 'string') {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Project member name is invalid.')
  }

  const name = value.trim()

  return name || undefined
}

/**
 * Normalizes a Project member key for stable identity comparisons and storage keys.
 *
 * @param value - Untrusted member identifier.
 * @returns A trimmed lowercase member key.
 */
export function normalizeProjectMemberKey(value: string) {
  const memberKey = value.trim().toLowerCase()

  if (!memberKey) {
    throw new ProjectDataError(400, 'InvalidProjectWrite', 'Project member key is required.')
  }

  return memberKey
}

/**
 * Validates an optional deterministic Project identifier.
 *
 * @param value - Untrusted identifier value.
 * @returns The validated identifier, or undefined when omitted.
 */
function readIdempotencyResourceId(value: unknown): string | undefined {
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

/** Longest Team or Project identifier a reorder request may name. */
const DIRECTORY_ORDER_ID_MAX_LENGTH = 256

/**
 * Resolves the display position of a Team or Project row.
 *
 * @param item - Team or Project row.
 * @returns The reorder position, or the creation position when the row was never reordered.
 */
function resolveDirectoryDisplayOrder(item: ProjectDirectoryTeamItem | ProjectDirectoryProjectItem) {
  if (item.displayOrder !== undefined) return item.displayOrder
  return item.entryType === 'team' ? item.teamSortOrder : item.projectSortOrder
}

/**
 * Sorts Team or Project rows by display position, keeping storage order between equal positions.
 *
 * @param items - Rows in storage order.
 * @returns A sorted copy.
 */
function sortDirectoryItemsForDisplay<
  T extends ProjectDirectoryTeamItem | ProjectDirectoryProjectItem,
>(items: readonly T[]): T[] {
  return [...items].sort((first, second) =>
    resolveDirectoryDisplayOrder(first) - resolveDirectoryDisplayOrder(second)
  )
}

/**
 * Turns the positions rows hold now into strictly increasing positions for a new order.
 *
 * @param currentPositions - Display positions of the rows being reordered.
 * @returns The same positions in ascending order, raised where two would be equal.
 */
function createReorderedDisplayPositions(currentPositions: readonly number[]) {
  const positions = [...currentPositions].sort((first, second) => first - second)
  let previous: number | undefined

  return positions.map((position) => {
    const next = previous === undefined || position > previous ? position : previous + 1
    previous = next
    return next
  })
}

/** Row condition built by `createActiveTeamRowCondition` or `createActiveProjectRowCondition`. */
type DirectoryRowCondition = {
  /** Condition that the row is still the named active row. */
  ConditionExpression: string
  /** Attribute names used by the condition. */
  ExpressionAttributeNames: Record<string, string>
  /** Attribute values used by the condition. */
  ExpressionAttributeValues: Record<string, unknown>
}

/**
 * Extends a row condition so the names, the rename count, and a Project's color still hold the
 * values read.
 *
 * @param condition - Active-row condition.
 * @param row - Row as read before the rename.
 * @returns The condition with compare-and-swap clauses added.
 */
function withReadNamesCondition(
  condition: DirectoryRowCondition,
  row: ProjectDirectoryTeamItem | ProjectDirectoryProjectItem,
): DirectoryRowCondition {
  const clauses = [
    '#nameJa = :readNameJa',
    '#nameEn = :readNameEn',
    row.nameRevision === undefined
      ? 'attribute_not_exists(#nameRevision)'
      : '#nameRevision = :readNameRevision',
  ]
  const names: Record<string, string> = {
    '#nameJa': 'nameJa',
    '#nameEn': 'nameEn',
    '#nameRevision': 'nameRevision',
  }
  const values: Record<string, unknown> = {
    ':readNameJa': row.nameJa,
    ':readNameEn': row.nameEn,
    ...(row.nameRevision === undefined ? {} : { ':readNameRevision': row.nameRevision }),
  }

  if (row.entryType === 'project') {
    names['#tone'] = 'tone'
    if (row.tone === undefined) {
      clauses.push('attribute_not_exists(#tone)')
    } else {
      clauses.push('#tone = :readTone')
      values[':readTone'] = row.tone
    }
  }

  return {
    ConditionExpression: [condition.ConditionExpression, ...clauses].join(' AND '),
    ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, ...names },
    ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ...values },
  }
}

/**
 * Builds the writes of a reorder. Every row is guarded by the position read with it, so two
 * concurrent reorders cannot interleave into a mixed order: the later one fails as a conflict.
 *
 * @param tableName - Directory table name.
 * @param directoryId - Workspace directory identifier.
 * @param rows - Rows in the requested order.
 * @param positions - Positions to assign, in the same order.
 * @param conditionFor - Builds the active-row condition of one row.
 * @returns Transaction items, and whether any row moves.
 */
function createDisplayOrderTransactItems<
  T extends ProjectDirectoryTeamItem | ProjectDirectoryProjectItem,
>(
  tableName: string,
  directoryId: string,
  rows: readonly T[],
  positions: readonly number[],
  conditionFor: (row: T) => DirectoryRowCondition,
) {
  let changed = false
  const items = rows.map((row, index) => {
    const position = positions[index] ?? resolveDirectoryDisplayOrder(row)
    const condition = conditionFor(row)
    const guarded = {
      TableName: tableName,
      Key: { directoryId, entryKey: row.entryKey },
      ConditionExpression: `${condition.ConditionExpression} AND ${
        row.displayOrder === undefined
          ? 'attribute_not_exists(#displayOrder)'
          : '#displayOrder = :readDisplayOrder'
      }`,
      ExpressionAttributeNames: { ...condition.ExpressionAttributeNames, '#displayOrder': 'displayOrder' },
    }
    const readValues = row.displayOrder === undefined
      ? condition.ExpressionAttributeValues
      : { ...condition.ExpressionAttributeValues, ':readDisplayOrder': row.displayOrder }

    if (row.displayOrder === position) {
      return { ConditionCheck: { ...guarded, ExpressionAttributeValues: readValues } }
    }

    changed = true
    return {
      Update: {
        ...guarded,
        UpdateExpression: 'SET #displayOrder = :displayOrder',
        ExpressionAttributeValues: { ...readValues, ':displayOrder': position },
      },
    }
  })

  return { changed, items }
}

/**
 * Reorders rows to match a requested ID list that must name every row exactly once.
 *
 * @param items - Rows in their current display order.
 * @param currentIds - Identifier of each row, in the same order.
 * @param requestedIds - Validated identifiers in the requested order.
 * @returns The rows in the requested order.
 */
function orderDirectoryItems<T>(
  items: readonly T[],
  currentIds: readonly string[],
  requestedIds: readonly string[],
): T[] {
  const itemById = new Map(currentIds.map((id, index) => [id, items[index]]))
  const ordered = requestedIds.flatMap((id) => {
    const item = itemById.get(id)
    return item === undefined ? [] : [item]
  })

  if (requestedIds.length !== currentIds.length || ordered.length !== currentIds.length) {
    throw new ProjectDataError(
      409,
      'DirectoryOrderConflict',
      'The list changed. Reload and try again.',
    )
  }

  return ordered
}

/**
 * Reads the complete ID list of a reorder request.
 *
 * @param input - Untrusted request body.
 * @param field - Field that holds the list.
 * @returns Distinct identifiers in the requested order.
 */
function readDirectoryOrderIds(input: unknown, field: 'teamIds' | 'projectIds') {
  const value = isRecord(input) ? input[field] : undefined

  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > DIRECTORY_REORDER_MAX_ITEMS
  ) {
    throw new ProjectDataError(
      400,
      'InvalidDirectoryOrder',
      `${field} must list between 1 and ${DIRECTORY_REORDER_MAX_ITEMS} identifiers.`,
    )
  }

  const ids = value.filter((id): id is string =>
    typeof id === 'string' && id.length > 0 && id.length <= DIRECTORY_ORDER_ID_MAX_LENGTH
  )

  if (ids.length !== value.length || new Set(ids).size !== ids.length) {
    throw new ProjectDataError(
      400,
      'InvalidDirectoryOrder',
      `${field} must list distinct identifiers.`,
    )
  }

  return ids
}

/**
 * Reads the Japanese and English names of a rename request.
 *
 * @param input - Untrusted request body.
 * @returns Trimmed names; an empty English name reuses the Japanese one.
 */
function readDirectoryDisplayNames(input: unknown) {
  return readLocalizedNames(isRecord(input) ? input : {})
}

/**
 * Builds the condition that a row is still the named active Team.
 *
 * @param teamId - Team identifier.
 * @returns Condition expression parts for an Update.
 */
function createActiveTeamRowCondition(teamId: string) {
  const values: Record<string, unknown> = { ':entryType': 'team', ':teamId': teamId }
  return {
    ConditionExpression:
      '#entryType = :entryType AND #teamId = :teamId AND attribute_not_exists(#archivedAt)',
    ExpressionAttributeNames: {
      '#archivedAt': 'archivedAt',
      '#entryType': 'entryType',
      '#teamId': 'teamId',
    },
    ExpressionAttributeValues: values,
  }
}

/**
 * Builds the condition that a row is still the named active Project of the Team.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @returns Condition expression parts for an Update.
 */
function createActiveProjectRowCondition(teamId: string, projectId: string) {
  const values: Record<string, unknown> = {
    ':entryType': 'project',
    ':projectId': projectId,
    ':teamId': teamId,
  }
  return {
    ConditionExpression:
      '#entryType = :entryType AND #teamId = :teamId AND #projectId = :projectId AND ' +
      'attribute_not_exists(#archivedAt)',
    ExpressionAttributeNames: {
      '#archivedAt': 'archivedAt',
      '#entryType': 'entryType',
      '#projectId': 'projectId',
      '#teamId': 'teamId',
    },
    ExpressionAttributeValues: values,
  }
}

function createTeamEntryKey(teamSortOrder: number, teamId: string) {
  return `${padSortOrder(teamSortOrder)}#000000#TEAM#${teamId}`
}

function createProjectEntryKey(
  teamSortOrder: number,
  projectSortOrder: number,
  projectId: string,
) {
  return `${padSortOrder(teamSortOrder)}#${padSortOrder(projectSortOrder)}#PROJECT#${projectId}`
}

function createProjectMemberEntryKey(projectId: string, memberKey: string) {
  return `PROJECT_MEMBER#${projectId}#${memberKey}`
}

function padSortOrder(value: number) {
  return String(value).padStart(6, '0')
}

/**
 * Tells whether a stored value is a restore receipt.
 *
 * @param value - Stored attribute value.
 * @returns Whether it holds the key hash and request fingerprint.
 */
function isDirectoryRestoreReceipt(value: unknown): value is DirectoryRestoreReceipt {
  return isRecord(value) &&
    typeof value.idempotencyKeyHash === 'string' &&
    typeof value.requestFingerprint === 'string'
}

/**
 * Tells whether a restore request repeats the restore recorded on a row.
 *
 * A retry after a lost response carries the same `Idempotency-Key`, so it finds the receipt the
 * committed restore stored and is answered as that success instead of a conflict.
 *
 * @param row - Team or Project row the request restores.
 * @param auditContext - Audit context of the request, which carries the key hash.
 * @returns Whether the request is a replay of the recorded restore.
 * @throws ProjectDataError 409 when the key was used for a different request.
 */
function isRestoreReplay(
  row: { restoreReceipt?: DirectoryRestoreReceipt },
  auditContext: MutationAuditContext | undefined,
) {
  if (!auditContext || row.restoreReceipt?.idempotencyKeyHash !== auditContext.idempotencyKeyHash) {
    return false
  }
  if (row.restoreReceipt.requestFingerprint !== auditContext.requestFingerprint) {
    throw new ProjectDataError(
      409,
      'IdempotencyKeyConflict',
      'The Idempotency-Key was already used for a different request.',
    )
  }
  return true
}

/**
 * Builds the update parts that record the receipt of a restore on its row.
 *
 * @param auditContext - Audit context of the restore request.
 * @returns The SET clause and its values, or nothing without an audit context.
 */
function createRestoreReceiptUpdate(auditContext: MutationAuditContext | undefined) {
  if (!auditContext) return { set: '', values: {} }
  const receipt: DirectoryRestoreReceipt = {
    idempotencyKeyHash: auditContext.idempotencyKeyHash,
    requestFingerprint: auditContext.requestFingerprint,
  }
  return { set: 'SET restoreReceipt = :restoreReceipt ', values: { ':restoreReceipt': receipt } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getDynamoDbEndpoint() {
  return loadServerConfig().dynamoDbEndpoint
}

function getEnv(name: string) {
  return loadServerConfig().environment[name]
}
