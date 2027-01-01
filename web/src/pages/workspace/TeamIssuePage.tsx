import { useSWRConfig } from 'swr'
import {
  type TaskViewScope,
  type WorkItemRelation,
  type WorkItemDependencyEndpoint,
  type BulkOperationRequest,
} from '@mukuroji/contracts'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  Link,
  matchPath,
  useBlocker,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router'
import {
  canManageWorkspaceStructure,
  canMutateWorkspaceContent,
  type CurrentUser,
} from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { resolveEnterpriseSessionErrorsAction } from '../../auth/enterpriseSessionErrors'
import { clearAuthSession, getAuthSession, type AuthSession } from '../../auth/session'
import { aiAssistanceUiEnabled } from '../../features/ai-assistance/model/aiAssistanceRollout'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createBulkOperationHandlers } from '../../bulk-operations/mutations/createBulkOperationHandlers'
import { readWorkItemArchiveFailureMessageKey } from '../../bulk-operations/model/workItemArchive'
import { applyWorkItemArchive } from '../../bulk-operations/mutations/workItemArchive'
import { ArchivedWorkItemsPanelContainer } from '../../issues/ui/ArchivedWorkItemsPanelContainer'
import { useArchivedWorkItemsRefresh } from '../../issues/queries/useArchivedWorkItems'
import { type FileArtifactScope, useFileArtifacts } from '../../files/mutations/useFileArtifacts'
import { createTranslator, getInitialLocale, type Locale } from '../../shared/i18n/i18n'
import {
  createTeamIssue,
  TeamIssuesApiError,
  type CreateTeamIssueInput,
  type TeamIssue,
  type UpdateTeamIssueInput,
  updateTeamIssue,
} from '../../issues/api'
import {
  keepCreatedTeamIssue,
  useTeamIssueDetail,
  useTeamIssues,
} from '../../issues/queries/useWorkItems'
import { describeScopedWorkItemListError } from '../../issues/model/workItemListError'
import { useIssueCollaboration } from '../../issues/mutations/useIssueCollaboration'
import {
  confirmParentCompletion,
  confirmParentCompletionInBrowser,
  confirmParentsCompletion,
} from '../../issues/mutations/confirmParentCompletion'
import { CANCELLED_TEAM_ISSUE_UPDATE } from '../../issues/model/teamIssueUpdateOutcome'
import { useTeamWorkItemHierarchyMove } from '../../issues/mutations/useTeamWorkItemHierarchyMove'
import { useTeamWorkItemHierarchyRefresh } from '../../issues/mutations/useTeamWorkItemHierarchyRefresh'
import {
  applyIssueCollaborationTabToSearchParams,
  applyIssueCollaborationDecisionToSearchParams,
  applyIssueCollaborationSourceToSearchParams,
  resolveIssueCollaborationTab,
  type IssueCollaborationRoute,
  type IssueCollaborationTab,
} from '../../issues/model/collaborationTabs'
import { readIssueSourceKind } from '../../issues/model/contextSources'
import {
  canManagePlanningWorkItem,
  canManagePlanningWorkItemDependencyEndpoint,
  createPlanningAccessSnapshot,
} from '../../planning/model/permissions'
import {
  createWorkItemDependencyMutationController,
} from '../../planning/mutations/createWorkItemDependencyMutationController'
import { usePlanningSnapshot } from '../../planning/queries/usePlanningSnapshot'
import {
  type ProjectDirectoryTeam,
  type ProjectMember,
  type ProjectMemberRole,
} from '../../projects/api'
import { useProjectDirectory } from '../../projects/queries/useProjectDirectory'
import {
  useActiveProjectMembers,
  usePlanningProjectRoles,
} from '../../projects/queries/useProjectMembers'
import { createTeamIssuesPath } from '../../shared/routing/paths'
import { resolveCurrentMemberKey } from '../../workspace/model/currentMemberKey'
import { useWorkspaceAccess } from '../../workspace/queries/useWorkspaceAccess'
import {
  useWorkspaceCalendarSettings,
  workspaceCalendarErrorMessageKey,
} from '../../workspace/queries/useWorkspaceCalendarSettings'
import { createWorkspaceTaskScheduleCalendarPolicy } from '../../tasks/model/taskSchedule'
import { useOptionalWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'
import {
  createWorkItemRelation,
  deleteWorkItemRelation,
  replaceWorkItemParent,
} from '../../work-items/api'
import { useWorkItemConfiguration } from '../../work-items/queries/useWorkItemConfigurations'
import {
  useTeamWorkItemHierarchy,
} from '../../work-items/queries/useTeamWorkItemHierarchy'
import { type WorkItemRelationEditorInput } from '../../work-items/ui/WorkItemRelationsEditor'
import {
  readSelectedRelationGraphRevision,
  refreshRelationDetailAfterConflict,
  resolveWorkflowStatusDefinition,
  resolveWorkItemTypeWorkflowStatuses,
} from '../../work-items/model/workItemDisplay'
import {
  createBuiltInTaskViewDefinition,
  filterTaskViewAudienceTeams,
  presentationSettingsToTaskViewDefinition,
  taskViewDefinitionToPresentationSettings,
  taskViewDefinitionToTeamState,
  teamStateToTaskViewDefinition,
} from '../../task-views/model/taskViewSurfaceState'
import { preserveTaskViewUrlState } from '../../task-views/model/taskViewUrlState'
import { useTaskViewController } from '../../task-views/mutations/useTaskViewController'
import { canWriteTaskViewWorkItem } from '../../task-views/model/taskViewWorkItemPermission'
import { TaskViewToolbar, type TaskViewFieldOption } from '../../task-views/ui/TaskViewToolbar'
import {
  createTaskViewOption,
  formatTaskViewMigrationWarning,
} from '../../task-views/ui/taskViewToolbarAdapter'
import { TeamIssueScreen } from '../../issues/ui/TeamIssueScreen'
import { createWorkItemListScheduleMutations } from '../../tasks/mutations/createWorkItemListScheduleMutations'
import {
  emptyWorkspaceMembers,
  type TeamIssueCreateValues,
  type TeamIssueHierarchyPlacement,
} from '../../issues/ui/teamIssueScreenShared'
import { WORK_ITEM_EFFORT_COLUMN_FIELDS, isWorkItemEffortColumnField } from '../../work-items/model/workItemEffort'
import type { TaskViewPresentationSettings } from '../../task-views/model/taskViewPresentation'
import { revalidateWorkItemKeyPrefixes } from '../../issues/queries/workItemKeyPrefixesCache'

const emptyTeams: ProjectDirectoryTeam[] = []

const emptyIssues: TeamIssue[] = []

const emptyMembers: ProjectMember[] = []

const emptyProjectRoles: Readonly<Record<string, ProjectMemberRole>> = {}

const taskViewBuiltInFields = [
  'title',
  'status',
  'assignee',
  'dueDate',
  'priority',
  'workItemType',
  'project',
  'team',
]

/**
 * Tells whether a request's failure still belongs to the session on this page.
 *
 * The session a request was sent with stays the same session when a refresh renews its access
 * token, which keeps its refresh token, and when a refused refresh or a sign-out ends it, which
 * leaves no session. Signing in again, as the same account or another, gives a session with new
 * tokens, so a request sent before it does not speak for it.
 *
 * @param sent - Session signed in when the request was sent.
 * @param current - Session signed in now.
 * @returns Whether the request's failure can act on the current session.
 */
function isSentSessionCurrentOrEnded(sent: AuthSession | null, current: AuthSession | null): boolean {
  if (!sent) return false
  if (!current) return true
  if (current.accessToken === sent.accessToken) return true
  return Boolean(sent.refreshToken) && current.refreshToken === sent.refreshToken
}

/** The route this page serves, which names the Team whose page is on screen. */
const teamIssuesRoutePattern = '/teams/:teamId/issues'

/** Columns that only the table shows, without filters, sorting, or grouping. */
const taskViewDisplayOnlyColumns = ['baselineEndDelayDays']

/**
 * Resolves the Team Issue the URL asks for.
 *
 * The list does not decide: a Work Item it leaves out, such as one created a moment ago or one past
 * the list limit, still opens, and its own detail read decides whether the Team has it.
 *
 * @param requestedIssueId - The Work Item the URL names, if any.
 * @returns The Work Item to open, or nothing when the URL names none.
 */
function resolveTeamIssueSelectionId(requestedIssueId: string | undefined) {
  // Each Work Item opens as its own page, so nothing is selected until one is asked for.
  return requestedIssueId?.trim() || undefined
}

/**
 * Reads the key the router gave the current history entry, which changes whenever the person moves to another page.
 *
 * @returns The entry key, or nothing when the entry has none.
 */
function readHistoryEntryKey(): string | undefined {
  const state: unknown = window.history.state
  if (typeof state !== 'object' || state === null || !('key' in state)) return undefined
  return typeof state.key === 'string' ? state.key : undefined
}

/**
 * Cognito 認証後に表示するチーム所有 Issue ページです。
 */
export function TeamIssuePage() {
  const workspaceRouteContext = useOptionalWorkspaceRouteContext()
  const location = useLocation()
  const navigate = useNavigate()
  const params = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const [mutationRequestRunner] = useState(() => createMutationRequestRunner())
  const refreshArchivedWorkItems = useArchivedWorkItemsRefresh()
  const teamId = params.teamId ?? 'core-team'
  const [session] = useState(() => getAuthSession())
  const [locale] = useState<Locale>(() => getInitialLocale())
  const [authenticatedApiError, setAuthenticatedApiError] = useState<unknown>()
  const commentDraftDirtyRef = useRef(false)
  const commentDraftDirtyScopeRef = useRef<string | undefined>(undefined)
  // Text typed into the create form, so leaving the page asks first as the old Project list did.
  const createDraftDirtyRef = useRef(false)
  const [isCreateDraftDirty, setIsCreateDraftDirty] = useState(false)
  const requestedIssueId = searchParams.get('issueId')?.trim() || undefined
  const focusedCommentId = searchParams.get('commentId')?.trim() || undefined
  const focusedRootCommentId = searchParams.get('rootCommentId')?.trim() || undefined
  const focusedContextItemId = searchParams.get('contextItemId')?.trim() || undefined
  const focusedSourceId = searchParams.get('sourceId')?.trim() || undefined
  const focusedSourceKind = readIssueSourceKind(searchParams.get('sourceKind'))
  const focusedActivityEventId = searchParams.get('activityEventId')?.trim() || undefined
  const requestedCollaborationTab = searchParams.get('collaborationTab')
  const collaborationTab = resolveIssueCollaborationTab({
    requestedTab: requestedCollaborationTab,
    focusedContextItemId,
    focusedSourceId,
    focusedActivityEventId,
  })
  const isCreateIssueRequested = searchParams.get('create') === '1'
  const createValues = useMemo(() => readTeamIssueCreateValues(searchParams), [searchParams])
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
  const {
    data: planningSnapshot,
    error: planningError,
    isLoading: isPlanningSnapshotLoading,
    key: planningKey,
    mutate: mutatePlanning,
  } = usePlanningSnapshot(accessToken, Boolean(user && !currentUserError))
  // New Work Items and the Gantt chart use the Workspace calendar; a failed read keeps the default and
  // shows a notice with a retry.
  const workspaceCalendar = useWorkspaceCalendarSettings(accessToken, Boolean(user && !currentUserError))
  const workspaceCalendarErrorKey = workspaceCalendarErrorMessageKey(workspaceCalendar)
  const workspaceCalendarPolicy = useMemo(
    // After a failed first read the default calendar is used, and after a failed reload the
    // calendar loaded earlier stays in use, as the notice says.
    () => workspaceCalendar.settings || workspaceCalendar.error
      ? createWorkspaceTaskScheduleCalendarPolicy(workspaceCalendar.settings)
      : undefined,
    [workspaceCalendar.settings, workspaceCalendar.error],
  )
  const {
    data: teams = emptyTeams,
    error: projectDirectoryError,
    isLoading: isProjectDirectoryLoading,
  } = useProjectDirectory({
    accessToken,
    enabled: Boolean(user && !currentUserError),
    locale,
  })
  const projectScopes = useMemo(
    () => teams.flatMap((team) => team.projects.map((project) => ({
      teamId: team.id,
      projectId: project.id,
    }))),
    [teams],
  )
  const currentUserProjectKey = resolveCurrentUserProjectKey(user)
  const {
    data: projectRolesResult,
    error: projectRolesError,
    isLoading: isProjectRolesLoading,
    key: projectRolesKey,
    mutate: mutateProjectRoles,
  } = usePlanningProjectRoles(
    accessToken,
    currentUserProjectKey,
    projectScopes,
    Boolean(
      user &&
      !currentUserError &&
      !isProjectDirectoryLoading &&
      !user.isSystemAdmin &&
      canMutateWorkspaceContent(user)
    ),
  )
  const projectRoles = projectRolesResult?.roles ?? emptyProjectRoles
  const planningAccess = useMemo(
    () => createPlanningAccessSnapshot(teams, projectRoles, planningSnapshot?.viewerTeamGrants),
    [planningSnapshot?.viewerTeamGrants, projectRoles, teams],
  )
  const activeTeam = teams.find((team) => team.id === teamId)
  const {
    data: listedIssues = emptyIssues,
    error: issueError,
    isLoading: isIssuesLoading,
    mutate: mutateIssues,
    key: issuesKey,
  } = useTeamIssues(accessToken, teamId, Boolean(user && !currentUserError), true)
  const {
    data: resolvedConfiguration,
    error: workItemConfigurationError,
    isLoading: isWorkItemConfigurationLoading,
    mutate: mutateWorkItemConfiguration,
  } = useWorkItemConfiguration(
    accessToken,
    teamId,
    Boolean(user && !currentUserError),
  )
  const issues = listedIssues
  const resolvedSelectedIssueId = resolveTeamIssueSelectionId(requestedIssueId)
  const resolvedSelectedIssue = issues.find((issue) => issue.id === resolvedSelectedIssueId)
  const commentDraftPrincipalKey = user?.username ?? user?.attributes.email ?? ''
  const commentDraftWorkspaceKey = user?.attributes['custom:workspace_id'] ??
    user?.attributes['custom:directory_id'] ?? ''
  const archiveWorkspaceId = commentDraftWorkspaceKey.trim()
  const commentDraftScopeKey = JSON.stringify([
    teamId,
    resolvedSelectedIssueId ?? '',
    commentDraftPrincipalKey,
    commentDraftWorkspaceKey,
  ])
  const [commentDraftDirtyState, setCommentDraftDirtyState] = useState({
    isDirty: false,
    scopeKey: commentDraftScopeKey,
  })
  const isCommentDraftDirty = commentDraftDirtyState.isDirty &&
    commentDraftDirtyState.scopeKey === commentDraftScopeKey
  const navigationBlocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (getAuthSession() && createDraftDirtyRef.current &&
      currentLocation.pathname !== nextLocation.pathname) return true
    if (!getAuthSession() || !commentDraftDirtyRef.current ||
      commentDraftDirtyScopeRef.current !== commentDraftScopeKey) return false
    if (currentLocation.pathname !== nextLocation.pathname) return true
    const nextIssueId = resolveTeamIssueSelectionId(
      new URLSearchParams(nextLocation.search).get('issueId') ?? undefined,
    )
    return nextIssueId !== resolvedSelectedIssueId
  })
  /** Reports comment input only while its exact Team Issue scope is current. */
  const reportCommentDraftDirty = useCallback((isDirty: boolean, issueId = resolvedSelectedIssueId) => {
    const reportedScopeKey = JSON.stringify([
      teamId,
      issueId ?? '',
      commentDraftPrincipalKey,
      commentDraftWorkspaceKey,
    ])
    if (reportedScopeKey !== commentDraftScopeKey) return
    commentDraftDirtyRef.current = isDirty
    commentDraftDirtyScopeRef.current = commentDraftScopeKey
    setCommentDraftDirtyState({ isDirty, scopeKey: commentDraftScopeKey })
  }, [commentDraftPrincipalKey, commentDraftScopeKey, commentDraftWorkspaceKey, resolvedSelectedIssueId, teamId])
  /**
   * Records whether the create form holds typed text.
   *
   * @param isDirty - Whether the title or the description holds text.
   */
  const reportCreateDraftDirty = useCallback((isDirty: boolean) => {
    // A create form left behind by a Team switch can still report, when its send fails late;
    // only the form of the Team on screen now speaks for the page.
    if (matchPath(teamIssuesRoutePattern, window.location.pathname)?.params.teamId !== teamId) return
    createDraftDirtyRef.current = isDirty
    setIsCreateDraftDirty(isDirty)
  }, [teamId])
  useEffect(() => {
    if (navigationBlocker.state !== 'blocked') return
    // The create form stays on screen while the Work Item changes within the Team's page, so only a
    // move to another page leaves its text; a move that only leaves a comment keeps it guarded.
    const leavesCreateDraft = createDraftDirtyRef.current &&
      navigationBlocker.location.pathname !== location.pathname
    const message = leavesCreateDraft ? 'tasks.create.discardConfirm' : 'collaboration.composer.discardConfirm'
    if (window.confirm(createTranslator(locale)(message))) {
      if (leavesCreateDraft) reportCreateDraftDirty(false)
      if (commentDraftDirtyRef.current) {
        reportCommentDraftDirty(false)
        commentDraftDirtyScopeRef.current = undefined
      }
      navigationBlocker.proceed()
    } else {
      navigationBlocker.reset()
    }
  }, [locale, location.pathname, navigationBlocker, reportCommentDraftDirty, reportCreateDraftDirty])
  /** Confirms a local Issue selection before the action registry mutates focus or ownership. */
  const confirmCommentDraftIssueChange = useCallback((nextIssueId: string) => {
    if (!commentDraftDirtyRef.current ||
      commentDraftDirtyScopeRef.current !== commentDraftScopeKey ||
      nextIssueId === resolvedSelectedIssueId) return true
    if (!window.confirm(createTranslator(locale)('collaboration.composer.discardConfirm'))) {
      return false
    }
    reportCommentDraftDirty(false)
    commentDraftDirtyScopeRef.current = undefined
    return true
  }, [commentDraftScopeKey, locale, reportCommentDraftDirty, resolvedSelectedIssueId])
  useEffect(() => {
    if (!isCommentDraftDirty && !isCreateDraftDirty) return
    /** Protects a dirty comment draft from browser-level navigation while authenticated. */
    const preventUnload = (event: BeforeUnloadEvent) => {
      if (!getAuthSession()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', preventUnload)
    return () => window.removeEventListener('beforeunload', preventUnload)
  }, [isCommentDraftDirty, isCreateDraftDirty])
  const artifactIssueId = resolvedSelectedIssueId
  const issueFileScope = useMemo<FileArtifactScope | undefined>(() =>
    artifactIssueId
      ? { issueId: artifactIssueId, kind: 'work-item', teamId }
      : undefined,
  [artifactIssueId, teamId])
  const {
    data: cachedIssueDetail,
    error: detailError,
    isLoading: isIssueDetailLoading,
    mutate: mutateIssueDetail,
    key: detailKey,
  } = useTeamIssueDetail(
    accessToken,
    teamId,
    resolvedSelectedIssueId,
  )
  // A detail read the server refuses or cannot find means the Work Item is gone for this person, so
  // neither the detail kept from an earlier read nor its row in a list read before shows; a read
  // that merely failed keeps them.
  const isSelectedIssueGone = detailError instanceof TeamIssuesApiError &&
    (detailError.status === 403 || detailError.status === 404)
  const issueDetail = isSelectedIssueGone ? undefined : cachedIssueDetail
  const selectedListedIssue = isSelectedIssueGone ? undefined : resolvedSelectedIssue
  const collaboration = useIssueCollaboration({
    accessToken,
    issueId: resolvedSelectedIssueId,
    // A Work Item the list leaves out still has its Project from its own detail.
    projectId: (selectedListedIssue ?? (issueDetail?.issue.id === resolvedSelectedIssueId ? issueDetail?.issue : undefined))
      ?.assignedProjectId,
    teamId,
  })
  /** Re-reads the Work Item detail after a file or approval change, so the completion Gate sees new approval counts. */
  const refreshIssueDetailAfterArtifactChange = useCallback(async () => {
    await mutateIssueDetail()
  }, [mutateIssueDetail])
  const artifacts = useFileArtifacts({
    accessToken,
    // An approval change alters the Work Item's approval summary, which the completion Gate reads.
    onRefreshed: refreshIssueDetailAfterArtifactChange,
    scope: issueFileScope,
  })
  const screenIssues = issueDetail?.issue
    ? issues.some((issue) => issue.id === issueDetail.issue.id)
      ? issues.map((issue) => issue.id === issueDetail.issue.id ? issueDetail.issue : issue)
      // A Work Item the list leaves out or could not read still shows from its own detail.
      : [...issues, issueDetail.issue]
    : isSelectedIssueGone
      ? issues.filter((issue) => issue.id !== resolvedSelectedIssueId)
      : issues
  const {
    data: assigneeOptionsResult,
    error: assigneeOptionsError,
    mutate: mutateAssigneeOptions,
  } = useActiveProjectMembers(
    accessToken,
    activeTeam?.projects.map((project) => project.id) ?? [],
    Boolean(activeTeam),
  )
  const assigneeOptions = assigneeOptionsResult?.members ?? emptyMembers
  // A failed read of any Project's members leaves the required assignee choice short, so the form says so.
  const hasAssigneeOptionsError = Boolean(assigneeOptionsError) ||
    (assigneeOptionsResult?.errors.length ?? 0) > 0
  const userInitial =
    (user?.attributes.name ?? user?.attributes.email ?? user?.username ?? 'J')
      .trim()
      .charAt(0)
      .toUpperCase() || 'J'
  const canManageStructure = canManageWorkspaceStructure(user)
  const guardEnterpriseSession = async <Result,>(request: Promise<Result>) => {
    try {
      return await request
    } catch (error) {
      setAuthenticatedApiError(() => error)
      throw error
    }
  }
  const dependencyMutations = createWorkItemDependencyMutationController({
    accessToken,
    guardEnterpriseSession,
    mutatePlanning,
    mutationRequestRunner,
    planningAccess,
    planningSnapshot,
    t,
    user,
  })
  // A Work Item is only as found as its own detail says: a 403 or 404 there means the Team has no
  // such Work Item the person can view, which the page says plainly, not as a failed read.
  const detailErrorMessage = detailError && !isSelectedIssueGone
    ? t('issues.error.detail')
    : undefined
  const configurationErrorMessage = workItemConfigurationError
    ? t('workItems.configuration.loadError')
    : undefined
  const planningErrorMessage = planningError || projectRolesError ||
    (projectRolesResult?.errors.length ?? 0) > 0
    ? t('planning.error')
    : undefined
  const isPlanningLoading = Boolean(planningKey && isPlanningSnapshotLoading) ||
    Boolean(projectRolesKey && isProjectRolesLoading)
  const taskViewScope = useMemo<TaskViewScope>(
    () => ({ kind: 'team', teamId }),
    [teamId],
  )
  const taskViewConfiguration = (
    resolvedConfiguration ?? issueDetail?.resolvedConfiguration
  )?.configuration
  const taskViewCustomFields = taskViewConfiguration?.customFields ?? []
  const builtInTaskViewDefinition = useMemo(
    () => createBuiltInTaskViewDefinition(
      'team',
      taskViewScope,
      'table',
      taskViewCustomFields.length > 0 ? ['customFields'] : [],
    ),
    [taskViewCustomFields.length, taskViewScope],
  )
  const taskViewColumns = [
    ...taskViewBuiltInFields,
    ...taskViewDisplayOnlyColumns,
    ...WORK_ITEM_EFFORT_COLUMN_FIELDS,
    ...(taskViewCustomFields.length > 0 ? ['customFields'] : []),
    ...taskViewCustomFields.map((field) => `custom:${field.id}`),
  ]
  const taskViewFields = [
    ...taskViewBuiltInFields,
    ...taskViewCustomFields.map((field) => `custom:${field.id}`),
  ]
  const taskViewSortFields = [...taskViewFields, ...WORK_ITEM_EFFORT_COLUMN_FIELDS]
  const taskViewWorkflowStatuses = resolveWorkItemTypeWorkflowStatuses(taskViewConfiguration).map(({
    status,
    workItemTypeId,
  }) => ({ statusId: status.id, teamId, workItemTypeId }))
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
    surface: 'team',
  })
  /** Checks the current Team-qualified ownership scope before exposing a Work Item mutation. */
  const canMutateTeamIssue = useCallback((issue: TeamIssue) => canWriteTaskViewWorkItem({
    writableProjectScopes: taskViewController.writableProjectScopes,
    writableTeamIds: taskViewController.writableTeamIds,
  }, issue), [
    taskViewController.writableProjectScopes,
    taskViewController.writableTeamIds,
  ])
  const hasWritableWorkItemScope = taskViewController.writableTeamIds.length > 0 ||
    taskViewController.writableProjectScopes.length > 0
  const canCreateUnassignedIssue = taskViewController.writableTeamIds.includes(teamId)
  const createIssueProjects = useMemo(() => activeTeam?.projects.filter((project) =>
    taskViewController.writableProjectScopes.some((scope) =>
      scope.teamId === teamId && scope.projectId === project.id
    )
  ) ?? [], [
    activeTeam?.projects,
    taskViewController.writableProjectScopes,
    teamId,
  ])
  const canCreateTeamIssue = canCreateUnassignedIssue || createIssueProjects.length > 0
  const taskViewState = taskViewDefinitionToTeamState(taskViewController.effectiveDefinition)
  // The table nests rows only without grouping; the Gantt chart nests them within each group.
  const isOutlineShown =
    (taskViewController.effectiveDefinition.layout.displayOptions.showOutline ?? false) && (
      taskViewState.viewMode === 'gantt' ||
      (taskViewState.viewMode === 'table' && !taskViewController.effectiveDefinition.layout.group)
    )
  const {
    data: hierarchy,
    error: hierarchyError,
    mutate: mutateHierarchy,
    isValidating: isHierarchyValidating,
  } = useTeamWorkItemHierarchy(accessToken, teamId, Boolean(user && !currentUserError) && isOutlineShown)
  // Refreshes the hierarchy of the Team a write went to, even after the person left it.
  const refreshTeamHierarchy = useTeamWorkItemHierarchyRefresh(accessToken, teamId)
  const { mutate: mutateCache } = useSWRConfig()
  const scheduleMutations = createWorkItemListScheduleMutations({
    accessToken,
    guardEnterpriseSession,
    mutateCache,
    mutationRequestRunner,
    onBackgroundRefreshError: (error) => setAuthenticatedApiError(() => error),
    planningCacheKey: planningKey,
    // Archived Work Items are listed too, as the route's list query reads them.
    listScope: {
      includeArchived: true,
      kind: 'team',
      selectedIssueId: resolvedSelectedIssueId,
      teamId,
    },
    refreshHierarchy: refreshTeamHierarchy,
    selectedDetailCacheKey: detailKey,
    t,
    tasksCacheKey: issuesKey,
  })
  const moveIssueInHierarchy = useTeamWorkItemHierarchyMove({
    accessToken,
    teamId,
    graphRevision: hierarchy?.graphRevision,
    issuesKey,
    detailKey,
    guardEnterpriseSession,
    mutationRequestRunner,
    conflictMessage: t('issues.error.conflict'),
  })
  const currentUserErrorAction = resolveEnterpriseSessionErrorsAction(
    currentUserError,
    [
      workspaceAccessError,
      planningError,
      projectDirectoryError,
      projectRolesError,
      ...(projectRolesResult?.errors ?? []),
      issueError,
      workItemConfigurationError,
      detailError,
      hierarchyError,
      assigneeOptionsError,
      ...(assigneeOptionsResult?.errors ?? []),
      authenticatedApiError,
      ...(artifacts.sessionErrors ?? []),
      ...(collaboration.sessionErrors ?? []),
    ],
    `${location.pathname}${location.search}${location.hash}`,
  )
  const isLoading =
    !session ||
    isCurrentUserLoading ||
    Boolean(currentUserError && currentUserErrorAction?.kind !== 'stay') ||
    Boolean(user && isProjectDirectoryLoading) ||
    Boolean(user && isIssuesLoading) ||
    Boolean(user && isWorkItemConfigurationLoading)
  const issueErrorMessage = currentUserErrorAction?.kind === 'stay'
    ? t('issues.error.loading')
    : issueError
      ? describeScopedWorkItemListError(issueError, t) ?? t('issues.error.loading')
      : undefined
  const taskViewTeams = useMemo(
    () => {
      const writableTeamIds = new Set(taskViewController.writableTeamIds)
      return filterTaskViewAudienceTeams(
        teams.map((team) => ({ id: team.id, name: team.name })),
        taskViewScope,
      ).filter((team) => writableTeamIds.has(team.id))
    },
    [taskViewController.writableTeamIds, taskViewScope, teams],
  )

  /**
   * Mirrors the server's check for correcting actual dates and overriding the completion Gate:
   * a manager of the Work Item's Project, a direct manager of its Team, or a system administrator.
   *
   * @param issue - Work Item to check.
   * @returns Whether the current user may correct it.
   */
  const canCorrectActualDates = (issue: TeamIssue): boolean =>
    Boolean(user && canMutateWorkspaceContent(user)) && (
      Boolean(user?.isSystemAdmin) ||
      canManagePlanningWorkItem(
        user,
        issue.assignedProjectId
          ? { teamId: issue.teamId, projectId: issue.assignedProjectId }
          : { teamId: issue.teamId },
        planningAccess,
      )
    )

  /** Mirrors the server's manager check for one visible dependency endpoint. */
  const canManageDependencyEndpoint = (endpoint: WorkItemDependencyEndpoint) =>
    canManagePlanningWorkItemDependencyEndpoint(
      user,
      endpoint,
      planningSnapshot?.workItems ?? [],
      planningAccess,
    )

  useEffect(() => {
    document.documentElement.lang = locale
    document.title = `${activeTeam?.name ?? t('issues.title')} | ${t('app.title')}`
  }, [activeTeam?.name, locale, t])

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
    if (!isCreateIssueRequested) {
      return
    }

    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.delete('create')
    for (const name of teamIssueCreateValueParams) nextSearchParams.delete(name)
    setSearchParams(nextSearchParams, { replace: true })
  }, [isCreateIssueRequested, searchParams, setSearchParams])

  /**
   * Creates a Work Item in the Team from the create form.
   *
   * @param input - Values entered in the create form.
   * @param isSentFormCurrent - Whether the form that sent the create is still on screen; a create
   * from a form closed or replaced meanwhile does not move the page to the new Work Item.
   * @returns Nothing; a create that is refused or fails throws, and the form shows it.
   */
  const handleCreateIssue = async (input: CreateTeamIssueInput, isSentFormCurrent?: () => boolean) => {
    if (!accessToken) {
      return
    }
    if (!canWriteTaskViewWorkItem({
      writableProjectScopes: taskViewController.writableProjectScopes,
      writableTeamIds: taskViewController.writableTeamIds,
    }, { assignedProjectId: input.assignedProjectId, teamId })) {
      throw new TeamIssuesApiError(
        403,
        t('taskViews.action.unavailable'),
        'TeamTaskActionAccessDenied',
      )
    }

    // The page the create was sent from; leaving it while the request runs keeps the person
    // where they went instead of pulling them back to the new Work Item. Coming back to the
    // same path through other pages makes a new history entry, and coming back with the
    // browser's back or forward button moves through history, which the listener notes.
    const sentFromPath = window.location.pathname
    const sentFromEntry = readHistoryEntryKey()
    const sentWithSession = getAuthSession()
    let movedThroughHistory = false
    /** Notes that the person moved through the browser history while the create ran. */
    const noteHistoryMove = () => {
      movedThroughHistory = true
    }
    window.addEventListener('popstate', noteHistoryMove)
    let issue: TeamIssue
    try {
      issue = await mutationRequestRunner.run(
        `issue:create:${teamId}`,
        JSON.stringify(input),
        (context) => createTeamIssue(teamId, accessToken, input, context),
      )
    } catch (error) {
      // An ended session sends the person to sign in again, but only from the page the create was
      // sent from and while the session it was sent with is still the one here, renewed or ended:
      // a create left behind by moving to another Team, or one sent before signing in again, does
      // not interrupt the page the person is on.
      if (!movedThroughHistory && window.location.pathname === sentFromPath &&
        isSentSessionCurrentOrEnded(sentWithSession, getAuthSession())) {
        setAuthenticatedApiError(() => error)
      }
      throw error
    } finally {
      window.removeEventListener('popstate', noteHistoryMove)
    }
    // The Work Item the server confirmed creating goes into the cached list, so the person lands on
    // it even when the list does not have it yet or fails to read; the list read after it then
    // keeps it only that once.
    const listRead = issuesKey ? keepCreatedTeamIssue(mutateCache, issuesKey, issue) : mutateIssues()
    const navigationPath = preserveTaskViewUrlState(
      createTeamIssuesPath(teamId, issue.id),
      searchParams,
    )
    if (!movedThroughHistory && isSentFormCurrent?.() !== false &&
      window.location.pathname === sentFromPath && readHistoryEntryKey() === sentFromEntry) {
      navigate(navigationPath)
    }
    // The outline places the new Work Item and the parent roll-ups count it.
    // A Team's first Work Item gives the Team its prefix, which key links must learn.
    void revalidateWorkItemKeyPrefixes()
    await Promise.all([listRead, refreshTeamHierarchy()])
    return { issue, navigationPath }
  }

  /**
   * Asks before completing a Work Item whose children are still open, when the Team only warns.
   *
   * @param currentIssue - Work Item being updated.
   * @param input - Requested change.
   * @returns Whether the update should go ahead.
   */
  const confirmCompletingParent = (currentIssue: TeamIssue, input: UpdateTeamIssueInput) =>
    !accessToken || input.workflowStatusId === undefined
      ? Promise.resolve(true)
      : confirmParentCompletion({
          workItem: currentIssue,
          nextStatusCategory: resolveWorkflowStatusDefinition({
            ...currentIssue,
            workflowStatusId: input.workflowStatusId,
            workItemTypeId: input.workItemTypeId ?? currentIssue.workItemTypeId,
          }, taskViewConfiguration)?.category,
          configuration: taskViewConfiguration,
          accessToken,
          confirm: (openChildCount) => confirmParentCompletionInBrowser(t, openChildCount),
        })

  const handleUpdateIssue = async (issueId: string, input: UpdateTeamIssueInput) => {
    if (!accessToken) {
      return
    }

    const currentIssue = issueDetail?.issue.id === issueId
      ? issueDetail.issue
      : issues.find((issue) => issue.id === issueId)

    const nextOwnership = {
      assignedProjectId: input.assignedProjectId === undefined
        ? currentIssue?.assignedProjectId
        : input.assignedProjectId ?? undefined,
      teamId: currentIssue?.teamId ?? teamId,
    }
    if (!currentIssue || !canMutateTeamIssue(currentIssue) || !canWriteTaskViewWorkItem({
      writableProjectScopes: taskViewController.writableProjectScopes,
      writableTeamIds: taskViewController.writableTeamIds,
    }, nextOwnership)) {
      throw new TeamIssuesApiError(
        403,
        t('taskViews.action.unavailable'),
        'TeamTaskActionAccessDenied',
      )
    }
    if (!await confirmCompletingParent(currentIssue, input)) return CANCELLED_TEAM_ISSUE_UPDATE

    try {
      const updatedIssue = await guardEnterpriseSession(mutationRequestRunner.run(
        `issue:update:${teamId}:${issueId}`,
        JSON.stringify([currentIssue.revision, input]),
        (context) => updateTeamIssue(
          teamId,
          issueId,
          accessToken,
          {
            ...input,
            expectedRevision: currentIssue.revision,
          },
          context,
        ),
      ))
      await mutateIssues()
      await mutateIssueDetail()
      // Status, estimate, and dates feed the parent roll-ups shown in the outline.
      await refreshTeamHierarchy()
      return updatedIssue
    } catch (error) {
      if (error instanceof TeamIssuesApiError && error.code === 'WorkItemRevisionConflict') {
        await Promise.all([mutateIssues(), mutateIssueDetail()])
        throw new Error(t('issues.error.conflict'), { cause: error })
      }
      if (error instanceof TeamIssuesApiError && error.code === 'WorkItemOpenChildren') {
        throw new Error(t('issues.error.openChildren'), { cause: error })
      }

      throw error
    }
  }

  /**
   * Requires every bulk target, and the Project a move or edit assigns, to be writable.
   *
   * @param items - Work Items of the bulk request or operation.
   * @param action - Bulk action applied to every item.
   */
  const requireBulkOperationWriteScopes = (
    items: readonly { teamId: string; workItemId: string }[],
    action: BulkOperationRequest['action'],
  ) => {
    const allowed = items.every((item) => {
      const issue = issues.find((candidate) =>
        candidate.teamId === item.teamId && candidate.id === item.workItemId
      )
      if (!issue || !canMutateTeamIssue(issue)) return false
      const assignedProjectId = action.type === 'move'
        ? action.targetProjectId
        : action.type === 'edit'
          ? action.patch.assignedProjectId
          : undefined
      if (assignedProjectId === undefined) return true
      if (assignedProjectId !== null && typeof assignedProjectId !== 'string') return false
      return canMutateTeamIssue({ ...issue, assignedProjectId: assignedProjectId ?? undefined })
    })
    if (allowed) return
    throw new TeamIssuesApiError(403, t('taskViews.action.unavailable'), 'TeamTaskActionAccessDenied')
  }

  /**
   * Asks once before a bulk status edit completes parents whose children are still open.
   *
   * @param request - Bulk request about to be applied.
   * @returns Whether the apply may go ahead.
   */
  const confirmBulkParentCompletion = (request: BulkOperationRequest) => {
    const workflowStatusId = request.action.type === 'edit'
      ? request.action.patch.workflowStatusId
      : undefined
    if (!accessToken || typeof workflowStatusId !== 'string') return Promise.resolve(true)
    const targets = request.items.flatMap((item) => {
      const issue = issues.find((candidate) =>
        candidate.teamId === item.teamId && candidate.id === item.workItemId
      )
      if (!issue) return []
      return [{
        nextStatusCategory: resolveWorkflowStatusDefinition(
          { ...issue, workflowStatusId },
          taskViewConfiguration,
        )?.category,
        workItem: issue,
      }]
    })
    return confirmParentsCompletion({
      accessToken,
      configuration: taskViewConfiguration,
      confirm: (openChildCount) => confirmParentCompletionInBrowser(t, openChildCount),
      targets,
    })
  }

  const bulkOperationHandlers = createBulkOperationHandlers({
    accessToken,
    confirmApply: confirmBulkParentCompletion,
    guardRequest: guardEnterpriseSession,
    mutationRequestRunner,
    requireWriteScopes: requireBulkOperationWriteScopes,
    // Archived or moved Work Items change the outline and its roll-ups as well.
    revalidate: async () => {
      await Promise.all([mutateIssues(), mutateIssueDetail(), refreshArchivedWorkItems()])
      await refreshTeamHierarchy()
    },
    t,
  })

  /**
   * Archives or restores one Work Item through a one-item bulk archive operation.
   *
   * @param issue - Work Item at the revision the viewer saw.
   * @param archived - True to archive, false to restore.
   */
  const handleArchiveIssue = async (issue: TeamIssue, archived: boolean) => {
    if (!accessToken || !archiveWorkspaceId || !canMutateTeamIssue(issue)) {
      throw new TeamIssuesApiError(
        403,
        t('taskViews.action.unavailable'),
        'TeamTaskActionAccessDenied',
      )
    }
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
        target: issue,
        workspaceId: archiveWorkspaceId,
      }))
    } finally {
      // A failed preview is often a stale revision, so a retry needs the current one.
      // A refresh failure must not hide the archive outcome, which the server already decided.
      await Promise.all([mutateIssues(), mutateIssueDetail(), refreshArchivedWorkItems()])
        // Archived Work Items leave the outline, so the roll-ups change too.
        .then(() => refreshTeamHierarchy())
        .catch(() => undefined)
    }
  }

  const handleAddRelation = async (
    issueId: string,
    input: WorkItemRelationEditorInput,
  ) => {
    if (!accessToken) {
      return
    }

    const currentIssue = issueDetail?.issue.id === issueId
      ? issueDetail.issue
      : issues.find((issue) => issue.id === issueId)
    if (!currentIssue || !canMutateTeamIssue(currentIssue)) {
      throw new TeamIssuesApiError(
        403,
        t('taskViews.action.unavailable'),
        'TeamTaskActionAccessDenied',
      )
    }

    const graphRevision = readSelectedRelationGraphRevision(issueDetail, issueId, t)
    const replacesParent = input.type === 'parent' &&
      (issueDetail?.relations ?? []).some((relation) => relation.type === 'parent')

    try {
      if (replacesParent) {
        await guardEnterpriseSession(mutationRequestRunner.run(
          `issue:relation:parent:${teamId}:${issueId}`,
          JSON.stringify([graphRevision, input.targetWorkItemId]),
          (context) => replaceWorkItemParent(
            teamId,
            issueId,
            accessToken,
            { parentWorkItemId: input.targetWorkItemId, expectedGraphRevision: graphRevision },
            context,
          ),
        ))
      } else {
        await guardEnterpriseSession(mutationRequestRunner.run(
          `issue:relation:create:${teamId}:${issueId}`,
          JSON.stringify([graphRevision, input]),
          (context) => createWorkItemRelation(
            teamId,
            issueId,
            accessToken,
            { ...input, expectedGraphRevision: graphRevision },
            context,
          ),
        ))
      }
      await Promise.all([mutateIssueDetail(), refreshTeamHierarchy()])
    } catch (error) {
      await refreshRelationDetailAfterConflict(error, mutateIssueDetail)
      throw error
    }
  }

  /**
   * Saves an indent, outdent, or sibling move planned on the outline.
   *
   * @param issueId - Work Item to move.
   * @param placement - Parent and sibling rank after the move.
   * @returns Nothing; rejects when the move is not allowed or the hierarchy changed meanwhile.
   */
  const handleMoveIssueInHierarchy = async (issueId: string, placement: TeamIssueHierarchyPlacement) => {
    const currentIssue = issues.find((issue) => issue.id === issueId)
    if (!accessToken || !hierarchy || !currentIssue || !canMutateTeamIssue(currentIssue)) {
      throw new TeamIssuesApiError(403, t('taskViews.action.unavailable'), 'TeamTaskActionAccessDenied')
    }
    await moveIssueInHierarchy(issueId, placement)
  }

  const handleDeleteRelation = async (issueId: string, relation: WorkItemRelation) => {
    if (!accessToken) {
      return
    }

    const currentIssue = issueDetail?.issue.id === issueId
      ? issueDetail.issue
      : issues.find((issue) => issue.id === issueId)
    if (!currentIssue || !canMutateTeamIssue(currentIssue)) {
      throw new TeamIssuesApiError(
        403,
        t('taskViews.action.unavailable'),
        'TeamTaskActionAccessDenied',
      )
    }

    const graphRevision = readSelectedRelationGraphRevision(issueDetail, issueId, t)

    try {
      await guardEnterpriseSession(mutationRequestRunner.run(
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
      ))
      await Promise.all([mutateIssueDetail(), refreshTeamHierarchy()])
    } catch (error) {
      await refreshRelationDetailAfterConflict(error, mutateIssueDetail)
      throw error
    }
  }

  /** Persists collaboration section navigation for the selected Team Work Item. */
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
    if (resolvedSelectedIssueId && requestedIssueId !== resolvedSelectedIssueId) nextSearchParams.set('issueId', resolvedSelectedIssueId)
    setSearchParams(nextSearchParams, { replace: true })
  }

  /** Persists a source provenance target in the selected Work Item route. */
  const handleCollaborationSourceChange = (target: Parameters<NonNullable<IssueCollaborationRoute['onCollaborationSourceChange']>>[0]) => {
    setSearchParams(
      applyIssueCollaborationSourceToSearchParams(searchParams, target),
      { replace: true },
    )
  }

  const taskViewFieldOptions: TaskViewFieldOption[] = [
    { id: 'title', label: t('tasks.column.name') },
    { id: 'status', label: t('tasks.column.status') },
    { id: 'assignee', label: t('tasks.column.assignee') },
    { id: 'dueDate', label: t('tasks.column.dueDate') },
    { id: 'priority', label: t('tasks.column.priority') },
    { id: 'workItemType', label: t('tasks.column.workItemType') },
    { id: 'project', label: t('issues.column.project') },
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
  ]
  const taskViewSortOptions = taskViewFieldOptions.filter((option) =>
    option.id !== 'customFields' && !taskViewDisplayOnlyColumns.includes(option.id))
  const taskViewGroupOptions = taskViewSortOptions.filter((option) => !isWorkItemEffortColumnField(option.id))
  const taskViewOptions = taskViewController.views.map(createTaskViewOption)
  const selectedTaskView = taskViewController.activeSavedView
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
      builtInName={t('issues.title')}
      canManageShared={taskViewController.canManageShared}
      canSetTeamDefault={taskViewController.canSetTeamDefault}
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
      onUpdate={taskViewController.updateActiveView}
      selectedView={selectedTaskView}
      settings={taskViewDefinitionToPresentationSettings(
        taskViewController.effectiveDefinition,
      )}
      supportsColumnLayoutMetadata={taskViewState.viewMode === 'table'}
      supportsEmptyGroups={taskViewState.viewMode === 'board'}
      supportsOutline={taskViewState.viewMode === 'table' || taskViewState.viewMode === 'gantt'}
      t={t}
      teams={taskViewTeams}
      views={taskViewOptions}
    />
    <ArchivedWorkItemsPanelContainer
      accessToken={accessToken}
      canRestore={canMutateTeamIssue}
      key={teamId}
      locale={locale}
      onRestore={hasWritableWorkItemScope && archiveWorkspaceId
        ? (issue) => handleArchiveIssue(issue, false)
        : undefined}
      scope={{ kind: 'team', id: teamId }}
      t={t}
    />
    </>
  )

  return (
    <TeamIssueScreen
      aiAssistanceEnabled={workspaceRouteContext?.isAiAssistanceTaskEnabled?.('summary') ?? aiAssistanceUiEnabled}
      aiPlanningAssistanceEnabled={workspaceRouteContext?.isAiAssistanceTaskEnabled?.('planning') ?? aiAssistanceUiEnabled}
      softwareFactoryEnabled={workspaceRouteContext?.softwareFactoryEnabled ?? true}
      activeTaskViewId={taskViewController.activeSavedView?.id}
      accessToken={accessToken}
      assigneeOptions={assigneeOptions}
      artifacts={artifacts}
      canCreateUnassignedIssue={canCreateUnassignedIssue}
      canMutateIssue={canMutateTeamIssue}
      canManageDependencyEndpoint={canManageDependencyEndpoint}
      canCorrectActualDates={canCorrectActualDates}
      customerImpact={issueDetail && issueDetail.issue.id === resolvedSelectedIssueId
        ? issueDetail.customerImpact
        : undefined}
      // Team Triage is open to active members other than guests, so only they see where a Work Item came from there.
      canAccessTriage={workspaceAccess?.currentMember.status === 'active' && workspaceAccess.currentMember.role !== 'guest'}
      triageContextSnapshots={issueDetail && issueDetail.issue.id === resolvedSelectedIssueId
        ? issueDetail.triageContextSnapshots
        : undefined}
      collaboration={collaboration}
      collaborationRoute={{
        collaborationTab,
        focusedContextItemId,
        focusedSourceId,
        focusedSourceKind,
        focusedActivityEventId,
        onCollaborationTabChange: handleCollaborationTabChange,
        onCollaborationSourceChange: handleCollaborationSourceChange,
        onCollaborationDecisionChange: handleCollaborationDecisionChange,
      }}
      onAuthenticatedApiError={setAuthenticatedApiError}
      onBeforeSelectIssue={confirmCommentDraftIssueChange}
      onCommentDraftDirtyChange={reportCommentDraftDirty}
      onCreateDraftDirtyChange={reportCreateDraftDirty}
      canManageExternalLinks={canManageStructure}
      configurationErrorMessage={configurationErrorMessage}
      currentWorkspaceMemberKey={resolveCurrentMemberKey(
        workspaceAccess?.currentMember.memberKey,
        user?.attributes.email,
      )}
      detailErrorMessage={detailErrorMessage}
      externalLinksAccessToken={accessToken}
      defaultCreateIssueOpen={isCreateIssueRequested}
      {...(isCreateIssueRequested && createValues ? { defaultCreateValues: createValues } : {})}
      focusedCommentId={focusedCommentId}
      focusedRootCommentId={focusedRootCommentId}
      issueErrorMessage={issueErrorMessage}
      assigneeOptionsErrorMessage={hasAssigneeOptionsError ? t('tasks.create.assigneeLoadError') : undefined}
      onRetryAssigneeOptions={hasAssigneeOptionsError
        ? () => void mutateAssigneeOptions().catch(() => undefined)
        : undefined}
      onRetryConfiguration={workItemConfigurationError
        ? () => void mutateWorkItemConfiguration().catch(() => undefined)
        : undefined}
      onRetryIssues={issueError || detailError
        ? () => void Promise.all([mutateIssues(), mutateIssueDetail()]).catch(() => undefined)
        : undefined}
      issueOutline={isOutlineShown
        ? {
            ...(hierarchy
              ? { nodes: hierarchy.nodes }
              : { isLoading: !hierarchyError && isHierarchyValidating }),
            ...(hierarchyError
              ? {
                  errorMessage: t('issues.outline.unavailable'),
                  onRetry: () => void mutateHierarchy(),
                  isRetrying: isHierarchyValidating,
                }
              : {}),
            ...(hasWritableWorkItemScope ? { onMove: handleMoveIssueInHierarchy } : {}),
          }
        : undefined}
      issues={screenIssues}
      isLoading={isLoading}
      isPlanningLoading={isPlanningLoading}
      isRelationsLoading={Boolean(detailKey && isIssueDetailLoading)}
      key={JSON.stringify([teamId, commentDraftPrincipalKey, commentDraftWorkspaceKey])}
      locale={locale}
      onAddRelation={hasWritableWorkItemScope ? handleAddRelation : undefined}
      bulkWorkspaceId={hasWritableWorkItemScope && archiveWorkspaceId ? archiveWorkspaceId : undefined}
      onBulkApply={hasWritableWorkItemScope ? bulkOperationHandlers.apply : undefined}
      onBulkPreview={hasWritableWorkItemScope ? bulkOperationHandlers.preview : undefined}
      onBulkRetry={hasWritableWorkItemScope ? bulkOperationHandlers.retry : undefined}
      onBulkUndo={hasWritableWorkItemScope ? bulkOperationHandlers.undo : undefined}
      onArchiveIssue={hasWritableWorkItemScope && archiveWorkspaceId
        ? handleArchiveIssue
        : undefined}
      createIssueProjects={createIssueProjects}
      onCreateIssue={canCreateTeamIssue && !workItemConfigurationError
        ? handleCreateIssue
        : undefined}
      onCreateScheduleDependency={accessToken && planningSnapshot
        ? dependencyMutations.create
        : undefined}
      onDeleteRelation={hasWritableWorkItemScope ? handleDeleteRelation : undefined}
      onPreviewScheduleChange={hasWritableWorkItemScope && !workItemConfigurationError
        ? scheduleMutations.previewScheduleChange
        : undefined}
      onConfirmScheduleChange={hasWritableWorkItemScope && !workItemConfigurationError
        ? scheduleMutations.confirmScheduleChange
        : undefined}
      onDeleteScheduleDependency={accessToken && planningSnapshot
        ? dependencyMutations.delete
        : undefined}
      onRetryPlanning={planningErrorMessage
        ? () => void Promise.all([mutatePlanning(), mutateProjectRoles()])
            .catch(() => undefined)
        : undefined}
      onSelectIssue={(issueId) => navigate(preserveTaskViewUrlState(
        createTeamIssuesPath(teamId, issueId),
        searchParams,
      ))}
      onUpdateIssue={hasWritableWorkItemScope && !workItemConfigurationError
        ? handleUpdateIssue
        : undefined}
      onUpdateScheduleDependency={accessToken && planningSnapshot
        ? dependencyMutations.update
        : undefined}
      planningErrorMessage={planningErrorMessage}
      planningSnapshot={planningSnapshot}
      workingCalendar={workspaceCalendarPolicy}
      calendarPeriods={workspaceCalendar.settings}
      workingCalendarErrorMessage={workspaceCalendarErrorKey ? t(workspaceCalendarErrorKey) : undefined}
      onRetryWorkingCalendar={workspaceCalendar.retry}
      selectedIssueId={resolvedSelectedIssueId ?? requestedIssueId}
      presentation="pages"
      listBackLink={(
        <Link
          className="inline-flex min-h-[44px] items-center font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
          data-testid="work-item-page-back"
          to={preserveTaskViewUrlState(createTeamIssuesPath(teamId), searchParams)}
        >
          ← {t('issues.page.back')}
        </Link>
      )}
      relations={issueDetail && issueDetail.issue.id === resolvedSelectedIssueId
        ? issueDetail.relations ?? []
        : []}
      resolvedConfiguration={resolvedConfiguration ?? issueDetail?.resolvedConfiguration}
      taskViewToolbar={taskViewToolbar}
      taskViewDefinition={taskViewController.effectiveDefinition}
      onTaskViewPresentationChange={changeTaskViewPresentation}
      taskViewPresentation={taskViewDefinitionToPresentationSettings(
        taskViewController.effectiveDefinition,
      )}
      teamId={teamId}
      teamName={activeTeam?.name}
      teams={teams}
      userInitial={userInitial}
      viewState={taskViewState}
      onViewStateChange={(nextViewState) => {
        taskViewController.setEffectiveDefinition(
          teamStateToTaskViewDefinition(
            taskViewController.effectiveDefinition,
            nextViewState,
          ),
        )
      }}
      workspaceMembers={workspaceAccess?.members ?? emptyWorkspaceMembers}
    />
  )
}

/** Resolves the normalized directory key used to match the current user to Project roles. */
function resolveCurrentUserProjectKey(user: CurrentUser | undefined) {
  return (user?.attributes.email ?? user?.username ?? '').trim().toLowerCase()
}

/** URL parameters that seed the create form opened with `create=1`. */
const teamIssueCreateValueParams = ['projectId', 'startDate', 'dueDate']

/**
 * Reads the values another screen asks the create form to start with, such as the plan's Project
 * and the days picked on its calendar. A value that is not a date is left out.
 *
 * @param searchParams - Current URL query.
 * @returns The values, or undefined when none is given.
 */
function readTeamIssueCreateValues(searchParams: URLSearchParams): TeamIssueCreateValues | undefined {
  const projectId = searchParams.get('projectId')?.trim()
  const startDate = readIsoDate(searchParams.get('startDate'))
  const dueDate = readIsoDate(searchParams.get('dueDate'))
  if (!projectId && !startDate && !dueDate) return undefined
  return {
    ...(projectId ? { projectId } : {}),
    ...(startDate ? { startDate } : {}),
    ...(dueDate ? { dueDate } : {}),
  }
}

/**
 * Keeps a `YYYY-MM-DD` value that names a day that exists.
 *
 * @param value - Raw query value.
 * @returns The date, or undefined when it is not one.
 */
function readIsoDate(value: string | null): string | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined
  // A date that does not exist, such as 2026-02-31, is not one: the parsed day must read back the same.
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? value : undefined
}
