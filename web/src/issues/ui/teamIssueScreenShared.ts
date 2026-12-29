import type {
  CustomerImpactSignal,
  WorkItemTriageContextSnapshot,
  PlanningSnapshot,
  WorkItemScheduleCalendarPolicy,
  ResolvedWorkItemConfiguration,
  TeamWorkItemHierarchyNode,
  WorkItemRelation,
  WorkItemDependencyEndpoint,
  WorkItemScheduleDependency,
  WorkItemScheduleDependencyPatch,
  WorkItemTypeChangePreview,
  WorkItemScheduleChangePreview,
  WorkItemScheduleOperation,
} from '@mukuroji/contracts'
import { type ReactNode } from 'react'
import { type FileArtifactsController } from '../../files/mutations/useFileArtifacts'
import { type Locale } from '../../shared/i18n/i18n'
import { type CreateTeamIssueInput, type TeamIssue, type UpdateTeamIssueInput } from '../api'
import { type IssueCollaborationController } from '../mutations/useIssueCollaboration'
import { type IssueCollaborationRoute } from '../model/collaborationTabs'
import { type CancelledTeamIssueUpdate } from '../model/teamIssueUpdateOutcome'
import { type ProjectDirectoryTeam, type ProjectMember } from '../../projects/api'
import type { WorkspaceMember } from '../../workspace/api'
import { type WorkItemDependencyCreateDraft } from '../../work-items/model/workItemDependencies'
import { type WorkItemRelationEditorInput } from '../../work-items/ui/WorkItemRelationsEditor'
import type { TaskActionContextMenuAnchorPoint } from '../../task-views/model/taskActionContextMenu'

/** Stable empty Workspace member list used before the member query resolves. */
export const emptyWorkspaceMembers: WorkspaceMember[] = []

/**
 * TeamIssueScreen で切り替える Issue 表示モードです。
 */
export type IssueViewMode = 'table' | 'board' | 'gantt' | 'calendar'

/** DOM ID of the panel that hosts the Team Work Item table or board. */
export const issueViewPanelId = 'team-issue-view-panel'

/**
 * Opens the canonical action menu for one Team Issue row or card.
 *
 * @param issue - Team Issue represented by the triggering row or card.
 * @param anchorPoint - Viewport coordinates used to anchor the menu.
 * @param returnFocusElement - Trigger element that regains focus after dismissal.
 * @returns Nothing.
 */
export type TeamIssueActionMenuOpenHandler = (
  issue: TeamIssue,
  anchorPoint: TaskActionContextMenuAnchorPoint,
  returnFocusElement: HTMLElement,
) => void

/**
 * Evaluates whether the current user may manage one dependency endpoint.
 *
 * @param endpoint - Canonical dependency endpoint under evaluation.
 * @returns Whether the current user may manage the endpoint.
 */
export type CanManageWorkItemDependencyEndpoint = (endpoint: WorkItemDependencyEndpoint) => boolean

/** Persisted Team Create outcome returned by the route-level mutation. */
type CreatedTeamIssueMutation = {
  /** Canonical Work Item created by persistence. */
  issue: TeamIssue
  /** Application-relative route opened after creation, including retained view state. */
  navigationPath: string
}

/** Local state used to review a Team Issue Work Item Type change. */
export type TeamIssueTypeChangeState = {
  /** Field IDs whose removal has been acknowledged by the operator. */
  acknowledgedLostCustomFieldIds: string[]
  /** Exact Issue revision and Project selection represented by this preview. */
  identity: string
  /** Whether the latest preview request is in flight. */
  isPreviewing: boolean
  /** Server-authoritative preview result. */
  preview?: WorkItemTypeChangePreview
  /** Replacement status selected for an invalid current status. */
  replacementWorkflowStatusId?: string
  /** Error from the latest preview request. */
  errorMessage?: string
  /** Type currently being reviewed. */
  targetWorkItemTypeId: string
}

/** Where a hierarchy move places a Work Item. */
export type TeamIssueHierarchyPlacement = {
  /** Parent after the move; `null` makes the Work Item top-level. */
  parentWorkItemId: string | null
  /** Sibling order rank after the move. */
  hierarchyRank: string
}

/** Team Work Item hierarchy the table shows as an outline. */
export type TeamIssueOutlineSource = {
  /**
   * Hierarchy nodes in outline order; absent until the first read succeeds.
   *
   * A failed re-read keeps the nodes read before it, so they can come with `errorMessage`.
   */
  nodes?: readonly TeamWorkItemHierarchyNode[]
  /**
   * Message shown above the table when the hierarchy could not be read.
   *
   * With `nodes` the outline stays and the message explains it may be out of date; without them
   * the table is shown flat.
   */
  errorMessage?: string
  /** Whether the first read is in flight with no hierarchy yet; the table is shown flat meanwhile. */
  isLoading?: boolean
  /** Reads the hierarchy again after a failed read. */
  onRetry?: () => void
  /** Whether a retried read is in flight; the retry button ignores clicks meanwhile. */
  isRetrying?: boolean
  /**
   * Saves a planned hierarchy move and refreshes the hierarchy.
   *
   * Absent when the viewer cannot change the hierarchy.
   */
  onMove?: (issueId: string, placement: TeamIssueHierarchyPlacement) => Promise<void>
}

/**
 * チーム所有 Issue 画面を描画する props です。
 */
export type TeamIssueScreenProps = {
  /** Whether the saved Workspace AI policy permits the Summary workflow. */
  aiAssistanceEnabled?: boolean
  /** Whether the saved Workspace AI policy permits the Planning workflow. */
  aiPlanningAssistanceEnabled?: boolean
  /** Whether the deployment serves Software factory: agent handoff, Agent Run history, and report chips. */
  softwareFactoryEnabled?: boolean
  /** Saved task view active when canonical Team actions are invoked. */
  activeTaskViewId?: string
  /** Checks whether one visible Team Issue belongs to a server-authorized write scope. */
  canMutateIssue?: (issue: TeamIssue) => boolean
  /** Whether the current viewer may create an unassigned Work Item in the Team scope. */
  canCreateUnassignedIssue?: boolean
  /** Project destinations where the current viewer may create a Team Issue. */
  createIssueProjects?: ProjectDirectoryTeam['projects'][number][]
  /**
   * Related Documents を取得する access token です。
   */
  accessToken?: string
  /**
   * 表示 locale です。
   */
  locale: Locale
  /**
   * 表示中のチーム ID です。
   */
  teamId: string
  /**
   * サイドバーとプロジェクト selector に表示するチーム一覧です。
   */
  teams: ProjectDirectoryTeam[]
  /**
   * 表示中のチーム名です。
   */
  teamName?: string
  /**
   * Issue 一覧です。
   */
  issues?: TeamIssue[]
  /**
   * Team / Workspace から解決した workflow と custom field configuration です。
   */
  resolvedConfiguration?: ResolvedWorkItemConfiguration
  /**
   * 選択中 Work Item から見た relation 一覧です。
   */
  relations?: readonly WorkItemRelation[]
  /** Authoritative Planning snapshot used by every canonical dependency surface. */
  planningSnapshot?: PlanningSnapshot
  /**
   * Workspace working calendar: new Work Items keep it and the Gantt shades its days off. The
   * default calendar is used and nothing is shaded when it is omitted.
   */
  workingCalendar?: WorkItemScheduleCalendarPolicy
  /** Shown when the Workspace working calendar could not be read, so the default is in use. */
  workingCalendarErrorMessage?: string
  /** Reads the Workspace working calendar again after a failure. */
  onRetryWorkingCalendar?: () => void
  /** Whether canonical Planning dependency data is loading. */
  isPlanningLoading?: boolean
  /** Planning dependency load error shown without hiding Team Issues. */
  planningErrorMessage?: string
  /** Retries the canonical Planning dependency query. */
  onRetryPlanning?: () => void
  /** Determines whether the current user may manage one canonical dependency endpoint. */
  canManageDependencyEndpoint?: CanManageWorkItemDependencyEndpoint
  /**
   * Determines whether the current user manages the Team or Project of one Work Item, which lets
   * them correct its actual dates and complete it past an unmet completion Gate.
   */
  canCorrectActualDates?: (issue: TeamIssue) => boolean
  /** Customer Requests aggregated onto the open Work Item, when its detail has them. */
  customerImpact?: CustomerImpactSignal
  /** Whether the viewer may open Team Triage, and so see where a Work Item came from there. */
  canAccessTriage?: boolean
  /** Context retained from Triage entries merged into the selected Work Item. */
  triageContextSnapshots?: readonly WorkItemTriageContextSnapshot[]
  /** Creates a canonical Work Item schedule dependency. */
  onCreateScheduleDependency?: (input: WorkItemDependencyCreateDraft) => void | Promise<void>
  /** Deletes a canonical Work Item schedule dependency. */
  onDeleteScheduleDependency?: (dependency: WorkItemScheduleDependency) => void | Promise<void>
  /** Updates a canonical Work Item schedule dependency. */
  onUpdateScheduleDependency?: (
    dependency: WorkItemScheduleDependency,
    patch: WorkItemScheduleDependencyPatch,
  ) => void | Promise<void>
  /**
   * 選択中 Issue の comment thread、watcher、presence です。
   */
  collaboration?: IssueCollaborationController
  /**
   * 選択中 Work Item の file/version/annotation/approval controller です。
   */
  artifacts?: FileArtifactsController
  /**
   * mention 候補と actor 表示に使う Workspace member 一覧です。
   */
  workspaceMembers?: WorkspaceMember[]
  /**
   * 現在の Workspace member key です。
   */
  currentWorkspaceMemberKey?: string
  /**
   * External link read API の Bearer token です。
   */
  externalLinksAccessToken?: string
  /**
   * External link の作成、更新、解除が許可されているかどうかです。
   */
  canManageExternalLinks?: boolean
  /**
   * notification deep link から focus する comment ID です。
   */
  focusedCommentId?: string
  /**
   * notification deep link の reply が属する root comment ID です。
   */
  focusedRootCommentId?: string
  /** Route-owned collaboration section and deep-link state. */
  collaborationRoute?: IssueCollaborationRoute
  /** Reports an authenticated AI API failure to the route-level session guard. */
  onAuthenticatedApiError?: (error: unknown) => void
  /** Reports retained comment input with the Team-local Issue owner to the navigation guard. */
  onCommentDraftDirtyChange?: (isDirty: boolean, issueId?: string) => void
  /** Reports whether the create form holds typed text, so the page can ask before leaving it. */
  onCreateDraftDirtyChange?: (isDirty: boolean) => void
  /**
   * Shown when there is no Work Item and no create form to show. The page passes what its route
   * does then, such as leaving for the Team's tasks screen; nothing is shown by default.
   */
  emptyContent?: ReactNode
  /** Confirms a destructive Issue selection before action focus or ownership changes. */
  onBeforeSelectIssue?: (issueId: string) => boolean
  /**
   * タスク担当者として選択できる project member 一覧です。
   */
  assigneeOptions?: ProjectMember[]
  /**
   * ログインユーザーのアバター頭文字です。
   */
  userInitial: string
  /**
   * 認証または API 確認中の loading 表示に切り替えるかどうかです。
   */
  isLoading?: boolean
  /**
   * Issue 一覧の取得失敗時に表示するエラーメッセージです。
   */
  issueErrorMessage?: string
  /**
   * Issue 詳細の取得失敗時に表示するエラーメッセージです。
   */
  detailErrorMessage?: string
  /** Reads the Work Item list and the open Work Item again after either read failed. */
  onRetryIssues?: () => void
  /**
   * Work Item configuration の取得失敗時に表示するエラーメッセージです。
   */
  configurationErrorMessage?: string
  /**
   * Message shown when the scopes the viewer may write to could not be read, so creating and
   * editing are held back until a retry.
   */
  writeAccessErrorMessage?: string
  /**
   * Why the create form cannot be drawn once the viewer's writable scopes are read, such as
   * holding no scope in this Team where a Work Item may be created; nothing while it can be.
   */
  createUnavailableMessage?: string
  /**
   * Reads the writable scopes again after they failed to load.
   */
  onRetryWriteAccess?: () => void
  /**
   * Relation 候補の取得中かどうかです。
   */
  isRelationsLoading?: boolean
  /**
   * 初期表示時に Issue 作成フォームを開くかどうかです。
   */
  defaultCreateIssueOpen?: boolean
  /** Values the create form opened by `defaultCreateIssueOpen` starts with, such as a plan's Project and dates. */
  defaultCreateValues?: TeamIssueCreateValues
  /**
   * 現在選択中の Issue ID です。
   */
  selectedIssueId?: string
  /** Link back to the list, shown in the header of a Work Item page. */
  listBackLink?: ReactNode
  /**
   * Link shown in place of {@link listBackLink} while the create form is open on the page: it
   * leaves the Work Item for the create form alone, so the text being written stays.
   */
  createBackLink?: ReactNode
  /**
   * Issue を選択したときの callback です。
   */
  onSelectIssue?: (issueId: string) => void
  /**
   * Issue 作成時の callback です。
   */
  onCreateIssue?: (input: CreateTeamIssueInput) => Promise<CreatedTeamIssueMutation | void>
  /**
   * Updates a Work Item; resolves with the cancelled outcome when the person declines.
   */
  onUpdateIssue?: (
    issueId: string,
    input: UpdateTeamIssueInput,
  ) => Promise<TeamIssue | CancelledTeamIssueUpdate | void>
  /**
   * 選択中 Work Item へ relation を追加する callback です。
   */
  onAddRelation?: (issueId: string, input: WorkItemRelationEditorInput) => Promise<void>
  /**
   * 選択中 Work Item の relation を解除する callback です。
   */
  onDeleteRelation?: (issueId: string, relation: WorkItemRelation) => Promise<void>
  /**
   * Archives (true) or restores (false) one Work Item from the detail pane.
   */
  onArchiveIssue?: (issue: TeamIssue, archived: boolean) => Promise<void>
  /**
   * Previews a change of the open Work Item's whole schedule against its current revision. With
   * `onConfirmScheduleChange`, the Work Item page offers its schedule editor.
   */
  onPreviewScheduleChange?: (
    issue: TeamIssue,
    operation: WorkItemScheduleOperation,
  ) => Promise<WorkItemScheduleChangePreview>
  /** Persists a previewed schedule change and every dependency ripple it showed. */
  onConfirmScheduleChange?: (
    issue: TeamIssue,
    operation: WorkItemScheduleOperation,
    preview: WorkItemScheduleChangePreview,
  ) => Promise<TeamIssue>
}

/** Values a create form starts with when another screen opens it. */
export type TeamIssueCreateValues = {
  /** Project the new Work Item starts in. */
  projectId?: string
  /** Start date, making the new Work Item a date range. */
  startDate?: string
  /** Due date, or the end of the range. */
  dueDate?: string
}
