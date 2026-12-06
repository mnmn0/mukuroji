import type {
  BulkOperation,
  BulkOperationPreview,
  BulkOperationRequest,
  CanonicalWorkItem,
  CreateWorkItemInput,
  CuratedContextSourceKind,
  ResolvedWorkItemConfiguration,
  TaskViewScope,
  WorkItemDependencyEndpoint,
  WorkItemRelation,
} from '@mukuroji/contracts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BlockerFunction } from 'react-router'
import { useBlocker, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { canManageWorkspaceStructure, canMutateWorkspaceContent } from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { resolveEnterpriseSessionErrorsAction } from '../../auth/enterpriseSessionErrors'
import { withHierarchyRevalidation } from '../../work-items/mutations/hierarchyRevalidation'
import { useTeamWorkItemHierarchies } from '../../work-items/queries/useTeamWorkItemHierarchies'
import { createWorkItemOutlineKey } from '../../work-items/model/workItemHierarchy'
import { useCollapsedWorkItemOutlineKeys } from '../../shared/lib/preferences/useCollapsedWorkItemOutlineKeys'
import { WorkItemOutlineNotice } from '../../work-items/ui/WorkItemOutlineNotice'
import type { TaskGanttOutline } from '../../tasks/ui/TaskGanttView'
import { clearAuthSession, getAuthSession, isSameAuthSessionToken } from '../../auth/session'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import {
  type FileArtifactScope,
  useFileArtifacts,
} from '../../files/mutations/useFileArtifacts'
import { useProjectDeliverables } from '../../files/queries/useProjectDeliverables'
import {
  createTranslator,
  getInitialLocale,
  type Locale,
} from '../../shared/i18n/i18n'
import {
  applyBulkOperation,
  previewBulkOperation,
  retryBulkOperation,
  undoBulkOperation,
} from '../../bulk-operations/api'
import { readWorkItemArchiveFailureMessageKey } from '../../bulk-operations/model/workItemArchive'
import { applyWorkItemArchive } from '../../bulk-operations/mutations/workItemArchive'
import { ArchivedWorkItemsPanelContainer } from '../../issues/ui/ArchivedWorkItemsPanelContainer'
import { useArchivedWorkItemsRefresh } from '../../issues/queries/useArchivedWorkItems'
import {
  getProjectUsers,
  isActiveProjectAssignmentCandidate,
  type ProjectMember,
  type ProjectMemberRole,
  type ProjectUser,
  type UpdateProjectMemberInput,
  removeProjectMember,
  updateProjectMember,
} from '../../projects/api'
import { useProjectDirectory } from '../../projects/queries/useProjectDirectory'
import {
  usePlanningProjectRoles,
  useProjectMembers,
  useProjectUsers,
} from '../../projects/queries/useProjectMembers'
import {
  createProjectCharterDraftStore,
  createProjectCharterPersonCandidates,
} from '../../projects/model/projectCharterView'
import { ProjectCharterSection } from '../../projects/ui/ProjectCharterSection'
import { ProjectRaidLogSection } from '../../projects/ui/ProjectRaidLogSection'
import { ProjectDecisionLogSection } from '../../projects/ui/ProjectDecisionLogSection'
import {
  TeamIssuesApiError,
  type TeamIssue,
  type UpdateTeamIssueInput,
  updateTeamIssue,
} from '../../issues/api'
import { usePlanningSnapshot } from '../../planning/queries/usePlanningSnapshot'
import {
  canManagePlanningScope,
  canManagePlanningWorkItemDependencyEndpoint,
  createPlanningAccessSnapshot,
} from '../../planning/model/permissions'
import {
  useProjectIssueLinkCandidates,
  useProjectIssues,
  useTeamIssueDetail,
  useTeamIssues,
} from '../../issues/queries/useWorkItems'
import { describeScopedWorkItemListError } from '../../issues/model/workItemListError'
import { useProjectCustomerImpact } from '../../customers/queries/useCustomers'
import { useIssueCollaboration } from '../../issues/mutations/useIssueCollaboration'
import {
  confirmParentCompletion,
  confirmParentCompletionInBrowser,
} from '../../issues/mutations/confirmParentCompletion'
import {
  CANCELLED_TEAM_ISSUE_UPDATE,
  type CancelledTeamIssueUpdate,
} from '../../issues/model/teamIssueUpdateOutcome'
import {
  applyIssueCollaborationTabToSearchParams,
  applyIssueCollaborationDecisionToSearchParams,
  applyIssueCollaborationSourceToSearchParams,
  issueCollaborationTargetSearchParams,
  resolveIssueCollaborationTab,
  type IssueCollaborationRoute,
  type IssueCollaborationTab,
} from '../../issues/model/collaborationTabs'
import { readIssueSourceKind } from '../../issues/model/contextSources'
import {
  createProjectIssuesPath,
} from '../../shared/routing/paths'
import { useReportWorkspaceSidebarRouteState } from '../../shared/ui/sidebar'
import {
  createProjectUsersPageKey,
  mergeProjectUsers,
  resolveCurrentUserProjectKey,
  resolveProjectTaskRouteContext,
} from '../../tasks/model/taskRoute'
import { createTaskScheduleMutationController } from '../../tasks/mutations/createTaskScheduleMutationController'
import { createTaskMutationController } from '../../tasks/mutations/createTaskMutationController'
import { applyTaskPatchOptimistically, type TaskCreateContext } from '../../tasks/model/taskView'
import {
  createTaskCalendarMonthWindow,
  createTaskGanttWindow,
  getCurrentTaskMonth,
  type TaskScheduleWindowLayout,
} from '../../tasks/model/taskScheduleWindow'
import { createWorkspaceTaskScheduleCalendarPolicy } from '../../tasks/model/taskSchedule'
import { useWorkCalendar } from '../../workspace/queries/useWorkCalendar'
import { TaskScreen } from '../../tasks/ui/TaskScreen'
import {
  createBuiltInTaskViewDefinition,
  filterTaskViewAudienceTeams,
  presentationSettingsToTaskViewDefinition,
  projectStateToTaskViewDefinition,
  taskViewDefinitionToPresentationSettings,
  taskViewDefinitionToProjectState,
} from '../../task-views/model/taskViewSurfaceState'
import { preserveTaskViewUrlState } from '../../task-views/model/taskViewUrlState'
import { useTaskViewController } from '../../task-views/mutations/useTaskViewController'
import { useEffectiveTaskViewLayoutMode } from '../../task-views/queries/useEffectiveTaskViewLayoutMode'
import { TaskViewToolbar } from '../../task-views/ui/TaskViewToolbar'
import {
  createTaskViewOption,
  formatTaskViewMigrationWarning,
} from '../../task-views/ui/taskViewToolbarAdapter'
import { canWriteTaskViewWorkItem } from '../../task-views/model/taskViewWorkItemPermission'
import type { WorkspaceMember } from '../../workspace/api'
import { useWorkspaceAccess } from '../../workspace/queries/useWorkspaceAccess'
import {
  useWorkspaceCalendarSettings,
  workspaceCalendarErrorMessageKey,
} from '../../workspace/queries/useWorkspaceCalendarSettings'
import {
  createWorkItemRelation,
  replaceWorkItemParent,
  deleteWorkItemRelation,
} from '../../work-items/api'
import {
  useTeamWorkItemConfigurations,
} from '../../work-items/queries/useWorkItemConfigurations'
import {
  readSelectedRelationGraphRevision,
  refreshRelationDetailAfterConflict,
  resolveWorkflowStatusDefinition,
  resolveWorkItemTypeWorkflowStatuses,
} from '../../work-items/model/workItemDisplay'
import type { WorkItemRelationEditorInput } from '../../work-items/ui/WorkItemRelationsEditor'
import type { WorkItemDependencyCreateDraft } from '../../work-items/model/workItemDependencies'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'
import { aiAssistanceUiEnabled } from '../../features/ai-assistance/model/aiAssistanceRollout'
import { taskDetailAiAssistanceRenderer } from '../../features/ai-assistance/ui'
import { WORK_ITEM_EFFORT_COLUMN_FIELDS, isWorkItemEffortColumnField } from '../../work-items/model/workItemEffort'
import type { TaskViewPresentationSettings } from '../../task-views/model/taskViewPresentation'

/** Aggregated resolved configuration result for every Team represented by a Project. */
type ProjectWorkItemConfigurationLoadResult = {
  /** Resolved Work Item configuration keyed by Team ID. */
  configurationsByTeam: Record<string, ResolvedWorkItemConfiguration>
  /** Session-policy-aware load errors retained for the route boundary. */
  errors: unknown[]
  /** Team IDs whose Work Item configuration could not be loaded. */
  failedTeamIds: string[]
}

const emptyProjectMembers: ProjectMember[] = []
const emptyProjectRoles: Readonly<Record<string, ProjectMemberRole>> = {}
const emptyProjectUsers: ProjectUser[] = []
const emptyTeamIssues: TeamIssue[] = []
const emptyWorkspaceMembers: WorkspaceMember[] = []
const emptyResolvedWorkItemConfigurations: Record<string, ResolvedWorkItemConfiguration> = {}
const emptyConfigurationTeamIds: string[] = []
const emptyProjectWorkItemConfigurationLoadResult: ProjectWorkItemConfigurationLoadResult = {
  configurationsByTeam: emptyResolvedWorkItemConfigurations,
  errors: [],
  failedTeamIds: emptyConfigurationTeamIds,
}
const ambiguousIssueSelectionLocationState = 'ambiguous-issue-selection'
const standardTaskViewFields = [
  'title',
  'status',
  'assignee',
  'dueDate',
  'actualStartDate',
  'actualEndDate',
  'startDelayDays',
  'completionDelayDays',
  'priority',
  'workItemType',
  'project',
  'team',
]
/** Columns that only the table shows, without filters, sorting, or grouping. */
const taskViewDisplayOnlyColumns = ['baselineEndDelayDays']

/**
 * Preserves the identity of a Work Item file scope until its route identifiers change.
 *
 * @param issueId - Selected Work Item identifier.
 * @param teamId - Team that owns the selected Work Item.
 * @returns A stable Work Item file scope, or undefined when the route is incomplete.
 */
function useWorkItemFileScope(issueId?: string, teamId?: string) {
  return useMemo<FileArtifactScope | undefined>(() =>
    issueId && teamId
      ? { issueId, kind: 'work-item', teamId }
      : undefined,
  [issueId, teamId])
}

/**
 * Preserves the identity of a Project file scope until its route identifiers change.
 *
 * @param projectId - Project identifier resolved from the route.
 * @param teamId - Team that owns the Project file collection.
 * @returns A stable Project file scope, or undefined when no Team is selected.
 */
function useProjectFileScope(projectId: string, teamId?: string) {
  return useMemo<Extract<FileArtifactScope, { kind: 'project' }> | undefined>(() =>
    teamId ? { kind: 'project', projectId, teamId } : undefined,
  [projectId, teamId])
}

/** Identifies the Work Item that owns a retained collaboration draft. */
type CommentDraftOwner = {
  /** Project scope that owns the draft lifetime. */
  taskScopeKey: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Team-local Work Item identifier. */
  issueId: string
}

/** Captures the route and Work Item owner for one dirty comment draft. */
type CommentDraftDirtyState = {
  /** Whether the current comment draft has unsaved input. */
  isDirty: boolean
  /** Project scope key captured when the draft became dirty. */
  taskScopeKey: string
  /** Route scope key captured when the draft became dirty. */
  scopeKey: string
  /** Team owner captured when the draft became dirty. */
  ownerTeamId?: string
  /** Work Item owner captured when the draft became dirty. */
  ownerIssueId?: string
}

/**
 * Resolves the authenticated Project task route and composes the task feature screen.
 *
 * @returns The route-level task page with loading, error, and navigation boundaries.
 */
export function TaskPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const createTaskDirtyRef = useRef(false)
  const createTaskDirtyScopeRef = useRef<string | undefined>(undefined)
  const createTaskDiscardHandlerRef = useRef<(() => void) | undefined>(undefined)
  const commentDraftDirtyRef = useRef(false)
  const commentDraftDirtyScopeRef = useRef<string | undefined>(undefined)
  const commentDraftDiscardHandlerRef = useRef<(() => void) | undefined>(undefined)
  const commentDraftOwnerRef = useRef<CommentDraftOwner | undefined>(undefined)
  const [commentDraftDirtyState, setCommentDraftDirtyState] = useState<CommentDraftDirtyState>({
    isDirty: false,
    scopeKey: '',
    taskScopeKey: '',
  })
  const blockedDirtyOwnersRef = useRef({ create: false, comment: false, createScopeChanged: false })
  const params = useParams()
  const {
    hasQuickAccessLoadError,
    isAiAssistanceTaskEnabled,
    isProjectQuickAccess,
    isQuickAccessLoading,
    isQuickAccessSaving,
    onToggleProjectQuickAccess,
    softwareFactoryEnabled,
  } = useWorkspaceRouteContext()
  const [mutationRequestRunner] = useState(() => createMutationRequestRunner())
  const refreshArchivedWorkItems = useArchivedWorkItemsRefresh()
  const [searchParams, setSearchParams] = useSearchParams()
  const projectId = params.projectId ?? 'refero'
  const selectedTeamId = searchParams.get('teamId') ?? undefined
  const selectedIssueId = searchParams.get('issueId') ?? undefined
  const focusedCommentId = searchParams.get('commentId')?.trim() || undefined
  const focusedRootCommentId = searchParams.get('rootCommentId')?.trim() || undefined
  const focusedContextItemId = searchParams.get('contextItemId')?.trim() || undefined
  const focusedSourceId = searchParams.get('sourceId')?.trim() || undefined
  const focusedSourceKind: CuratedContextSourceKind | undefined =
    readIssueSourceKind(searchParams.get('sourceKind'))
  const focusedActivityEventId = searchParams.get('activityEventId')?.trim() || undefined
  // Links such as a Focus Project log entry open the permissions tab, where the log lives.
  const requestedTaskTab = searchParams.get('tab') === 'permissions' ? 'permissions' : undefined
  const requestedCollaborationTab = searchParams.get('collaborationTab')
  const collaborationTab = resolveIssueCollaborationTab({
    requestedTab: requestedCollaborationTab,
    focusedContextItemId,
    focusedSourceId,
    focusedActivityEventId,
  })
  const isCreateTaskRequested = searchParams.get('create') === '1'
  const [session] = useState(() => getAuthSession())
  const [locale] = useState<Locale>(() => getInitialLocale())
  const [projectUserQuery, setProjectUserQuery] = useState('')
  const [projectUsersExtraPage, setProjectUsersExtraPage] = useState<{
    key: string
    nextToken?: string
    users: ProjectUser[]
  }>()
  const t = useMemo(() => createTranslator(locale), [locale])
  const accessToken = session?.accessToken
  const {
    data: user,
    error: currentUserError,
    isLoading: isCurrentUserLoading,
  } = useCurrentUser(accessToken)
  const { data: workspaceAccess, error: workspaceAccessError } = useWorkspaceAccess(
    accessToken,
    Boolean(user && !currentUserError),
  )
  const canAccessTriage = workspaceAccess?.currentMember.status === 'active' &&
    workspaceAccess.currentMember.role !== 'guest'
  const taskViewScope = useMemo<TaskViewScope>(
    () => selectedTeamId
      ? { kind: 'project', projectId, teamId: selectedTeamId }
      : { kind: 'project', projectId },
    [projectId, selectedTeamId],
  )
  // The calendar and Gantt read only their visible period, so the list waits until the
  // effective task-view layout is known instead of first reading the whole Project.
  const projectListLayoutMode = useEffectiveTaskViewLayoutMode({
    accessToken,
    builtInMode: 'table',
    continuityKey: projectId,
    enabled: Boolean(accessToken && user && !currentUserError),
    scope: taskViewScope,
    searchParams,
    surface: 'project',
  })
  const projectListWindowLayout: TaskScheduleWindowLayout | undefined =
    projectListLayoutMode === 'calendar' || projectListLayoutMode === 'gantt'
      ? projectListLayoutMode
      : undefined
  const [calendarMonth, setCalendarMonth] = useState(() => getCurrentTaskMonth())
  const [ganttStartMonth, setGanttStartMonth] = useState(() => getCurrentTaskMonth())
  const scheduleWindowNavigation = useMemo(() => ({
    calendarMonth,
    ganttStartMonth,
    onCalendarMonthChange: setCalendarMonth,
    onGanttStartMonthChange: setGanttStartMonth,
  }), [calendarMonth, ganttStartMonth])
  const projectScheduleWindow = useMemo(() => {
    if (projectListWindowLayout === 'calendar') return createTaskCalendarMonthWindow(calendarMonth)
    if (projectListWindowLayout === 'gantt') return createTaskGanttWindow(ganttStartMonth)
    return undefined
  }, [calendarMonth, ganttStartMonth, projectListWindowLayout])
  const {
    data: projectListIssues = emptyTeamIssues,
    error: taskError,
    isLoading: isProjectListLoading,
    mutate: mutateProjectTaskList,
    publishIssues: publishProjectTaskList,
    canReadCustomerImpact,
  } = useProjectIssues(
    accessToken,
    projectId,
    Boolean(user && !currentUserError && projectListLayoutMode !== undefined),
    true,
    selectedTeamId,
    selectedIssueId,
    projectScheduleWindow,
  )
  const isProjectTasksLoading = isProjectListLoading ||
    Boolean(user && !currentUserError && projectListLayoutMode === undefined)
  const {
    data: projectCustomerImpact,
    error: projectCustomerImpactError,
    key: projectCustomerImpactKey,
  } = useProjectCustomerImpact(
    accessToken,
    projectId,
    Boolean(user && !currentUserError && canAccessTriage && canReadCustomerImpact),
  )
  const {
    data: planningSnapshot,
    error: planningError,
    isLoading: isPlanningLoading,
    key: planningKey,
    mutate: mutatePlanning,
  } = usePlanningSnapshot(accessToken, Boolean(user && !currentUserError))
  // New Work Items and the Gantt chart use the Workspace calendar; a failed read keeps the default.
  const workspaceCalendar = useWorkspaceCalendarSettings(accessToken, Boolean(user && !currentUserError))
  const workspaceCalendarErrorKey = workspaceCalendarErrorMessageKey(workspaceCalendar)
  const {
    data: teams = [],
    error: projectDirectoryError,
    isLoading: isProjectDirectoryLoading,
    key: projectDirectoryKey,
  } = useProjectDirectory({
    accessToken,
    enabled: Boolean(user && !currentUserError),
    locale,
  })
  const {
    data: projectMembersData,
    error: projectMembersError,
    isLoading: isProjectMembersLoading,
    mutate: mutateProjectMembers,
    key: projectMembersKey,
  } = useProjectMembers(
    accessToken,
    projectId,
    Boolean(user && !currentUserError),
  )
  const projectMembers = projectMembersData ?? emptyProjectMembers
  const activeProjectMembers = useMemo(
    () => projectMembers.filter(isActiveProjectAssignmentCandidate),
    [projectMembers],
  )
  const currentUserProjectKey = resolveCurrentUserProjectKey(user)
  const canMutateContent = canMutateWorkspaceContent(user)
  const planningProjectScopes = useMemo(
    () => teams.flatMap((team) => team.projects.map((project) => ({
      teamId: team.id,
      projectId: project.id,
    }))),
    [teams],
  )
  const {
    data: planningProjectRolesResult,
    error: planningProjectRolesError,
    isLoading: isPlanningProjectRolesLoading,
    key: planningProjectRolesKey,
    mutate: mutatePlanningProjectRoles,
  } = usePlanningProjectRoles(
    accessToken,
    currentUserProjectKey,
    planningProjectScopes,
    Boolean(user && !currentUserError && !user.isSystemAdmin && canMutateContent),
  )
  const planningProjectRoles = planningProjectRolesResult?.roles ?? emptyProjectRoles
  const planningAccess = useMemo(
    () => createPlanningAccessSnapshot(teams, planningProjectRoles, planningSnapshot?.viewerTeamGrants),
    [planningSnapshot?.viewerTeamGrants, planningProjectRoles, teams],
  )
  const canManageProjectMembers =
    canMutateContent && (
      Boolean(user?.isSystemAdmin) ||
      projectMembers.some((member) =>
        member.id === currentUserProjectKey && member.role === 'manager',
      )
    )
  const isWorkspaceAdministrator = workspaceAccess?.currentMember.status === 'active' && (
    workspaceAccess.currentMember.role === 'owner' ||
    workspaceAccess.currentMember.role === 'admin'
  )
  const canEditProjectCharter = canMutateContent &&
    (canManageProjectMembers || isWorkspaceAdministrator)
  const projectCharterCandidates = useMemo(
    () => createProjectCharterPersonCandidates(workspaceAccess?.members ?? emptyWorkspaceMembers),
    [workspaceAccess?.members],
  )
  const raidOwnerOptions = useMemo(
    () => activeProjectMembers.map((member) => ({ id: member.id, label: member.name || member.email })),
    [activeProjectMembers],
  )
  // Unsaved charter edits survive switching away from the settings tab and back.
  const [projectCharterDraftStore] = useState(createProjectCharterDraftStore)
  const {
    data: projectUsersFirstPage,
    error: projectUsersError,
    isLoading: isProjectUsersLoading,
    key: projectUsersKey,
  } = useProjectUsers(
    accessToken,
    projectId,
    projectUserQuery,
    Boolean(user && !currentUserError && canManageProjectMembers),
  )
  const projectUsersPageKey = createProjectUsersPageKey(projectId, projectUserQuery)
  const activeProjectUsersExtraPage = projectUsersExtraPage?.key === projectUsersPageKey
    ? projectUsersExtraPage
    : undefined
  const projectUsers = useMemo(
    () => mergeProjectUsers(
      projectUsersFirstPage?.users ?? emptyProjectUsers,
      activeProjectUsersExtraPage?.users ?? emptyProjectUsers,
    ),
    [activeProjectUsersExtraPage?.users, projectUsersFirstPage?.users],
  )
  const projectUsersNextToken =
    activeProjectUsersExtraPage ? activeProjectUsersExtraPage.nextToken : projectUsersFirstPage?.nextToken
  const projectTeamIds = useMemo(
    () => teams
      .filter((team) => team.projects.some((project) => project.id === projectId))
      .map((team) => team.id),
    [projectId, teams],
  )
  // A windowed list cannot resolve an `issueId` link without `teamId` outside its period, so the
  // Work Items such a link can mean are looked up per Team and added to the list.
  const {
    data: issueLinkCandidates,
    error: issueLinkCandidatesError,
    isLoading: isIssueLinkCandidatesLoading,
    mutate: mutateIssueLinkCandidates,
    key: issueLinkCandidatesKey,
  } = useProjectIssueLinkCandidates(
    accessToken,
    projectId,
    selectedIssueId,
    projectTeamIds,
    Boolean(user && !currentUserError && projectScheduleWindow && selectedIssueId && !selectedTeamId),
  )
  const projectIssues = useMemo(() => {
    if (!projectScheduleWindow || !issueLinkCandidates?.length) return projectListIssues
    const listedKeys = new Set(projectListIssues.map((issue) => `${issue.teamId}\u0000${issue.id}`))
    const missing = issueLinkCandidates.filter((issue) =>
      !listedKeys.has(`${issue.teamId}\u0000${issue.id}`)
    )
    return missing.length > 0 ? [...projectListIssues, ...missing] : projectListIssues
  }, [issueLinkCandidates, projectListIssues, projectScheduleWindow])
  const projectUsersErrorMessage = projectUsersError
    ? t('workspace.permissions.usersError')
    : undefined
  const suppressIssueFallback = location.state === ambiguousIssueSelectionLocationState
  const {
    activeProject,
    activeTeam,
    configurationTeamIds,
    creationTeam,
    hasAmbiguousIssueSelection,
    interactionTeam,
    interactionTeamId,
    listConfigurationTeamId,
    resolvedSelectedIssue,
    selectedWorkItemTeamId,
    tasks,
  } = useMemo(
    () => resolveProjectTaskRouteContext({
      projectId,
      projectIssues,
      selectedIssueId,
      selectedTeamId,
      suppressIssueFallback,
      teams,
    }),
    [
      projectId,
      projectIssues,
      selectedIssueId,
      selectedTeamId,
      suppressIssueFallback,
      teams,
    ],
  )
  // A Project with its own calendar, or a Team calendar, replaces the Workspace one (ADR 0058). The
  // Team is the one new Work Items are created in, which the route resolves even without `teamId`.
  const {
    data: projectWorkCalendar,
    error: projectWorkCalendarError,
    mutate: mutateProjectWorkCalendar,
  } = useWorkCalendar(
    accessToken,
    creationTeam?.id ?? selectedTeamId,
    projectId,
    Boolean(user && !currentUserError),
  )
  const workspaceCalendarPolicy = useMemo(
    () => projectWorkCalendar?.resolvedPolicy ??
      createWorkspaceTaskScheduleCalendarPolicy(workspaceCalendar.settings),
    [projectWorkCalendar?.resolvedPolicy, workspaceCalendar.settings],
  )
  const workspaceId = (
    user?.attributes['custom:workspace_id'] ??
    user?.attributes['custom:directory_id'] ??
    ''
  ).trim()
  // Preserve React Compiler compatibility for the existing memoized route and dirty-owner callbacks.
  const taskScopeKey = useMemo(() => JSON.stringify([
    workspaceId,
    user?.username ?? user?.attributes.email ?? '',
    projectId,
  ]), [projectId, user?.attributes, user?.username, workspaceId])
  const retainedCommentOwnerForQuery = !selectedIssueId &&
    commentDraftDirtyState.isDirty &&
    commentDraftDirtyState.taskScopeKey === taskScopeKey &&
    commentDraftDirtyState.ownerTeamId && commentDraftDirtyState.ownerIssueId &&
    (!selectedTeamId || selectedTeamId === commentDraftDirtyState.ownerTeamId)
    ? commentDraftDirtyState
    : undefined
  const resolvedSelectedIssueTeamId = selectedWorkItemTeamId
  const selectedIssueDetailTeamId = selectedTeamId && selectedIssueId
    ? selectedTeamId
    : retainedCommentOwnerForQuery?.ownerTeamId
      ?? resolvedSelectedIssueTeamId
  const selectedIssueDetailId = selectedTeamId && selectedIssueId
    ? selectedIssueId
    : retainedCommentOwnerForQuery?.ownerIssueId
      ?? resolvedSelectedIssue?.id
  const {
    data: workItemConfigurationLoadResult = emptyProjectWorkItemConfigurationLoadResult,
    error: workItemConfigurationError,
    isLoading: isWorkItemConfigurationLoading,
    mutate: mutateWorkItemConfigurations,
    key: workItemConfigurationKey,
  } = useTeamWorkItemConfigurations(
    accessToken,
    'project',
    configurationTeamIds,
    Boolean(user && !currentUserError),
  )
  const resolvedConfiguration = selectedWorkItemTeamId
    ? workItemConfigurationLoadResult.configurationsByTeam[selectedWorkItemTeamId]
    : undefined
  const failedConfigurationTeamIds = workItemConfigurationLoadResult.failedTeamIds
  const taskViewCustomFields = useMemo(() => {
    const fieldsById = new Map<string, string>()
    for (const resolved of Object.values(
      workItemConfigurationLoadResult.configurationsByTeam,
    )) {
      for (const field of resolved.configuration.customFields) {
        if (field.projectIds?.length && !field.projectIds.includes(projectId)) continue
        if (!fieldsById.has(field.id)) fieldsById.set(field.id, field.name)
      }
    }
    return [...fieldsById].map(([id, name]) => ({ id, name }))
  }, [projectId, workItemConfigurationLoadResult.configurationsByTeam])
  const taskViewWorkflowStatuses = useMemo(
    () => Object.entries(workItemConfigurationLoadResult.configurationsByTeam)
      .flatMap(([teamId, resolved]) =>
        resolveWorkItemTypeWorkflowStatuses(resolved.configuration).map(({
          status,
          workItemTypeId,
        }) => ({
          statusId: status.id,
          teamId,
          workItemTypeId,
        }))
      ),
    [workItemConfigurationLoadResult.configurationsByTeam],
  )
  const taskViewFields = useMemo(
    () => [
      ...standardTaskViewFields,
      ...taskViewCustomFields.map((field) => `custom:${field.id}`),
    ],
    [taskViewCustomFields],
  )
  const taskViewColumns = useMemo(
    () => [
      ...standardTaskViewFields,
      ...taskViewDisplayOnlyColumns,
      ...WORK_ITEM_EFFORT_COLUMN_FIELDS,
      ...(taskViewCustomFields.length > 0 ? ['customFields'] : []),
      ...taskViewCustomFields.map((field) => `custom:${field.id}`),
    ],
    [taskViewCustomFields],
  )
  const taskViewSortFields = useMemo(
    () => [...taskViewFields, ...WORK_ITEM_EFFORT_COLUMN_FIELDS],
    [taskViewFields],
  )
  const builtInTaskViewDefinition = useMemo(
    () => createBuiltInTaskViewDefinition(
      'project',
      taskViewScope,
      'table',
      [
        // The WBS table shows the recorded actual dates next to the plan by default.
        'actualStartDate',
        'actualEndDate',
        ...(taskViewCustomFields.length > 0 ? ['customFields'] : []),
      ],
    ),
    [taskViewCustomFields.length, taskViewScope],
  )
  const taskViewController = useTaskViewController({
    accessToken,
    builtInDefinition: builtInTaskViewDefinition,
    capabilities: {
      columns: taskViewColumns,
      fields: taskViewFields,
      // Effort values sort but do not group, because they have no shared buckets.
      sortFields: taskViewSortFields,
      layoutModes: ['table', 'board', 'gantt', 'calendar'],
      requiredColumns: ['title'],
      workflowStatuses: taskViewWorkflowStatuses,
    },
    enabled: Boolean(accessToken && user && !currentUserError),
    onSearchParamsChange: (nextSearchParams) => {
      setSearchParams(nextSearchParams, { replace: true })
    },
    scope: taskViewScope,
    searchParams,
    surface: 'project',
  })
  const projectOutlineLayout = taskViewController.effectiveDefinition.layout
  // The table nests rows only without grouping, as on the Team page; the Gantt chart always can.
  const isProjectOutlineShown = (projectOutlineLayout.displayOptions.showOutline ?? false) && (
    projectOutlineLayout.mode === 'gantt' ||
    (projectOutlineLayout.mode === 'table' && !projectOutlineLayout.group)
  )
  const projectOutlineTeamIds = useMemo(
    () => isProjectOutlineShown ? tasks.map((task) => task.teamId) : [],
    [isProjectOutlineShown, tasks],
  )
  const {
    data: projectHierarchies,
    error: projectHierarchiesError,
    isLoading: isProjectHierarchiesLoading,
    isValidating: isProjectHierarchiesValidating,
    mutate: mutateProjectHierarchies,
  } = useTeamWorkItemHierarchies(
    accessToken,
    projectOutlineTeamIds,
    Boolean(user && !currentUserError) && isProjectOutlineShown,
  )
  // Roll-ups and WBS numbers follow the Project's Work Items, so every refresh of the list, after
  // an edit, a schedule change, a bulk operation, or a create, also re-reads the hierarchies.
  const mutateProjectTasks = withHierarchyRevalidation(mutateProjectTaskList, mutateProjectHierarchies)
  /** Publishes a refreshed Project list and re-reads the hierarchies that total it. */
  const publishProjectTasks = (...args: Parameters<typeof publishProjectTaskList>) => {
    void mutateProjectHierarchies().catch(() => undefined)
    return publishProjectTaskList(...args)
  }
  const [collapsedProjectOutlineKeys, toggleProjectOutlineKey] = useCollapsedWorkItemOutlineKeys(
    `project.${projectId}`,
  )
  const projectOutline = useMemo<TaskGanttOutline | undefined>(() => isProjectOutlineShown && projectHierarchies
    ? {
        hierarchies: projectHierarchies.nodesByTeam,
        collapsedKeys: collapsedProjectOutlineKeys,
        onToggleCollapsed: (task) => toggleProjectOutlineKey(createWorkItemOutlineKey(task.teamId, task.id)),
      }
    : undefined, [
    collapsedProjectOutlineKeys,
    isProjectOutlineShown,
    projectHierarchies,
    toggleProjectOutlineKey,
  ])
  const taskViewFieldOptions = useMemo(
    () => [
      { id: 'title', label: t('tasks.create.title') },
      { id: 'status', label: t('tasks.filter.status') },
      { id: 'assignee', label: t('tasks.filter.assignee') },
      { id: 'dueDate', label: t('tasks.filter.dueDate') },
      { id: 'actualStartDate', label: t('tasks.column.actualStartDate') },
      { id: 'actualEndDate', label: t('tasks.column.actualEndDate') },
      { id: 'startDelayDays', label: t('tasks.column.startDelayDays') },
      { id: 'completionDelayDays', label: t('tasks.column.completionDelayDays') },
      { id: 'priority', label: t('tasks.filter.priority') },
      { id: 'workItemType', label: t('tasks.column.workItemType') },
      { id: 'project', label: t('workspace.column.project') },
      { id: 'team', label: t('workspace.column.team') },
      { id: 'estimate', label: t('tasks.column.estimate') },
      { id: 'remainingEffort', label: t('tasks.column.remainingEffort') },
      { id: 'progress', label: t('tasks.column.progress') },
      { id: 'baselineEndDelayDays', label: t('tasks.column.baselineEndDelayDays') },
      ...(taskViewCustomFields.length > 0
        ? [{ id: 'customFields', label: t('workItems.fields.title') }]
        : []),
      ...taskViewCustomFields.map((field) => ({
        id: `custom:${field.id}`,
        label: field.name,
      })),
    ],
    [t, taskViewCustomFields],
  )
  const taskViewSortOptions = useMemo(
    () => taskViewFieldOptions.filter((option) =>
      option.id !== 'customFields' && !taskViewDisplayOnlyColumns.includes(option.id)),
    [taskViewFieldOptions],
  )
  const taskViewGroupOptions = useMemo(
    () => taskViewSortOptions.filter((option) => !isWorkItemEffortColumnField(option.id)),
    [taskViewSortOptions],
  )
  const taskViewTeams = useMemo(
    () => {
      const writableTeamIds = new Set(taskViewController.writableTeamIds)
      return filterTaskViewAudienceTeams(
        teams
          .filter((team) => team.projects.some((project) => project.id === projectId))
          .map((team) => ({ id: team.id, name: team.name })),
        taskViewScope,
      ).filter((team) => writableTeamIds.has(team.id))
    },
    [projectId, taskViewController.writableTeamIds, taskViewScope, teams],
  )
  const {
    data: rawSelectedIssueDetail,
    error: detailError,
    isLoading: isSelectedIssueDetailLoading,
    mutate: mutateSelectedIssueDetail,
    key: issueDetailKey,
  } = useTeamIssueDetail(
    accessToken,
    selectedIssueDetailTeamId,
    selectedIssueDetailId,
    Boolean(user && !currentUserError),
    'project-issue-detail',
  )
  const selectedIssueDetailIsInScope = Boolean(
    rawSelectedIssueDetail &&
    rawSelectedIssueDetail.issue.assignedProjectId === projectId &&
    (!selectedIssueDetailTeamId || rawSelectedIssueDetail.issue.teamId === selectedIssueDetailTeamId) &&
    (!selectedIssueDetailId || rawSelectedIssueDetail.issue.id === selectedIssueDetailId),
  )
  const selectedIssueDetail = selectedIssueDetailIsInScope
    ? rawSelectedIssueDetail
    : undefined
  const selectedIssueDetailScopeMismatch = Boolean(
    rawSelectedIssueDetail && !selectedIssueDetailIsInScope,
  )
  const liveCommentOwner = commentDraftDirtyState.isDirty &&
    commentDraftDirtyState.taskScopeKey === taskScopeKey &&
    commentDraftDirtyState.ownerTeamId && commentDraftDirtyState.ownerIssueId
    ? {
        issueId: commentDraftDirtyState.ownerIssueId,
        taskScopeKey: commentDraftDirtyState.taskScopeKey,
        teamId: commentDraftDirtyState.ownerTeamId,
      }
    : undefined
  const liveCommentOwnerInProjectList = Boolean(
    liveCommentOwner && projectIssues.some((issue) =>
      issue.teamId === liveCommentOwner.teamId && issue.id === liveCommentOwner.issueId,
    ),
  )
  const hasUnavailableCommentOwner = Boolean(
    liveCommentOwner && (!liveCommentOwnerInProjectList || selectedIssueDetailScopeMismatch),
  )
  const {
    data: relationCandidates = emptyTeamIssues,
    error: relationCandidatesError,
    isLoading: isRelationCandidatesLoading,
    key: relationCandidatesKey,
  } = useTeamIssues(
    accessToken,
    selectedIssueDetailTeamId,
    Boolean(user && !currentUserError && !hasUnavailableCommentOwner),
    false,
    'project-relation-candidates',
  )
  const artifactIssueId = selectedIssueDetailId
  const artifactProjectTeamId = selectedWorkItemTeamId
  const issueFileScope = useWorkItemFileScope(artifactIssueId, selectedIssueDetailTeamId)
  const projectFileScope = useProjectFileScope(projectId, artifactProjectTeamId)
  // The deliverables list reads one Team's Project (ADR 0093). Its Team is the selected Team or
  // the Project's only owner Team, never the Team of whichever Work Item is listed first, so the
  // list and the CSV stay the same for the same Project and still load with no Work Items.
  const projectDeliverablesScope = useProjectFileScope(projectId, listConfigurationTeamId)
  const projectDeliverables = useProjectDeliverables(accessToken, projectDeliverablesScope)
  /** Re-reads the deliverables list in the background; its failure never affects the caller. */
  const refreshProjectDeliverables = () => {
    void projectDeliverables.refresh().catch(() => undefined)
  }
  const refreshProjectDeliverablesList = projectDeliverables.refresh
  /**
   * Re-reads the deliverables list and the selected Work Item after a file or approval change,
   * so the completion Gate sees the new approval counts.
   */
  const refreshAfterIssueArtifactChange = useCallback(async () => {
    await Promise.all([refreshProjectDeliverablesList(), mutateSelectedIssueDetail()])
  }, [mutateSelectedIssueDetail, refreshProjectDeliverablesList])
  const issueArtifacts = useFileArtifacts({
    accessToken,
    onRefreshed: refreshAfterIssueArtifactChange,
    scope: hasUnavailableCommentOwner ? undefined : issueFileScope,
  })
  const projectFiles = useFileArtifacts({
    accessToken,
    onRefreshed: projectDeliverables.refresh,
    scope: projectFileScope,
  })
  const collaborationOwnerMatchesLive = !liveCommentOwner || (
    liveCommentOwnerInProjectList &&
    selectedIssueDetailIsInScope &&
    selectedIssueDetailTeamId === liveCommentOwner.teamId &&
    selectedIssueDetailId === liveCommentOwner.issueId
  )
  const collaboration = useIssueCollaboration({
    accessToken,
    enabled: Boolean(user && !currentUserError && collaborationOwnerMatchesLive),
    issueId: liveCommentOwner?.issueId ?? resolvedSelectedIssue?.id,
    projectId: liveCommentOwner ? projectId : resolvedSelectedIssue?.assignedProjectId ?? projectId,
    teamId: liveCommentOwner?.teamId ?? resolvedSelectedIssueTeamId,
  })
  const [issueUpdateError, setIssueUpdateError] = useState<readonly [string, string] | undefined>()
  const [scheduleRefreshError, setScheduleRefreshError] = useState<unknown>()
  const selectedIssueUpdateErrorKey = selectedIssueDetailTeamId && selectedIssueDetailId
    ? JSON.stringify([selectedIssueDetailTeamId, selectedIssueDetailId])
    : undefined
  const issueUpdateErrorMessage = issueUpdateError && issueUpdateError[0] === selectedIssueUpdateErrorKey
    ? issueUpdateError[1]
    : undefined
  const projectName =
    activeProject?.name ?? (projectId === 'refero' ? t('tasks.project.refero') : projectId)
  /** Toggles the routed Project in quick access when its Team context is unambiguous. */
  const handleProjectQuickAccessToggle = interactionTeamId && !hasQuickAccessLoadError
    ? () => {
        void onToggleProjectQuickAccess(
          { projectId, teamId: interactionTeamId },
          projectName,
        )
      }
    : undefined
  const projectMembersErrorMessage = useMemo(() => {
    if (!projectMembersError) {
      return undefined
    }

    const message = projectMembersError instanceof Error
      ? projectMembersError.message
      : 'tasks.create.assigneeLoadError'

    return message === 'tasks.create.assigneeLoadError' || message === 'projects.error.loading'
      ? t('tasks.create.assigneeLoadError')
      : message
  }, [projectMembersError, t])
  const projectPermissionsErrorMessage = projectMembersError
    ? t('workspace.permissions.error')
    : undefined
  const currentPath = `${location.pathname}${location.search}${location.hash}`
  const currentUserErrorAction = resolveEnterpriseSessionErrorsAction(
    currentUserError,
    [
      workspaceAccessError,
      planningError,
      planningProjectRolesError,
      ...(planningProjectRolesResult?.errors ?? []),
      projectDirectoryError,
      taskError,
      projectMembersError,
      projectUsersError,
      workItemConfigurationError,
      ...workItemConfigurationLoadResult.errors,
      relationCandidatesError,
      detailError,
      issueLinkCandidatesError,
      ...(issueArtifacts.sessionErrors ?? []),
      ...(projectFiles.sessionErrors ?? []),
      ...(collaboration.sessionErrors ?? []),
      ...(projectCustomerImpactError ? [projectCustomerImpactError] : []),
      projectHierarchiesError,
      ...(projectHierarchies ? [...projectHierarchies.errorsByTeam.values()] : []),
    ],
    currentPath,
  )
  /** Redirects an authenticated API failure while preserving the intended return path. */
  const redirectEnterpriseSessionError = (error: unknown, returnPath = currentPath) => {
    const sessionErrorAction = resolveEnterpriseSessionErrorsAction(
      undefined,
      [error],
      returnPath,
    )

    if (!sessionErrorAction?.redirectTo) {
      return false
    }

    if (sessionErrorAction.clearSession) {
      clearAuthSession()
    }
    navigate(sessionErrorAction.redirectTo, { replace: true })
    return true
  }
  const guardEnterpriseSession = async <Result,>(request: Promise<Result>) => {
    try {
      return await request
    } catch (error) {
      redirectEnterpriseSessionError(error)
      throw error
    }
  }
  const scheduleMutations = createTaskScheduleMutationController({
    accessToken,
    guardEnterpriseSession,
    mutatePlanning,
    mutateProjectTasks,
    mutateSelectedIssueDetail,
    mutationRequestRunner,
    onBackgroundRefreshError: (error) => {
      redirectEnterpriseSessionError(error)
      setScheduleRefreshError(error)
    },
    planningAccess,
    planningSnapshot,
    projectId,
    publishProjectTasks,
    ...(projectScheduleWindow ? { scheduleWindow: projectScheduleWindow } : {}),
    t,
    user,
  })
  const taskErrorMessage = useMemo(() => {
    if (currentUserErrorAction?.kind === 'stay') {
      return t('tasks.error.loading')
    }

    if (!taskError) {
      return undefined
    }

    const listErrorMessage = describeScopedWorkItemListError(taskError, t)
    if (listErrorMessage) {
      return listErrorMessage
    }

    const message = taskError instanceof Error ? taskError.message : 'tasks.error.loading'

    return message === 'tasks.error.loading' || message === 'issues.error.loading'
      ? t('tasks.error.loading')
      : message
  }, [
    currentUserErrorAction?.kind,
    taskError,
    t,
  ])
  const planningErrorMessage = planningError || planningProjectRolesError || scheduleRefreshError ||
    (planningProjectRolesResult?.errors.length ?? 0) > 0
    ? t('planning.error')
    : undefined
  const isPlanningDependencyLoading = Boolean(planningKey && isPlanningLoading) ||
    Boolean(planningProjectRolesKey && isPlanningProjectRolesLoading) ||
    Boolean(projectDirectoryKey && isProjectDirectoryLoading)
  const detailFetchError = Boolean(
    detailError ||
    selectedIssueDetailScopeMismatch ||
    // A failed lookup of an unqualified link's Work Items is retried with the task queries.
    issueLinkCandidatesError ||
    (
      Boolean(selectedIssueId) &&
      !taskError &&
      !isProjectTasksLoading &&
      !isSelectedIssueDetailLoading &&
      !(issueLinkCandidatesKey && isIssueLinkCandidatesLoading) &&
      !resolvedSelectedIssue
    ),
  )
  const detailFetchErrorMessage = detailFetchError
    ? t('tasks.detail.error')
    : undefined
  const detailErrorMessage = issueUpdateErrorMessage ?? detailFetchErrorMessage
  const canRetryTaskQueries = Boolean(taskError || detailFetchError)
  const configurationErrorMessage = failedConfigurationTeamIds.length > 0
    ? t('workItems.configuration.loadError')
    : undefined
  const relationCandidatesErrorMessage = relationCandidatesError
    ? t('tasks.detail.error')
    : undefined
  const isLoading =
    !session ||
    isCurrentUserLoading ||
    Boolean(currentUserError && currentUserErrorAction?.kind !== 'stay') ||
    Boolean(user && isProjectTasksLoading) ||
    Boolean(workItemConfigurationKey && isWorkItemConfigurationLoading)
  const sidebarRouteState = useMemo(
    () => ({
      activeProjectTeamId: interactionTeamId,
      isBusy: isLoading,
    }),
    [interactionTeamId, isLoading],
  )

  useReportWorkspaceSidebarRouteState(sidebarRouteState)

  useEffect(() => {
    document.documentElement.lang = locale
    document.title = `${projectName} | ${t('app.title')}`
  }, [locale, projectName, t])

  useEffect(() => {
    if (!session) {
      navigate('/', { replace: true })
    }
  }, [navigate, session])

  useEffect(() => {
    if (currentUserErrorAction?.redirectTo) {
      if (currentUserErrorAction.clearSession) {
        clearAuthSession()
      }
      navigate(currentUserErrorAction.redirectTo, { replace: true })
    }
  }, [
    currentUserErrorAction?.clearSession,
    currentUserErrorAction?.redirectTo,
    navigate,
  ])

  useEffect(() => {
    if (!isCreateTaskRequested) {
      return
    }

    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.delete('create')
    setSearchParams(nextSearchParams, { replace: true })
  }, [isCreateTaskRequested, searchParams, setSearchParams])

  // A requested tab is consumed once the screen has switched to it, so a later link asking for
  // the same tab switches again after the user has moved to another tab. It waits for the current
  // user: the screen is keyed by the user's scope, and a screen mounted again after the user loads
  // must still receive the requested tab.
  const isTaskScopeSettled = user !== undefined || currentUserError !== undefined
  useEffect(() => {
    if (requestedTaskTab === undefined || !isTaskScopeSettled) return
    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.delete('tab')
    setSearchParams(nextSearchParams, { replace: true })
  }, [isTaskScopeSettled, requestedTaskTab, searchParams, setSearchParams])

  useEffect(() => {
    if (!hasAmbiguousIssueSelection) {
      return
    }

    const nextSearchParams = new URLSearchParams(searchParams)

    nextSearchParams.delete('issueId')
    for (const key of issueCollaborationTargetSearchParams) {
      nextSearchParams.delete(key)
    }
    setSearchParams(nextSearchParams, {
      replace: true,
      state: ambiguousIssueSelectionLocationState,
    })
  }, [hasAmbiguousIssueSelection, searchParams, setSearchParams])

  const userInitial =
    (user?.attributes.name ?? user?.attributes.email ?? user?.username ?? 'J')
      .trim()
      .charAt(0)
      .toUpperCase() || 'J'
  const createTaskScopeGenerationRef = useRef(0)
  /** Invalidates pending creates at the layout commit that changes their owning scope. */
  useLayoutEffect(() => {
    createTaskScopeGenerationRef.current += 1
    return () => {
      createTaskScopeGenerationRef.current += 1
    }
  }, [creationTeam?.id, taskScopeKey])
  const [createTaskDirtyState, setCreateTaskDirtyState] = useState<{
    /** Whether the current scoped create form has unsaved input. */
    isDirty: boolean
    /** Scope identity that owns the dirty create form. */
    scopeKey: string
  }>({ isDirty: false, scopeKey: taskScopeKey })
  const isCreateTaskDirty = createTaskDirtyState.isDirty &&
    createTaskDirtyState.scopeKey === taskScopeKey
  const commentDraftScopeKey = JSON.stringify([
    taskScopeKey,
    JSON.stringify([
      selectedIssueDetailTeamId ?? resolvedSelectedIssueTeamId ?? '',
      selectedIssueDetailId ?? resolvedSelectedIssue?.id ?? '',
    ]),
  ])
  const isCommentDraftDirty = commentDraftDirtyState.isDirty &&
    commentDraftDirtyState.taskScopeKey === taskScopeKey
  /**
   * Determines whether navigation changes either dirty draft owner.
   * It invalidates a clean pending create when its owning scope changes and
   * only blocks navigation while an authenticated session is available.
   *
   * @param currentLocation - The location currently owning the create form.
   * @param nextLocation - The location requested by the navigation.
   * @returns Whether the navigation must be blocked for discard confirmation.
   */
  const shouldBlockDraftNavigation = useCallback<BlockerFunction>(({ currentLocation, nextLocation }) => {
    const nextSearchParams = new URLSearchParams(nextLocation.search)
    const nextRouteContext = resolveProjectTaskRouteContext({
      projectId,
      projectIssues,
      selectedIssueId: nextSearchParams.get('issueId') ?? undefined,
      selectedTeamId: nextSearchParams.get('teamId') ?? undefined,
      suppressIssueFallback: false,
      teams,
    })
    const requestedIssueId = nextSearchParams.get('issueId')
    const requestedTeamId = nextSearchParams.get('teamId')
    const hasExplicitOwner = Boolean(requestedIssueId && requestedTeamId)
    const nextIssueId = hasExplicitOwner
      ? requestedIssueId ?? ''
      : nextRouteContext.resolvedSelectedIssue?.id ?? ''
    const nextTeamId = hasExplicitOwner
      ? requestedTeamId ?? ''
      : nextRouteContext.resolvedSelectedIssue?.teamId ??
        nextRouteContext.interactionTeamId ?? ''
    const nextOwnerKey = JSON.stringify([nextTeamId, nextIssueId])
    const pathChanged = currentLocation.pathname !== nextLocation.pathname
    const changesCreateScope = pathChanged ||
      nextRouteContext.creationTeam?.id !== creationTeam?.id
    const shouldBlockCreate = createTaskDirtyRef.current &&
      createTaskDirtyScopeRef.current === taskScopeKey && changesCreateScope
    const retainedCommentOwner = commentDraftOwnerRef.current
    // A link that opens the permissions tab, such as the Project log link of a promoted risk,
    // hides the detail pane like selecting that tab does, so it needs the same confirmation.
    const opensPermissionsTab = nextSearchParams.get('tab') === 'permissions' &&
      new URLSearchParams(currentLocation.search).get('tab') !== 'permissions'
    const shouldBlockComment = commentDraftDirtyRef.current &&
      retainedCommentOwner?.taskScopeKey === taskScopeKey &&
      (
        pathChanged ||
        opensPermissionsTab ||
        JSON.stringify([retainedCommentOwner.teamId, retainedCommentOwner.issueId]) !== nextOwnerKey
      )
    blockedDirtyOwnersRef.current = {
      create: shouldBlockCreate,
      comment: shouldBlockComment,
      createScopeChanged: changesCreateScope,
    }
    if (changesCreateScope && !shouldBlockCreate && !shouldBlockComment) {
      createTaskScopeGenerationRef.current += 1
    }
    return Boolean(getAuthSession()) && (shouldBlockCreate || shouldBlockComment)
  }, [creationTeam?.id, projectId, projectIssues, taskScopeKey, teams])
  const navigationBlocker = useBlocker(shouldBlockDraftNavigation)
  /** Reports create-form dirtiness to the route-owned navigation guard. */
  const reportCreateTaskDirty = useCallback((isDirty: boolean, discardHandler?: () => void) => {
    if (!isDirty && createTaskDirtyScopeRef.current !== undefined &&
      createTaskDirtyScopeRef.current !== taskScopeKey) {
      return
    }
    createTaskDirtyRef.current = isDirty
    createTaskDirtyScopeRef.current = taskScopeKey
    createTaskDiscardHandlerRef.current = isDirty ? discardHandler : undefined
    setCreateTaskDirtyState({ isDirty, scopeKey: taskScopeKey })
  }, [setCreateTaskDirtyState, taskScopeKey])
  /** Reports comment input only while the authenticated Project scope and exact Work Item owner are current. */
  const reportCommentDraftDirty = useCallback((
    isDirty: boolean,
    scopeKey = JSON.stringify([
    selectedIssueDetailTeamId ?? resolvedSelectedIssueTeamId ?? '',
    selectedIssueDetailId ?? resolvedSelectedIssue?.id ?? '',
    ]),
    discardHandler?: () => void,
  ) => {
    const scopedKey = JSON.stringify([taskScopeKey, scopeKey])
    if (!isDirty && commentDraftDirtyScopeRef.current !== scopedKey) return
    const ownerTeamId = selectedIssueDetailTeamId ?? resolvedSelectedIssueTeamId ?? ''
    const ownerIssueId = selectedIssueDetailId ?? resolvedSelectedIssue?.id ?? ''
    const liveOwnerKey = JSON.stringify([ownerTeamId, ownerIssueId])
    const retainedOwner = commentDraftOwnerRef.current
    const retainedOwnerKey = retainedOwner
      ? JSON.stringify([retainedOwner.teamId, retainedOwner.issueId])
      : undefined
    const acceptedOwner = scopeKey === liveOwnerKey
      ? { issueId: ownerIssueId, taskScopeKey, teamId: ownerTeamId }
      : retainedOwner && retainedOwner.taskScopeKey === taskScopeKey && scopeKey === retainedOwnerKey
        ? retainedOwner
        : undefined
    if (isDirty && !acceptedOwner) return
    if (isDirty) {
      commentDraftOwnerRef.current = acceptedOwner
    } else {
      commentDraftOwnerRef.current = undefined
    }
    commentDraftDirtyRef.current = isDirty
    commentDraftDirtyScopeRef.current = scopedKey
    commentDraftDiscardHandlerRef.current = isDirty ? discardHandler : undefined
    setCommentDraftDirtyState({
      isDirty,
      ownerIssueId: isDirty ? acceptedOwner?.issueId : undefined,
      ownerTeamId: isDirty ? acceptedOwner?.teamId : undefined,
      scopeKey: scopedKey,
      taskScopeKey,
    })
  }, [resolvedSelectedIssue?.id, resolvedSelectedIssueTeamId,
    selectedIssueDetailId, selectedIssueDetailTeamId, taskScopeKey])
  useEffect(() => {
    if (navigationBlocker.state !== 'blocked') return
    const blockedOwners = blockedDirtyOwnersRef.current
    const hasBlockedCreate = blockedOwners.create && isCreateTaskDirty
    const hasBlockedComment = blockedOwners.comment && isCommentDraftDirty
    const confirmMessage = hasBlockedCreate && hasBlockedComment
      ? `${t('tasks.create.discardConfirm')}\n${t('collaboration.composer.discardConfirm')}`
      : hasBlockedCreate
        ? t('tasks.create.discardConfirm')
        : t('collaboration.composer.discardConfirm')
    if (globalThis.window.confirm(confirmMessage)) {
      blockedDirtyOwnersRef.current = { create: false, comment: false, createScopeChanged: false }
      if (blockedOwners.createScopeChanged) {
        createTaskScopeGenerationRef.current += 1
      }
      if (hasBlockedCreate) {
        createTaskDiscardHandlerRef.current?.()
        reportCreateTaskDirty(false)
        createTaskDirtyScopeRef.current = undefined
      }
      if (hasBlockedComment) {
        const discardHandler = commentDraftDiscardHandlerRef.current
        commentDraftDiscardHandlerRef.current = undefined
        discardHandler?.()
        commentDraftDirtyRef.current = false
        commentDraftDirtyScopeRef.current = undefined
        commentDraftOwnerRef.current = undefined
        setCommentDraftDirtyState({
          isDirty: false,
          scopeKey: commentDraftScopeKey,
          taskScopeKey,
        })
      }
      navigationBlocker.proceed()
      return
    }
    navigationBlocker.reset()
  }, [
    isCommentDraftDirty,
    isCreateTaskDirty,
    navigationBlocker,
    commentDraftScopeKey,
    reportCommentDraftDirty,
    reportCreateTaskDirty,
    taskScopeKey,
    t,
  ])
  useEffect(() => {
    if (!isCreateTaskDirty && !isCommentDraftDirty) return
    /** Prevents browser unload while the authenticated scoped create form is dirty. */
    const preventUnload = (event: BeforeUnloadEvent) => {
      if (!getAuthSession()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', preventUnload)
    return () => window.removeEventListener('beforeunload', preventUnload)
  }, [isCommentDraftDirty, isCreateTaskDirty])

  /** Mirrors the server's manager check for one visible dependency endpoint. */
  const canManageScheduleDependencyEndpoint = (endpoint: WorkItemDependencyEndpoint) =>
    canManagePlanningWorkItemDependencyEndpoint(
      user,
      endpoint,
      planningSnapshot?.workItems ?? [],
      planningAccess,
    )

  const taskViewWriteCapabilities = {
    writableProjectScopes: taskViewController.writableProjectScopes,
    writableTeamIds: taskViewController.writableTeamIds,
  }

  /** Checks one concrete Work Item against the Team-qualified task-view write scopes. */
  /**
   * Mirrors the server rule for correcting actual dates: a manager of the assigned Project may
   * correct them, and a Team manager may correct an unassigned Work Item. A manager of another
   * Project in the same Team may not. Direct Team manager grants are not visible here, so those
   * users correct through the API only.
   */
  const canCorrectTaskActualDates = (
    task: Pick<CanonicalWorkItem, 'assignedProjectId' | 'teamId'>,
  ) =>
    canMutateContent && (
      Boolean(user?.isSystemAdmin) ||
      (task.assignedProjectId === projectId && canManageProjectMembers) ||
      canManagePlanningScope(
        user,
        task.assignedProjectId
          ? { teamId: task.teamId, projectId: task.assignedProjectId }
          : { teamId: task.teamId },
        planningAccess,
      )
    )

  const canMutateProjectTaskTarget = (
    target: Pick<CanonicalWorkItem, 'assignedProjectId' | 'teamId'>,
  ) => canWriteTaskViewWorkItem(taskViewWriteCapabilities, target)

  /** Creates the stable forbidden error shared by every guarded Project task action. */
  const denyProjectTaskMutation = (): never => {
    throw new TeamIssuesApiError(
      403,
      t('taskViews.action.unavailable'),
      'TeamTaskActionAccessDenied',
    )
  }

  /** Rejects a Work Item mutation before any request is sent when its exact scope is read-only. */
  const requireProjectTaskWriteScope = (
    target: Pick<CanonicalWorkItem, 'assignedProjectId' | 'teamId'>,
  ) => {
    if (canMutateProjectTaskTarget(target)) return
    denyProjectTaskMutation()
  }

  /** Resolves the newest locally available snapshot for one Team-local Work Item identity. */
  const resolveProjectTaskSnapshot = (teamId: string, workItemId: string) => {
    const detailTask = selectedIssueDetail?.issue.id === workItemId &&
      selectedIssueDetail.issue.teamId === teamId
      ? selectedIssueDetail.issue
      : undefined
    const listTask = tasks.find((task) => task.id === workItemId && task.teamId === teamId)
    return detailTask && (!listTask || detailTask.revision >= listTask.revision)
      ? detailTask
      : listTask
  }

  /** Validates every current and destination scope represented by a bulk mutation. */
  const requireBulkOperationWriteScopes = (
    items: readonly { teamId: string; workItemId: string }[],
    action: BulkOperationRequest['action'],
  ) => {
    const allowed = items.every((item) => {
      const task = resolveProjectTaskSnapshot(item.teamId, item.workItemId)
      if (!task || !canMutateProjectTaskTarget(task)) return false

      if (action.type === 'move') {
        return canMutateProjectTaskTarget({
          assignedProjectId: action.targetProjectId ?? undefined,
          teamId: task.teamId,
        })
      }
      if (action.type !== 'edit' || action.patch.assignedProjectId === undefined) return true

      const assignedProjectId = action.patch.assignedProjectId
      if (assignedProjectId !== null && typeof assignedProjectId !== 'string') return false
      return canMutateProjectTaskTarget({
        assignedProjectId: assignedProjectId ?? undefined,
        teamId: task.teamId,
      })
    })
    if (allowed) return
    throw new TeamIssuesApiError(
      403,
      t('taskViews.action.unavailable'),
      'TeamTaskActionAccessDenied',
    )
  }

  const handleCreateTask = async (
    input: CreateWorkItemInput,
    context?: TaskCreateContext,
  ) => {
    if (!accessToken) {
      throw new Error(t('issues.error.create'))
    }

    const targetTeamId = context?.teamId ?? creationTeam?.id
    const targetProjectId = context?.projectId ?? input.assignedProjectId ?? projectId

    if (!targetTeamId) {
      throw new Error(t('issues.error.create'))
    }
    requireProjectTaskWriteScope({
      assignedProjectId: targetProjectId,
      teamId: targetTeamId,
    })

    const operationScopeGeneration = createTaskScopeGenerationRef.current
    const operationAccessToken = accessToken
    /** Returns whether this create request still owns the active scope and session. */
    const isCurrentCreateOperation = () =>
      createTaskScopeGenerationRef.current === operationScopeGeneration &&
      isSameAuthSessionToken(getAuthSession()?.accessToken, operationAccessToken)
    /** Builds the routed detail URL for a confirmed Work Item in this create scope. */
    const createNavigationPath = (createdTask: CanonicalWorkItem) => preserveTaskViewUrlState(
      createProjectIssuesPath(targetProjectId, targetTeamId, createdTask.id),
      searchParams,
    )
    /** Navigates only after this scoped create request has a confirmed server result. */
    const handleCreatedTask = (createdTask: CanonicalWorkItem) => {
      if (!isCurrentCreateOperation()) return
      reportCreateTaskDirty(false)
      navigate(createNavigationPath(createdTask), { flushSync: true })
    }
    /** Handles create-session errors only while this request owns the active scope. */
    const scopedGuardEnterpriseSession = async <Result,>(request: Promise<Result>) => {
      try {
        return await request
      } catch (error) {
        if (isCurrentCreateOperation()) redirectEnterpriseSessionError(error)
        throw error
      }
    }
    const taskCreateMutation = createTaskMutationController({
      accessToken,
      createErrorMessage: t('issues.error.create'),
      guardEnterpriseSession: scopedGuardEnterpriseSession,
      mutateProjectTasks,
      mutationRequestRunner,
      onCreated: handleCreatedTask,
      projectId,
    })
    const createdMutation = await taskCreateMutation.createTask(input, {
      projectId: targetProjectId,
      teamId: targetTeamId,
    })
    const issue = createdMutation.task
    const navigationPath = createNavigationPath(issue)
    return { navigationPath, task: issue }
  }

  const handleUpdateProjectMember = async (
    currentProjectId: string,
    memberKey: string,
    input: UpdateProjectMemberInput,
  ) => {
    if (!accessToken) {
      return
    }

    await guardEnterpriseSession(mutationRequestRunner.run(
      `member:update:${currentProjectId}:${memberKey}`,
      JSON.stringify(input),
      (context) => updateProjectMember(accessToken, currentProjectId, memberKey, input, context),
    ))
    await mutateProjectMembers()
  }

  const handleRemoveProjectMember = async (currentProjectId: string, memberKey: string) => {
    if (!accessToken) {
      return
    }

    await guardEnterpriseSession(mutationRequestRunner.run(
      `member:remove:${currentProjectId}:${memberKey}`,
      memberKey,
      (context) => removeProjectMember(accessToken, currentProjectId, memberKey, context),
    ))
    await mutateProjectMembers()
  }

  const handleLoadMoreProjectUsers = async () => {
    if (!accessToken || !projectUsersNextToken || !canManageProjectMembers) {
      return
    }

    const currentPageKey = createProjectUsersPageKey(projectId, projectUserQuery)
    const currentExtraUsers = projectUsersExtraPage?.key === currentPageKey
      ? projectUsersExtraPage.users
      : emptyProjectUsers
    const response = await guardEnterpriseSession(getProjectUsers(accessToken, projectId, {
      limit: 20,
      nextToken: projectUsersNextToken,
      query: projectUserQuery,
    }))

    setProjectUsersExtraPage({
      key: currentPageKey,
      nextToken: response.nextToken,
      users: mergeProjectUsers(currentExtraUsers, response.users),
    })
  }

  const handleSelectedIssueChange = (task: CanonicalWorkItem) => {
    const nextTeamId = task.teamId ?? activeTeam?.id

    if (!nextTeamId) {
      return
    }

    setIssueUpdateError(undefined)
    navigate(preserveTaskViewUrlState(
      createProjectIssuesPath(task.assignedProjectId ?? projectId, nextTeamId, task.id),
      searchParams,
    ))
  }

  /** Persists collaboration section navigation without leaving the selected Work Item. */
  const handleCollaborationTabChange = (tab: IssueCollaborationTab) => {
    setSearchParams(
      applyIssueCollaborationTabToSearchParams(searchParams, tab),
      { replace: true },
    )
  }

  /** Persists the Decisions tab with one curated item selected in the Work Item route. */
  const handleCollaborationDecisionChange = (contextItemId: string) => {
    const nextSearchParams = applyIssueCollaborationDecisionToSearchParams(searchParams, contextItemId)
    // Without an issueId the pane shows the first Work Item, so the link names it to keep pointing at it.
    if (!(selectedTeamId && selectedIssueId) && selectedIssueDetailTeamId && selectedIssueDetailId) {
      nextSearchParams.set('teamId', selectedIssueDetailTeamId)
      nextSearchParams.set('issueId', selectedIssueDetailId)
    }
    setSearchParams(nextSearchParams, { replace: true })
  }

  /** Persists a source provenance target in the selected Work Item route. */
  const handleCollaborationSourceChange = (target: Parameters<NonNullable<IssueCollaborationRoute['onCollaborationSourceChange']>>[0]) => {
    setSearchParams(
      applyIssueCollaborationSourceToSearchParams(searchParams, target),
      { replace: true },
    )
  }

  /** Updates a visible Work Item with optimistic cache projection and conflict rollback; resolves cancelled when the person declines completing a parent. */
  const handleUpdateTask = async (
    task: CanonicalWorkItem,
    input: UpdateTeamIssueInput,
  ): Promise<CanonicalWorkItem | CancelledTeamIssueUpdate> => {
    if (!accessToken) {
      throw new Error(t('tasks.action.updateError'))
    }

    const detailTask = selectedIssueDetail?.issue.id === task.id &&
      selectedIssueDetail.issue.teamId === task.teamId
      ? selectedIssueDetail.issue
      : undefined
    const listTask = tasks.find((candidate) =>
      candidate.id === task.id && candidate.teamId === task.teamId
    )
    const latestKnownTask = detailTask && (!listTask || detailTask.revision >= listTask.revision)
      ? detailTask
      : listTask

    if (!latestKnownTask) {
      throw new Error(t('tasks.action.updateError'))
    }
    if (latestKnownTask.revision !== task.revision) {
      await Promise.all([mutateProjectTasks(), mutateSelectedIssueDetail()])
      throw new TeamIssuesApiError(
        409,
        t('tasks.action.conflict'),
        'WorkItemRevisionConflict',
      )
    }

    requireProjectTaskWriteScope({
      assignedProjectId: input.assignedProjectId === undefined
        ? latestKnownTask.assignedProjectId
        : input.assignedProjectId ?? undefined,
      teamId: latestKnownTask.teamId,
    })

    const currentTask = task

    const configuration = workItemConfigurationLoadResult.configurationsByTeam[currentTask.teamId]?.configuration ??
      selectedIssueDetail?.resolvedConfiguration?.configuration
    if (input.workflowStatusId !== undefined && !await confirmParentCompletion({
      workItem: latestKnownTask,
      nextStatusCategory: resolveWorkflowStatusDefinition({
        ...latestKnownTask,
        workflowStatusId: input.workflowStatusId,
        workItemTypeId: input.workItemTypeId ?? latestKnownTask.workItemTypeId,
      }, configuration)?.category,
      configuration,
      accessToken,
      confirm: (openChildCount) => confirmParentCompletionInBrowser(t, openChildCount),
    })) {
      return CANCELLED_TEAM_ISSUE_UPDATE
    }
    const optimisticTask = applyTaskPatchOptimistically(currentTask, input, configuration)
    /** Returns whether a candidate is the same Team-local Work Item. */
    const matchesTask = (candidate: CanonicalWorkItem) =>
      candidate.id === currentTask.id && candidate.teamId === currentTask.teamId

    await mutateProjectTasks(
      (currentTasks = []) => currentTasks.map((candidate) =>
        matchesTask(candidate) ? optimisticTask : candidate,
      ),
      { revalidate: false },
    )

    try {
      const updatedTask = await guardEnterpriseSession(mutationRequestRunner.run(
        `issue:update:${currentTask.teamId}:${currentTask.id}`,
        JSON.stringify([currentTask.revision, input]),
        (context) => updateTeamIssue(
          currentTask.teamId,
          currentTask.id,
          accessToken,
          {
            ...input,
            expectedRevision: currentTask.revision,
          },
          context,
        ),
      ))
      await mutateProjectTasks(
        (currentTasks = []) => currentTasks.map((candidate) =>
          matchesTask(candidate) ? updatedTask : candidate,
        ),
        { revalidate: false },
      )
      // Revalidate after the optimistic replacement so a Project reassignment
      // removes the item from this Project's list instead of leaving stale data.
      if (input.assignedProjectId !== undefined) {
        // The moved Work Item's attachments leave or join this Project's deliverables.
        refreshProjectDeliverables()
      }
      await mutateProjectTasks()
      await mutateSelectedIssueDetail()
      return updatedTask
    } catch (error) {
      await mutateProjectTasks(
        (currentTasks = []) => currentTasks.map((candidate) =>
          matchesTask(candidate) ? currentTask : candidate,
        ),
        { revalidate: false },
      )
      redirectEnterpriseSessionError(error)
      if (error instanceof TeamIssuesApiError && error.code === 'WorkItemRevisionConflict') {
        await Promise.all([mutateProjectTasks(), mutateSelectedIssueDetail()])
      }
      throw error
    }
  }

  const handleUpdateIssue = async (
    teamId: string,
    issueId: string,
    input: UpdateTeamIssueInput,
  ) => {
    if (!accessToken) {
      return
    }

    const currentIssue = selectedIssueDetail?.issue.id === issueId &&
      selectedIssueDetail.issue.teamId === teamId
      ? selectedIssueDetail.issue
      : tasks.find((issue) => issue.id === issueId && issue.teamId === teamId)

    if (!currentIssue) {
      return
    }

    requireProjectTaskWriteScope(currentIssue)

    setIssueUpdateError(undefined)
    const currentIssueUpdateErrorKey = JSON.stringify([
      currentIssue.teamId,
      currentIssue.id,
    ])

    try {
      return await handleUpdateTask(currentIssue, input)
    } catch (error) {
      redirectEnterpriseSessionError(error)
      if (error instanceof TeamIssuesApiError && error.code === 'WorkItemRevisionConflict') {
        setIssueUpdateError([currentIssueUpdateErrorKey, t('tasks.detail.conflict')])
        await Promise.all([mutateProjectTasks(), mutateSelectedIssueDetail()])
      } else if (error instanceof TeamIssuesApiError && error.code === 'WorkItemOpenChildren') {
        setIssueUpdateError([currentIssueUpdateErrorKey, t('issues.error.openChildren')])
      } else {
        setIssueUpdateError([currentIssueUpdateErrorKey, t('tasks.action.updateError')])
      }

      throw error
    }
  }

  const revalidateAfterBulkOperation = async () => {
    // A bulk move, archive, or restore changes which Work Items' attachments the deliverables
    // list shows. It reloads in the background so its failure delays or fails nothing here.
    refreshProjectDeliverables()
    await Promise.all([
      mutateProjectTasks(),
      mutateSelectedIssueDetail(),
      // A bulk archive, retry, or Undo changes which Work Items the archived list shows.
      refreshArchivedWorkItems(),
    ])
  }

  const handleBulkPreview = async (request: BulkOperationRequest) => {
    if (!accessToken) {
      throw new Error(t('bulk.error'))
    }
    requireBulkOperationWriteScopes(request.items, request.action)

    return guardEnterpriseSession(mutationRequestRunner.run(
      'bulk:preview',
      JSON.stringify(request),
      (context) => previewBulkOperation(accessToken, request, context),
    ))
  }

  const handleBulkApply = async (
    request: BulkOperationRequest,
    preview: BulkOperationPreview,
  ) => {
    if (!accessToken) {
      throw new Error(t('bulk.error'))
    }
    requireBulkOperationWriteScopes(request.items, request.action)

    const operation = await guardEnterpriseSession(mutationRequestRunner.run(
      'bulk:apply',
      JSON.stringify([request, preview.operationToken]),
      (context) => applyBulkOperation(
        accessToken,
        { ...request, operationToken: preview.operationToken },
        context,
      ),
    ))
    await revalidateAfterBulkOperation()
    return operation
  }

  /**
   * Archives or restores one Work Item through a one-item bulk archive operation.
   *
   * @param task - Work Item at the revision the viewer saw.
   * @param archived - True to archive, false to restore.
   */
  const handleArchiveTask = async (task: CanonicalWorkItem, archived: boolean) => {
    if (!accessToken || !workspaceId) {
      throw new Error(t(archived ? 'issues.archive.archiveError' : 'issues.archive.restoreError'))
    }
    requireProjectTaskWriteScope(task)
    try {
      await guardEnterpriseSession(applyWorkItemArchive({
        accessToken,
        archived,
        fallbackErrorMessage: t(archived ? 'issues.archive.archiveError' : 'issues.archive.restoreError'),
        localizeFailure: (code) => {
          const key = readWorkItemArchiveFailureMessageKey(code)
          return key ? t(key) : undefined
        },
        runner: mutationRequestRunner,
        target: task,
        workspaceId,
      }))
    } finally {
      // A failed preview is often a stale revision, so a retry needs the current one. A refresh
      // failure must not hide the archive outcome, which the server already decided.
      await revalidateAfterBulkOperation().catch(() => undefined)
    }
  }

  const handleBulkRetry = async (operationId: string, operation?: BulkOperation) => {
    if (!accessToken) {
      throw new Error(t('bulk.error'))
    }
    const currentOperation = operation
    if (!currentOperation) {
      return denyProjectTaskMutation()
    }
    requireBulkOperationWriteScopes(currentOperation.items, currentOperation.action)

    const nextOperation = await guardEnterpriseSession(mutationRequestRunner.run(
      `bulk:retry:${operationId}`,
      operationId,
      (context) => retryBulkOperation(accessToken, operationId, context),
    ))
    await revalidateAfterBulkOperation()
    return nextOperation
  }

  const handleBulkUndo = async (operationId: string, operation?: BulkOperation) => {
    if (!accessToken) {
      throw new Error(t('bulk.error'))
    }
    const currentOperation = operation
    if (!currentOperation) {
      return denyProjectTaskMutation()
    }
    requireBulkOperationWriteScopes(currentOperation.items, currentOperation.action)

    const nextOperation = await guardEnterpriseSession(mutationRequestRunner.run(
      `bulk:undo:${operationId}`,
      operationId,
      (context) => undoBulkOperation(accessToken, operationId, context),
    ))
    await revalidateAfterBulkOperation()
    return nextOperation
  }

  const handleAddRelation = async (
    issueId: string,
    input: WorkItemRelationEditorInput,
  ) => {
    const teamId = selectedIssueDetail?.issue.id === issueId
      ? selectedIssueDetail.issue.teamId
      : resolvedSelectedIssueTeamId

    if (!accessToken || !teamId) {
      return
    }

    const currentIssue = resolveProjectTaskSnapshot(teamId, issueId)
    if (!currentIssue) return
    requireProjectTaskWriteScope(currentIssue)

    const graphRevision = readSelectedRelationGraphRevision(selectedIssueDetail, issueId, t)
    const replacesParent = input.type === 'parent' &&
      (selectedIssueDetail?.relations ?? []).some((relation) => relation.type === 'parent')

    try {
      if (replacesParent) {
        await mutationRequestRunner.run(
          `issue:relation:parent:${teamId}:${issueId}`,
          JSON.stringify([graphRevision, input.targetWorkItemId]),
          (context) => replaceWorkItemParent(
            teamId,
            issueId,
            accessToken,
            { parentWorkItemId: input.targetWorkItemId, expectedGraphRevision: graphRevision },
            context,
          ),
        )
      } else {
        await mutationRequestRunner.run(
          `issue:relation:create:${teamId}:${issueId}`,
          JSON.stringify([graphRevision, input]),
          (context) => createWorkItemRelation(
            teamId,
            issueId,
            accessToken,
            { ...input, expectedGraphRevision: graphRevision },
            context,
          ),
        )
      }
      // A parent link moves the Work Item in the hierarchy, so its WBS number and roll-ups change.
      await Promise.all([mutateSelectedIssueDetail(), mutateProjectHierarchies()])
    } catch (error) {
      redirectEnterpriseSessionError(error)
      await refreshRelationDetailAfterConflict(error, mutateSelectedIssueDetail)
      throw error
    }
  }

  const handleDeleteRelation = async (
    issueId: string,
    relation: WorkItemRelation,
  ) => {
    const teamId = selectedIssueDetail?.issue.id === issueId
      ? selectedIssueDetail.issue.teamId
      : resolvedSelectedIssueTeamId

    if (!accessToken || !teamId) {
      return
    }

    const currentIssue = resolveProjectTaskSnapshot(teamId, issueId)
    if (!currentIssue) return
    requireProjectTaskWriteScope(currentIssue)

    const graphRevision = readSelectedRelationGraphRevision(selectedIssueDetail, issueId, t)

    try {
      await mutationRequestRunner.run(
        `issue:relation:delete:${teamId}:${issueId}`,
        JSON.stringify([graphRevision, relation.type, relation.targetWorkItemId]),
        (context) => deleteWorkItemRelation(
          teamId,
          issueId,
          accessToken,
          {
            expectedGraphRevision: graphRevision,
            targetWorkItemId: relation.targetWorkItemId,
            type: relation.type,
          },
          context,
        ),
      )
      // A parent link moves the Work Item in the hierarchy, so its WBS number and roll-ups change.
      await Promise.all([mutateSelectedIssueDetail(), mutateProjectHierarchies()])
    } catch (error) {
      redirectEnterpriseSessionError(error)
      await refreshRelationDetailAfterConflict(error, mutateSelectedIssueDetail)
      throw error
    }
  }

  /** Resolves one dependency endpoint to its current Team-qualified Project ownership. */
  const resolveScheduleDependencyTarget = (endpoint: WorkItemDependencyEndpoint) => {
    const task = resolveProjectTaskSnapshot(endpoint.teamId, endpoint.workItemId)
    if (task) return task
    const planningWorkItem = planningSnapshot?.workItems.find((item) =>
      item.teamId === endpoint.teamId && item.id === endpoint.workItemId
    )
    return planningWorkItem
      ? {
          assignedProjectId: planningWorkItem.projectId,
          teamId: planningWorkItem.teamId,
        }
      : undefined
  }

  /** Rejects dependency changes unless every endpoint has an exact writable scope. */
  const requireScheduleDependencyWriteScopes = (
    endpoints: readonly WorkItemDependencyEndpoint[],
  ) => {
    if (endpoints.every((endpoint) => {
      const target = resolveScheduleDependencyTarget(endpoint)
      return target !== undefined && canMutateProjectTaskTarget(target)
    })) return
    denyProjectTaskMutation()
  }

  /** Guards one direct schedule preview against the current Work Item ownership scope. */
  const handlePreviewScheduleChange = (
    task: CanonicalWorkItem,
    operation: Parameters<typeof scheduleMutations.previewScheduleChange>[1],
  ) => {
    requireProjectTaskWriteScope(task)
    return scheduleMutations.previewScheduleChange(task, operation)
  }

  /** Guards one confirmed schedule mutation against the current Work Item ownership scope. */
  const handleConfirmScheduleChange = (
    task: CanonicalWorkItem,
    operation: Parameters<typeof scheduleMutations.confirmScheduleChange>[1],
    preview: Parameters<typeof scheduleMutations.confirmScheduleChange>[2],
  ) => {
    requireProjectTaskWriteScope(task)
    return scheduleMutations.confirmScheduleChange(task, operation, preview)
  }

  /** Guards creation of a canonical dependency across both endpoint scopes. */
  const handleCreateScheduleDependency = async (input: WorkItemDependencyCreateDraft) => {
    requireScheduleDependencyWriteScopes([input.predecessor, input.successor])
    await scheduleMutations.createScheduleDependency(input)
  }

  /** Guards deletion of a canonical dependency across both endpoint scopes. */
  const handleDeleteScheduleDependency = async (
    dependency: Parameters<typeof scheduleMutations.deleteScheduleDependency>[0],
  ) => {
    requireScheduleDependencyWriteScopes([
      dependency.predecessor,
      dependency.successor,
    ])
    await scheduleMutations.deleteScheduleDependency(dependency)
  }

  /** Guards edits to a canonical dependency across both endpoint scopes. */
  const handleUpdateScheduleDependency = async (
    dependency: Parameters<typeof scheduleMutations.updateScheduleDependency>[0],
    patch: Parameters<typeof scheduleMutations.updateScheduleDependency>[1],
  ) => {
    requireScheduleDependencyWriteScopes([
      dependency.predecessor,
      dependency.successor,
    ])
    await scheduleMutations.updateScheduleDependency(dependency, patch)
  }

  const canMutateProjectTasks = taskViewController.writableProjectScopes.some((scope) =>
    scope.projectId === projectId
  )
  const canCreateProjectTask = Boolean(creationTeam) && creationTeam !== undefined &&
    canMutateProjectTaskTarget({
      assignedProjectId: projectId,
      teamId: creationTeam.id,
    }) && Object.keys(
    workItemConfigurationLoadResult.configurationsByTeam,
  ).length > 0
  const projectTaskViewState = taskViewDefinitionToProjectState(
    taskViewController.effectiveDefinition,
  )
  const taskViewOptions = taskViewController.views.map(createTaskViewOption)
  const activeTaskViewOption = taskViewController.activeSavedView
    ? createTaskViewOption(taskViewController.activeSavedView)
    : undefined
  /**
   * Applies presentation settings from the toolbar or a layout to the effective task view.
   *
   * @param settings - Next presentation settings.
   */
  const changeTaskViewPresentation = (settings: TaskViewPresentationSettings) => {
    taskViewController.setEffectiveDefinition(
      presentationSettingsToTaskViewDefinition(
        taskViewController.effectiveDefinition,
        settings,
      ),
    )
  }
  const taskViewToolbar = (
    <>
    <TaskViewToolbar
      builtInName={t('tasks.tab.table')}
      canManageShared={taskViewController.canManageShared}
      canSetProjectDefault={taskViewController.canSetProjectDefault}
      canWrite={taskViewController.canWrite}
      columnOptions={taskViewFieldOptions}
      errorMessage={taskViewController.errorMessage}
      groupOptions={taskViewGroupOptions}
      sortOptions={taskViewSortOptions}
      isDirty={taskViewController.isDirty}
      isSaving={taskViewController.isSaving}
      migrationWarnings={taskViewController.migrationWarnings.map(
        formatTaskViewMigrationWarning,
      )}
      onCopyLink={taskViewController.copyPermalink}
      onDelete={taskViewController.deleteView}
      onDuplicate={taskViewController.duplicateView}
      onPatchPreference={taskViewController.patchPreference}
      onReset={taskViewController.resetOverrides}
      onSaveAs={taskViewController.saveAs}
      onSelectView={taskViewController.selectView}
      onSettingsChange={changeTaskViewPresentation}
      onUpdate={taskViewController.activeSavedView?.canEdit
        ? taskViewController.updateActiveView
        : undefined}
      selectedView={activeTaskViewOption}
      settings={taskViewDefinitionToPresentationSettings(
        taskViewController.effectiveDefinition,
      )}
      supportsColumnLayoutMetadata={projectTaskViewState.activeTab === 'table'}
      supportsEmptyGroups={projectTaskViewState.activeTab === 'board'}
      supportsLayoutPresentation={projectTaskViewState.activeTab === 'table' ||
        projectTaskViewState.activeTab === 'board'}
      supportsOutline={projectTaskViewState.activeTab === 'table' ||
        projectTaskViewState.activeTab === 'gantt'}
      supportsKeyboardSelection
      teams={taskViewTeams}
      t={t}
      views={taskViewOptions}
    />
    {isProjectOutlineShown ? (
      <WorkItemOutlineNotice
        failedTeamCount={projectHierarchies?.errorsByTeam.size ?? (projectHierarchiesError ? 1 : 0)}
        isLoading={isProjectHierarchiesLoading}
        isRetrying={isProjectHierarchiesValidating}
        onRetry={() => void mutateProjectHierarchies()}
        t={t}
        testId="project-task-outline"
      />
    ) : null}
    <ArchivedWorkItemsPanelContainer
      accessToken={accessToken}
      canRestore={canMutateProjectTaskTarget}
      key={projectId}
      locale={locale}
      onRestore={canMutateProjectTasks && workspaceId
        ? (task) => handleArchiveTask(task, false)
        : undefined}
      scope={projectId ? { kind: 'project', id: projectId } : undefined}
      t={t}
    />
    </>
  )

  const aiSummaryAssistanceEnabled = isAiAssistanceTaskEnabled?.('summary') ?? false
  const aiPlanningAssistanceEnabled = isAiAssistanceTaskEnabled?.('planning') ?? aiAssistanceUiEnabled

  return (
    <TaskScreen
      key={taskScopeKey}
      scheduleWindowNavigation={scheduleWindowNavigation}
      aiAssistanceEnabled={aiPlanningAssistanceEnabled}
      softwareFactoryEnabled={softwareFactoryEnabled}
      aiSummaryAssistanceEnabled={aiSummaryAssistanceEnabled}
      renderAiAssistance={taskDetailAiAssistanceRenderer}
      workspaceId={workspaceId}
      initialTab={requestedTaskTab}
      configurationErrorMessage={configurationErrorMessage}
      accessToken={accessToken}
      workspaceCalendarPolicy={workspaceCalendarPolicy}
      workspaceCalendarPeriods={workspaceCalendar.settings}
      workspaceCalendarErrorMessage={
        // A failed Team or Project calendar read is shown, not hidden behind the Workspace calendar.
        projectWorkCalendarError
          ? t('tasks.workspaceCalendar.scopedError')
          // A loaded Team or Project calendar is what dates use, not the Monday-to-Friday fallback.
          : workspaceCalendarErrorKey === 'tasks.workspaceCalendar.error' && projectWorkCalendar?.resolvedPolicy
            ? t('tasks.workspaceCalendar.scopedFallbackError')
            : workspaceCalendarErrorKey ? t(workspaceCalendarErrorKey) : undefined
      }
      onRetryWorkspaceCalendar={projectWorkCalendarError ? () => void mutateProjectWorkCalendar() : workspaceCalendar.retry}
      onAuthenticatedApiError={(error) => {
        redirectEnterpriseSessionError(error)
      }}
      activeTaskViewId={taskViewController.activeSavedView?.id}
      isLoading={isLoading}
      isProjectQuickAccess={interactionTeamId
        ? isProjectQuickAccess({ projectId, teamId: interactionTeamId })
        : false}
      isProjectQuickAccessSaving={isQuickAccessLoading || isQuickAccessSaving}
      isRelationCandidatesLoading={Boolean(relationCandidatesKey && isRelationCandidatesLoading)}
      isPlanningLoading={isPlanningDependencyLoading}
      isTaskViewLoading={taskViewController.isLoading}
      locale={locale}
      activeProjectTeamId={interactionTeamId}
      onCreateTask={canCreateProjectTask ? handleCreateTask : undefined}
      onCreateTaskDirtyChange={reportCreateTaskDirty}
      onRetryTasks={canRetryTaskQueries
        ? () => {
            void Promise.all([
              mutateProjectTasks(),
              mutateSelectedIssueDetail(),
              ...(issueLinkCandidatesKey ? [mutateIssueLinkCandidates()] : []),
            ]).catch(() => undefined)
          }
        : undefined}
      onCommentDraftDirtyChange={reportCommentDraftDirty}
      canCorrectActualDates={canCorrectTaskActualDates}
      canManageExternalLinks={canManageWorkspaceStructure(user)}
      canMutateTask={canMutateProjectTaskTarget}
      onAddRelation={canMutateProjectTasks ? handleAddRelation : undefined}
      assigneeErrorMessage={projectMembersErrorMessage}
      assigneeOptions={activeProjectMembers}
      canAccessTriage={canAccessTriage}
      canManageProjectMembers={canManageProjectMembers}
      projectCharterPanel={(
        <>
          <ProjectCharterSection
            accessToken={accessToken}
            canDecideProposal={canMutateContent && isWorkspaceAdministrator}
            canEdit={canEditProjectCharter}
            canMutate={canMutateContent}
            draftStore={projectCharterDraftStore}
            enabled={Boolean(user && !currentUserError)}
            members={projectCharterCandidates}
            projectId={projectId}
            t={t}
            teamId={interactionTeamId}
            onSessionError={(error, requestAccessToken) => {
              // A late failure of a request sent with a token that was replaced since, such as one
              // from before signing in again, must not clear the current session.
              if (isSameAuthSessionToken(getAuthSession()?.accessToken, requestAccessToken)) {
                redirectEnterpriseSessionError(error)
              }
            }}
          />
          <ProjectRaidLogSection
            accessToken={accessToken}
            canEdit={canMutateProjectTasks}
            canMutate={canMutateContent}
            enabled={Boolean(user && !currentUserError)}
            ownerOptions={raidOwnerOptions}
            projectId={projectId}
            t={t}
            teamId={interactionTeamId}
            onSessionError={(error, requestAccessToken) => {
              // Same rule as the charter: only a failure of the current session's token signs out.
              if (isSameAuthSessionToken(getAuthSession()?.accessToken, requestAccessToken)) {
                redirectEnterpriseSessionError(error)
              }
            }}
          />
          <ProjectDecisionLogSection
            accessToken={accessToken}
            canMutate={canMutateContent}
            enabled={Boolean(user && !currentUserError)}
            locale={locale}
            memberOptions={raidOwnerOptions}
            projectId={projectId}
            t={t}
            teamId={interactionTeamId}
          />
        </>
      )}
      canManageScheduleDependencyEndpoint={canManageScheduleDependencyEndpoint}
      collaboration={collaboration}
      collaborationRoute={
        {
          collaborationTab,
          focusedContextItemId,
          focusedSourceId,
          focusedSourceKind,
          focusedActivityEventId,
          onCollaborationTabChange: handleCollaborationTabChange,
          onCollaborationSourceChange: handleCollaborationSourceChange,
          onCollaborationDecisionChange: handleCollaborationDecisionChange,
        } satisfies IssueCollaborationRoute
      }
      currentUserProjectKey={currentUserProjectKey}
      artifacts={issueArtifacts}
      currentWorkspaceMemberKey={workspaceAccess?.currentMember.memberKey}
      detailErrorMessage={detailErrorMessage}
      defaultCreateTaskOpen={isCreateTaskRequested}
      focusedCommentId={focusedCommentId}
      focusedRootCommentId={focusedRootCommentId}
      initialSelectedTaskId={resolvedSelectedIssue?.id}
      selectedIssueId={selectedIssueId}
      isAssigneeOptionsLoading={Boolean(projectMembersKey && isProjectMembersLoading)}
      isProjectUsersLoading={Boolean(projectUsersKey && isProjectUsersLoading)}
      isSelectedIssueDetailLoading={Boolean(issueDetailKey && isSelectedIssueDetailLoading)}
      isSystemAdmin={user?.isSystemAdmin}
      onLoadMoreProjectUsers={canManageProjectMembers ? handleLoadMoreProjectUsers : undefined}
      onProjectUserQueryChange={canManageProjectMembers ? setProjectUserQuery : undefined}
      onProjectQuickAccessToggle={handleProjectQuickAccessToggle}
      onRemoveProjectMember={canManageProjectMembers ? handleRemoveProjectMember : undefined}
      onDeleteRelation={canMutateProjectTasks ? handleDeleteRelation : undefined}
      onSelectedIssueChange={handleSelectedIssueChange}
      onUpdateIssue={canMutateProjectTasks ? handleUpdateIssue : undefined}
      onUpdateTask={canMutateProjectTasks ? handleUpdateTask : undefined}
      onPreviewScheduleChange={canMutateProjectTasks
        ? handlePreviewScheduleChange
        : undefined}
      onConfirmScheduleChange={canMutateProjectTasks
        ? handleConfirmScheduleChange
        : undefined}
      onCreateScheduleDependency={canMutateProjectTasks && accessToken && planningSnapshot &&
          !planningErrorMessage && !isPlanningDependencyLoading
        ? handleCreateScheduleDependency
        : undefined}
      onDeleteScheduleDependency={canMutateProjectTasks && accessToken && planningSnapshot &&
          !planningErrorMessage && !isPlanningDependencyLoading
        ? handleDeleteScheduleDependency
        : undefined}
      onRetryPlanning={planningErrorMessage
        ? () => void Promise.all([mutatePlanning(), mutatePlanningProjectRoles()])
            .then(() => {
              setScheduleRefreshError(undefined)
            })
            .catch(() => undefined)
        : undefined}
      onUpdateScheduleDependency={canMutateProjectTasks && accessToken && planningSnapshot &&
          !planningErrorMessage && !isPlanningDependencyLoading
        ? handleUpdateScheduleDependency
        : undefined}
      planningErrorMessage={planningErrorMessage}
      planningSnapshot={planningSnapshot}
      onUpdateProjectMember={canManageProjectMembers ? handleUpdateProjectMember : undefined}
      onArchiveTask={canMutateProjectTasks && workspaceId ? handleArchiveTask : undefined}
      onBulkApply={canMutateProjectTasks && workspaceId ? handleBulkApply : undefined}
      onBulkPreview={canMutateProjectTasks && workspaceId ? handleBulkPreview : undefined}
      onBulkRetry={canMutateProjectTasks && workspaceId ? handleBulkRetry : undefined}
      onBulkUndo={canMutateProjectTasks && workspaceId ? handleBulkUndo : undefined}
      projectId={projectId}
      projectDeliverables={projectDeliverables}
      projectFiles={projectFiles}
      projectMembers={projectMembers}
      projectMembersErrorMessage={projectPermissionsErrorMessage}
      projectName={projectName}
      projectUserQuery={projectUserQuery}
      projectUsers={projectUsers}
      projectUsersErrorMessage={projectUsersErrorMessage}
      projectUsersNextToken={projectUsersNextToken}
      relationCandidates={relationCandidates}
      relationCandidatesErrorMessage={relationCandidatesErrorMessage}
      selectedIssueDetail={selectedIssueDetail}
      selectedIssueDetailUnavailable={selectedIssueDetailScopeMismatch || hasUnavailableCommentOwner}
      suppressIssueFallback={suppressIssueFallback}
      projectCustomerImpact={projectCustomerImpactKey ? projectCustomerImpact : undefined}
      resolvedConfiguration={listConfigurationTeamId ? resolvedConfiguration : undefined}
      resolvedConfigurationsByTeam={workItemConfigurationLoadResult.configurationsByTeam}
      configurationFailedTeamIds={failedConfigurationTeamIds}
      onRetryConfigurations={() => void mutateWorkItemConfigurations()}
      taskErrorMessage={taskErrorMessage}
      taskViewToolbar={taskViewToolbar}
      taskViewDefinition={taskViewController.effectiveDefinition}
      onTaskViewPresentationChange={changeTaskViewPresentation}
      taskViewPresentation={taskViewDefinitionToPresentationSettings(
        taskViewController.effectiveDefinition,
      )}
      outline={projectOutline}
      tasks={tasks}
      teamName={interactionTeam?.name}
      teams={teams}
      userInitial={userInitial}
      viewState={projectTaskViewState}
      onViewStateChange={(nextViewState) => {
        taskViewController.setEffectiveDefinition(
          projectStateToTaskViewDefinition(
            taskViewController.effectiveDefinition,
            nextViewState,
          ),
        )
      }}
      workspaceMembers={workspaceAccess?.members ?? emptyWorkspaceMembers}
    />
  )
}
