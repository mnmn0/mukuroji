import { describeWorkflowRuleRejection, isCompletionGateRejection } from '../model/workflowRuleErrors'
import type {
  TeamTaskViewScope,
  WorkItemActionContext,
  WorkItemActionResult,
  WorkItemActionSelection,
} from '@mukuroji/contracts'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createTranslator } from '../../shared/i18n/i18n'
import { type TeamIssue, type UpdateTeamIssueInput } from '../api'
import {
  resolveEditableWorkflowStatuses,
  resolveWorkItemWorkflowStatusId,
} from '../../work-items/model/workItemDisplay'
import {
  createTaskViewActionSelection,
  createTaskViewItemKey,
  createTaskViewSelectionState,
  reduceTaskViewSelection,
  type TaskViewSelectionState,
} from '../../task-views/model/taskViewSelection'
import {
  allowTaskAction,
  createCancelledTaskActionResult,
  createFailedTaskActionResult,
  createSucceededTaskCreateActionResult,
  createSucceededTaskActionResult,
  createSucceededTaskActionMutationResult,
  denyTaskAction,
  resolveTaskActionExecutionFailureMessage,
  type TaskActionExecutionResult,
} from '../../task-views/model/taskActionRegistry'
import {
  canDismissCompletedTaskActionOwner,
  createTaskActionCompletionBridge,
  isPendingTaskActionFocusCurrent,
  resolvePendingTaskActionContext,
} from '../../task-views/model/taskActionCompletion'
import {
  type TaskStatusMoveRequestSlot,
} from '../../task-views/model/taskStatusMoveRequest'
import {
  executeTeamIssueDirectStatusMove,
  isTeamIssueRevisionConflict,
} from '../../task-views/model/teamIssueDirectMove'
import {
  resolveTaskSurfaceActionTarget,
  resolveTaskSurfaceActionTargets,
  useTaskSurfaceActions,
  type TaskSurfaceActionDisabledReasons,
  type TaskSurfaceActionHandlers,
  type TaskSurfaceActionLabels,
  type TaskSurfaceActionPermissions,
} from '../../task-views/mutations/useTaskSurfaceActions'
import {
  isWorkItemRelationGraphConflict,
} from '../model/teamIssueDisplay'
import { isCancelledTeamIssueUpdate } from '../model/teamIssueUpdateOutcome'
import { CreateIssuePanel } from './CreateTeamIssuePanel'
import {
  createWorkItemDuplicateDraft,
  createWorkItemTemplateDraft,
  listWorkItemTemplatesForTeam,
  type WorkItemDuplicateDraft,
} from '../model/workItemDuplicate'
import { IssueDetailPane, type WorkItemDetailLayout } from './TeamIssueDetailPane'
import {
  emptyWorkspaceMembers,
  type TeamIssueCreateValues,
  type TeamIssueScreenProps,
} from './teamIssueScreenShared'
import { useWorkItemCreateTemplates } from '../../automation/queries/useWorkItemCreateTemplates'
import { createWorkItemCreateSessionDraftKey } from '../../work-items/model/workItemCreateSessionDraft'
import { hasPendingSessionDraft } from '../../auth/useSessionDraft'
import type { WorkItemPageReveal } from './WorkItemPage'

/** Context retained while a canonical Team Create action is being accepted. */
type TeamIssueCreateContext = {
  /** Optional workflow status inherited from a Board column. */
  workflowStatusId?: string
  /** Optional Work Item Type inherited from a Board column. */
  workItemTypeId?: string
  /** Values copied from an existing Work Item when the member duplicates it. */
  duplicateDraft?: WorkItemDuplicateDraft
}

/**
 * チーム所有 Issue の管理 UI を描画する Storybook 兼用 screen です。
 */
export function TeamIssueScreen({
  activeTaskViewId,
  aiAssistanceEnabled = true,
  aiPlanningAssistanceEnabled = false,
  softwareFactoryEnabled = true,
  accessToken,
  assigneeOptions = [],
  artifacts,
  canCreateUnassignedIssue = true,
  canMutateIssue,
  canManageDependencyEndpoint,
  canCorrectActualDates,
  customerImpact,
  canAccessTriage,
  triageContextSnapshots,
  canManageExternalLinks = false,
  collaboration,
  collaborationRoute,
  onAuthenticatedApiError,
  onCommentDraftDirtyChange,
  onCreateDraftDirtyChange,
  emptyContent,
  onBeforeSelectIssue,
  configurationErrorMessage,
  writeAccessErrorMessage,
  createUnavailableMessage,
  onRetryWriteAccess,
  currentWorkspaceMemberKey,
  defaultCreateIssueOpen = false,
  defaultCreateValues,
  detailErrorMessage,
  externalLinksAccessToken,
  focusedCommentId,
  focusedRootCommentId,
  issueErrorMessage,
  onRetryIssues,
  onPreviewScheduleChange,
  onConfirmScheduleChange,
  issues = [],
  isLoading = false,
  isPlanningLoading = false,
  isRelationsLoading = false,
  locale,
  onAddRelation,
  onArchiveIssue,
  onCreateIssue,
  onCreateScheduleDependency,
  onDeleteRelation,
  onDeleteScheduleDependency,
  onRetryPlanning,
  onSelectIssue,
  onUpdateIssue,
  onUpdateScheduleDependency,
  planningErrorMessage,
  planningSnapshot,
  workingCalendar,
  workingCalendarErrorMessage,
  onRetryWorkingCalendar,
  createIssueProjects,
  relations = [],
  resolvedConfiguration,
  selectedIssueId,
  listBackLink,
  createBackLink,
  teamId,
  teamName,
  teams,
  userInitial,
  workspaceMembers = emptyWorkspaceMembers,
}: TeamIssueScreenProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const createSessionDraftKey = createWorkItemCreateSessionDraftKey(['team', teamId])
  // A create form whose text was kept when the session ended opens again so the text comes back.
  const [isCreateOpen, setIsCreateOpen] = useState(() =>
    defaultCreateIssueOpen || hasPendingSessionDraft(createSessionDraftKey))
  const [createWorkflowStatusId, setCreateWorkflowStatusId] = useState<string>()
  const [createWorkItemTypeId, setCreateWorkItemTypeId] = useState<string>()
  const [createDuplicateDraft, setCreateDuplicateDraft] = useState<WorkItemDuplicateDraft>()
  // Due date entered before a template was picked or cleared, so the restarted form keeps it.
  const [createKeptDueDate, setCreateKeptDueDate] = useState<string>()
  // Start date entered before a template was picked or cleared, kept the same way.
  const [createKeptStartDate, setCreateKeptStartDate] = useState<string>()
  // Values another screen opened the form with; they apply to that opening only.
  const [createOpenedValues, setCreateOpenedValues] = useState<TeamIssueCreateValues | undefined>(() =>
    defaultCreateIssueOpen ? defaultCreateValues : undefined)
  const [createErrorMessage, setCreateErrorMessage] = useState<string | undefined>()
  // A request to open the form, from a link or from going Back to one, opens it in the same render,
  // so the screen never decides there is nothing to show and leaves for the tasks screen first.
  const [seenCreateRequest, setSeenCreateRequest] = useState(defaultCreateIssueOpen)
  if (defaultCreateIssueOpen !== seenCreateRequest) {
    setSeenCreateRequest(defaultCreateIssueOpen)
    if (defaultCreateIssueOpen) {
      setCreateOpenedValues(defaultCreateValues)
      setIsCreateOpen(true)
    }
  }
  const createTemplates = useWorkItemCreateTemplates(accessToken, isCreateOpen && Boolean(onCreateIssue))
  const teamCreateTemplates = useMemo(
    () => listWorkItemTemplatesForTeam(createTemplates.templates, teamId),
    [createTemplates.templates, teamId],
  )
  // Key of the Work Item, message, and the page part that needs attention (such as Criteria for a completion Gate rejection).
  const [detailUpdateError, setDetailUpdateError] = useState<readonly [string, string, WorkItemPageReveal?] | undefined>()
  const [taskViewSelection, setTaskViewSelection] = useState<TaskViewSelectionState>(
    createTaskViewSelectionState,
  )
  const [taskActionErrorMessage, setTaskActionErrorMessage] = useState<string>()
  const [taskActionCompletion] = useState(createTaskActionCompletionBridge)
  const directStatusMoveRequestSlotRef = useRef<TaskStatusMoveRequestSlot>({
    current: undefined,
  })
  const pendingCreateContextRef = useRef<TeamIssueCreateContext | undefined>(undefined)
  const onSelectIssueRef = useRef(onSelectIssue)
  const selectedIssueIdRef = useRef(selectedIssueId)
  const commentDraftDirtyRef = useRef(false)
  const commentDraftOwnerRef = useRef<string | undefined>(undefined)
  const [pendingAiSummaryIssueKey, setPendingAiSummaryIssueKey] = useState<string>()
  const isAiSummaryOperationPendingRef = useRef(false)
  const activeAiSummaryIssueKey = selectedIssueId
    ? createTaskViewItemKey(teamId, selectedIssueId)
    : undefined
  const activeAiSummaryIssueKeyRef = useRef(activeAiSummaryIssueKey)
  const pendingAiSummaryIssueKeyRef = useRef<string | undefined>(undefined)
  const isAiSummaryOperationPending = pendingAiSummaryIssueKey !== undefined &&
    pendingAiSummaryIssueKey === activeAiSummaryIssueKey

  /** Reports a keyed Brief operation so Team navigation can remain fenced. */
  const reportAiSummaryOperationPending = useCallback((
    issueKey: string,
    pending: boolean,
  ) => {
    if (issueKey !== activeAiSummaryIssueKeyRef.current) return
    if (!pending && pendingAiSummaryIssueKeyRef.current !== issueKey) return
    pendingAiSummaryIssueKeyRef.current = pending ? issueKey : undefined
    isAiSummaryOperationPendingRef.current = pending
    setPendingAiSummaryIssueKey(pending ? issueKey : undefined)
  }, [])

  /** Clears a failed action's selected Team Issue without closing another Issue's dirty draft. */
  const clearSelectedIssueIfAllowed = useCallback((owner: WorkItemActionContext | string = '') => {
    const ownerIssueId = typeof owner === 'string'
      ? owner || undefined
      : resolveTaskSurfaceActionTarget(owner)?.workItemId
    if (isAiSummaryOperationPendingRef.current) return
    const currentIssueId = selectedIssueIdRef.current || undefined
    if (ownerIssueId !== undefined && currentIssueId !== ownerIssueId) return
    if (commentDraftDirtyRef.current && commentDraftOwnerRef.current === currentIssueId) return
    if (commentDraftDirtyRef.current && commentDraftOwnerRef.current !== currentIssueId) {
      commentDraftDirtyRef.current = false
      commentDraftOwnerRef.current = undefined
    }
    onSelectIssueRef.current?.('')
  }, [])

  useLayoutEffect(() => {
    activeAiSummaryIssueKeyRef.current = activeAiSummaryIssueKey
  }, [activeAiSummaryIssueKey])
  useLayoutEffect(() => {
    selectedIssueIdRef.current = selectedIssueId
  }, [selectedIssueId])
  useEffect(() => {
    isAiSummaryOperationPendingRef.current = isAiSummaryOperationPending
    if (!isAiSummaryOperationPending) {
      pendingAiSummaryIssueKeyRef.current = undefined
    }
  }, [isAiSummaryOperationPending])
  useEffect(() => {
    onSelectIssueRef.current = onSelectIssue
  }, [onSelectIssue])
  useEffect(() => () => {
    taskActionCompletion.cancel()
  }, [taskActionCompletion])
  const activeTeam = teams.find((team) => team.id === teamId)
  // A failed list or detail read is not retried on its own, so the page offers the read again.
  const retryIssuesButton = onRetryIssues ? (
    <button className="workbench-button-secondary min-h-[44px] px-3" data-testid="team-issues-retry" onClick={onRetryIssues} type="button">
      {t('issues.error.retry')}
    </button>
  ) : null
  const selectedIssue = issues.find((issue) => issue.id === selectedIssueId)
  // A page shows one Work Item in place of the list, so it opens only once one is asked for.
  const isWorkItemPage = selectedIssueId !== undefined
  /** Reports Team-local comment dirtiness while retaining its exact Issue owner. */
  const handleCommentDraftDirtyChange = useCallback((isDirty: boolean, issueId?: string) => {
    const reportedIssueId = issueId ?? selectedIssue?.id
    if (!reportedIssueId) return
    if (isDirty) {
      commentDraftDirtyRef.current = true
      commentDraftOwnerRef.current = reportedIssueId
    } else if (commentDraftOwnerRef.current === reportedIssueId) {
      commentDraftDirtyRef.current = false
      commentDraftOwnerRef.current = undefined
    }
    onCommentDraftDirtyChange?.(isDirty, reportedIssueId)
  }, [onCommentDraftDirtyChange, selectedIssue?.id])


  const configuration = resolvedConfiguration?.configuration
  // The Team this screen currently shows; cleared on unmount, so a focus retry that runs after the
  // person left the screen or switched Team changes nothing here.
  const shownTeamIdRef = useRef<string | undefined>(teamId)
  useEffect(() => {
    shownTeamIdRef.current = teamId
    return () => {
      shownTeamIdRef.current = undefined
    }
  }, [teamId])
  const selectedIssueUpdateErrorKey = selectedIssue
    ? JSON.stringify([selectedIssue.teamId, selectedIssue.id])
    : undefined
  const detailErrorMessageLocal = detailUpdateError && detailUpdateError[0] === selectedIssueUpdateErrorKey
    ? detailUpdateError[1]
    : undefined
  const detailErrorRevealLocal = detailUpdateError && detailUpdateError[0] === selectedIssueUpdateErrorKey
    ? detailUpdateError[2]
    : undefined

  /** Whether the create form holds typed text, read when the form is closed. */
  const [isCreateDraftDirty, setIsCreateDraftDirty] = useState(false)
  /**
   * Records whether the create form holds typed text and tells the page.
   *
   * @param isDirty - Whether the title or the description holds text.
   */
  const reportCreateDraftDirty = useCallback((isDirty: boolean) => {
    setIsCreateDraftDirty(isDirty)
    onCreateDraftDirtyChange?.(isDirty)
  }, [onCreateDraftDirtyChange])

  /** Dismisses the Team create form without completing another invocation. */
  const dismissCreateIssueEditor = useCallback(() => {
    setCreateErrorMessage(undefined)
    setCreateWorkflowStatusId(undefined)
    setCreateWorkItemTypeId(undefined)
    setCreateDuplicateDraft(undefined)
    setCreateKeptDueDate(undefined)
    setCreateKeptStartDate(undefined)
    setCreateOpenedValues(undefined)
    setIsCreateOpen(false)
    // The form and its text are gone, so leaving the page needs no question for them.
    reportCreateDraftDirty(false)
  }, [reportCreateDraftDirty])

  /** Opens the Team create form for an already accepted canonical invocation. */
  const showCreateIssueEditor = useCallback((context?: TeamIssueCreateContext) => {
    setCreateErrorMessage(undefined)
    setCreateWorkflowStatusId(context?.workflowStatusId)
    setCreateWorkItemTypeId(context?.workItemTypeId)
    setCreateDuplicateDraft(context?.duplicateDraft)
    setCreateKeptDueDate(undefined)
    setCreateKeptStartDate(undefined)
    setCreateOpenedValues(undefined)
    setIsCreateOpen(true)
  }, [])

  /** Closes the Team create form and clears its contextual defaults, asking first when it holds typed text. */
  const closeCreateIssue = useCallback(() => {
    if (isCreateDraftDirty && !globalThis.window.confirm(t('tasks.create.discardConfirm'))) return
    taskActionCompletion.cancel('create')
    dismissCreateIssueEditor()
  }, [dismissCreateIssueEditor, isCreateDraftDirty, t, taskActionCompletion])

  // The page shows one Work Item, so keyboard commands and actions resolve against it alone.
  const visibleIssues = useMemo(
    () => selectedIssue ? [selectedIssue] : [],
    [selectedIssue],
  )
  const actionIssues = visibleIssues
  const visibleIssueActionTargets = useMemo(
    () => visibleIssues.map((issue) => ({
      expectedRevision: issue.revision,
      teamId: issue.teamId,
      workItemId: issue.id,
    })),
    [visibleIssues],
  )
  const visibleIssueKeys = useMemo(
    () => visibleIssueActionTargets.map((target) =>
      createTaskViewItemKey(target.teamId, target.workItemId)
    ),
    [visibleIssueActionTargets],
  )
  const shownPageIssueTarget = useMemo(
    () => isWorkItemPage && selectedIssue
      ? { expectedRevision: selectedIssue.revision, teamId: selectedIssue.teamId, workItemId: selectedIssue.id }
      : undefined,
    [isWorkItemPage, selectedIssue],
  )
  // The hidden list keeps its selection for the way back, but commands on a page act on the shown Work Item only.
  const teamActionSelection = useMemo<WorkItemActionSelection>(
    () => isWorkItemPage
      ? shownPageIssueTarget
        ? { anchorTarget: shownPageIssueTarget, focusedTarget: shownPageIssueTarget, mode: 'single', targets: [shownPageIssueTarget] }
        : { mode: 'none', targets: [] }
      : createTaskViewActionSelection(taskViewSelection, visibleIssueActionTargets),
    [isWorkItemPage, shownPageIssueTarget, taskViewSelection, visibleIssueActionTargets],
  )
  useEffect(() => {
    const pendingContext = taskActionCompletion.current()
    if (
      pendingContext &&
      !isPendingTaskActionFocusCurrent(pendingContext, teamActionSelection)
    ) taskActionCompletion.cancel(pendingContext.actionId)
  }, [taskActionCompletion, teamActionSelection])
  const teamActionScope = useMemo<TeamTaskViewScope>(
    () => ({ kind: 'team', teamId }),
    [teamId],
  )
  const canCreateIssueAction = onCreateIssue !== undefined && !isAiSummaryOperationPending
  const canOpenIssueAction = onSelectIssue !== undefined && !isAiSummaryOperationPending
  const canEditIssueAction = onUpdateIssue !== undefined && canOpenIssueAction
  const canAssignIssueAction = canEditIssueAction && assigneeOptions.length > 0
  const canManageIssueRelationAction = onAddRelation !== undefined && canOpenIssueAction
  /** Checks the exact persisted Work Item ownership scope. */
  const canMutateTeamIssueAction = useCallback((issue: TeamIssue) =>
    canMutateIssue?.(issue) ?? true,
  [canMutateIssue])
  /** Checks whether one visible Team Issue has a different reachable workflow status. */
  const canMoveTeamIssueAction = useCallback((issue: TeamIssue) =>
    !isAiSummaryOperationPending && canEditIssueAction && canMutateTeamIssueAction(issue) &&
      resolveEditableWorkflowStatuses(issue, configuration).some(
      (status) => status.id !== issue.workflowStatusId,
    ), [canEditIssueAction, canMutateTeamIssueAction, configuration, isAiSummaryOperationPending])
  const teamActionLabels = useMemo<TaskSurfaceActionLabels>(() => ({
    archive: t('taskViews.action.archive'),
    assign: t('taskViews.action.assign'),
    create: t('taskViews.action.create'),
    edit: t('taskViews.action.edit'),
    move: t('taskViews.action.move'),
    open: t('taskViews.action.open'),
    relation: t('taskViews.action.relation'),
    schedule: t('taskViews.action.schedule'),
    watch: t('taskViews.action.watch'),
  }), [t])
  const teamActionDisabledReasons = useMemo<TaskSurfaceActionDisabledReasons>(() => ({
    selectionRequired: t('taskViews.action.selectionRequired'),
    singleSelectionRequired: t('taskViews.action.singleSelectionRequired'),
    unavailable: t('taskViews.action.unavailable'),
  }), [t])

  /** Opens one Team Issue detail and focuses an existing mutation control when requested. */
  const executeTeamIssueDetailAction = useCallback((
    context: WorkItemActionContext,
    controlSelector?: string,
    waitForMutation = false,
  ): Promise<WorkItemActionResult> | WorkItemActionResult => {
    const target = resolveTaskSurfaceActionTarget(context)
    if (isAiSummaryOperationPendingRef.current) {
      return createFailedTaskActionResult(
        context.actionId,
        target,
        'TeamTaskAiOperationPending',
        'unavailable',
        teamActionDisabledReasons.unavailable,
      )
    }
    const issue = target
      ? actionIssues.find((candidate) =>
          candidate.teamId === target.teamId && candidate.id === target.workItemId
        )
      : undefined
    if (!target || !issue) {
      return createFailedTaskActionResult(
        context.actionId,
        target,
        'TeamTaskActionTargetNotFound',
        'not-found',
        t('taskViews.action.notFound'),
      )
    }
    if (onBeforeSelectIssue && !onBeforeSelectIssue(issue.id)) {
      return createCancelledTaskActionResult(context.actionId, [target])
    }

    const completion = waitForMutation
      ? taskActionCompletion.begin(context, clearSelectedIssueIfAllowed)
      : undefined
    setDetailUpdateError(undefined)
    if (!completion) taskActionCompletion.cancel()
    setTaskViewSelection((currentSelection) => reduceTaskViewSelection(currentSelection, {
      key: createTaskViewItemKey(issue.teamId, issue.id),
      type: 'focus',
    }))
    if (selectedIssueIdRef.current !== issue.id) {
      commentDraftDirtyRef.current = false
      commentDraftOwnerRef.current = undefined
    }
    selectedIssueIdRef.current = issue.id
    onSelectIssueRef.current?.(issue.id)
    if (controlSelector) {
      const targetIssueId = issue.id
      const targetTeamId = issue.teamId
      // The shown Team clears when the screen unmounts, so a retry never reaches a screen opened after it.
      focusTeamIssueDetailControl(controlSelector, () => shownTeamIdRef.current === targetTeamId &&
        selectedIssueIdRef.current === targetIssueId)
    }
    return completion ?? createSucceededTaskActionResult(context.actionId, target)
  }, [clearSelectedIssueIfAllowed, onBeforeSelectIssue, t, taskActionCompletion, teamActionDisabledReasons.unavailable, actionIssues])

  const currentTeamActionTarget = teamActionSelection.targets.length === 1
    ? teamActionSelection.targets[0]
    : teamActionSelection.targets.length === 0
      ? teamActionSelection.focusedTarget
      : undefined
  const toggleIssueWatch = currentTeamActionTarget &&
      selectedIssue?.teamId === currentTeamActionTarget.teamId &&
      selectedIssue.id === currentTeamActionTarget.workItemId &&
      collaboration?.watch &&
      collaboration.capabilities.canWatch
    ? collaboration.toggleWatch
    : undefined
  // The page list selects nothing, so its row Watch opens the Work Item at its Watch control.
  const opensWatchOnPage = selectedIssue === undefined && canOpenIssueAction
  const canMutateSelectedIssue = selectedIssue !== undefined &&
    canMutateTeamIssueAction(selectedIssue)

  /** Executes a destination-bearing Board Move or reveals the detail selector for other entrances. */
  const executeTeamIssueMoveAction = useCallback((
    context: WorkItemActionContext,
  ): WorkItemActionResult | Promise<WorkItemActionResult> => {
    const requestSlot = directStatusMoveRequestSlotRef.current
    if (!requestSlot.current) {
      return executeTeamIssueDetailAction(
        context,
        'select[name="workflowStatusId"]',
        true,
      )
    }

    taskActionCompletion.cancel()
    return executeTeamIssueDirectStatusMove(
      context,
      requestSlot,
      actionIssues,
      configuration,
      onUpdateIssue,
      {
        conflict: t('tasks.action.conflict'),
        failed: t('taskViews.action.failed'),
        unavailable: teamActionDisabledReasons.unavailable,
        openChildren: t('issues.error.openChildren'),
          describeWorkflowRule: (error) => describeWorkflowRuleRejection(error, t),
      },
    ) ?? createFailedTaskActionResult(
      context.actionId,
      resolveTaskSurfaceActionTarget(context),
      'TeamTaskMoveRequestMismatch',
      'validation',
      teamActionDisabledReasons.unavailable,
    )
  }, [
    configuration,
    executeTeamIssueDetailAction,
    onUpdateIssue,
    t,
    taskActionCompletion,
    teamActionDisabledReasons.unavailable,
    actionIssues,
  ])

  const teamActionHandlers = useMemo<TaskSurfaceActionHandlers>(() => ({
    ...(canCreateIssueAction
      ? {
          create: (context) => {
            const createContext = pendingCreateContextRef.current
            pendingCreateContextRef.current = undefined
            // A create opened over typed text, such as Duplicate, replaces it only once confirmed.
            if (isCreateDraftDirty) {
              if (!globalThis.window.confirm(t('tasks.create.discardConfirm'))) {
                return createCancelledTaskActionResult(context.actionId, [])
              }
              reportCreateDraftDirty(false)
            }
            const completion = taskActionCompletion.begin(context, dismissCreateIssueEditor)
            showCreateIssueEditor(createContext)
            return completion
          },
        }
      : {}),
    ...(canOpenIssueAction
      ? {
          open: (context) => executeTeamIssueDetailAction(context),
        }
      : {}),
    ...(canEditIssueAction
      ? {
          edit: (context) => executeTeamIssueDetailAction(
            context,
            'input[name="title"]',
            true,
          ),
          move: executeTeamIssueMoveAction,
        }
      : {}),
    ...(canAssignIssueAction
      ? {
          assign: (context) => executeTeamIssueDetailAction(
            context,
            'select[name="assigneeUserId"]',
            true,
          ),
        }
      : {}),
    ...(canManageIssueRelationAction
      ? {
          relation: (context) => executeTeamIssueDetailAction(
            context,
            '[data-testid="work-item-relations-editor"] select',
            true,
          ),
        }
      : {}),
    ...(toggleIssueWatch
      ? {
          watch: async (context) => {
            const target = resolveTaskSurfaceActionTarget(context)
            if (
              !target ||
              !selectedIssue ||
              selectedIssue.teamId !== target.teamId ||
              selectedIssue.id !== target.workItemId
            ) {
              return createFailedTaskActionResult(
                context.actionId,
                target,
                'TeamTaskActionTargetNotFound',
                'not-found',
                t('taskViews.action.notFound'),
              )
            }
            const succeeded = await toggleIssueWatch()
            return succeeded
              ? createSucceededTaskActionResult(context.actionId, target)
              : createFailedTaskActionResult(
                  context.actionId,
                  target,
                  'TeamTaskWatchFailed',
                  'unknown',
                  t('taskViews.action.failed'),
                )
          },
        }
      : opensWatchOnPage
        ? {
            watch: (context) => executeTeamIssueDetailAction(context, '[data-testid="issue-watch-toggle"]'),
          }
        : {}),
  }), [
    canAssignIssueAction,
    canCreateIssueAction,
    canEditIssueAction,
    canManageIssueRelationAction,
    canOpenIssueAction,
    dismissCreateIssueEditor,
    executeTeamIssueDetailAction,
    executeTeamIssueMoveAction,
    isCreateDraftDirty,
    opensWatchOnPage,
    reportCreateDraftDirty,
    selectedIssue,
    showCreateIssueEditor,
    t,
    taskActionCompletion,
    toggleIssueWatch,
  ])

  /** Evaluates one Team detail entrance against its revision-bound visible target. */
  const evaluateTeamIssueTargetPermission = useCallback((context: WorkItemActionContext) => {
    if (isAiSummaryOperationPendingRef.current) {
      return denyTaskAction(teamActionDisabledReasons.unavailable)
    }
    const targets = resolveTaskSurfaceActionTargets(context)
    if (targets.length === 0) return allowTaskAction()
    if (targets.length !== 1) {
      return denyTaskAction(teamActionDisabledReasons.singleSelectionRequired)
    }
    const target = targets[0]
    return target && actionIssues.some((issue) =>
      issue.teamId === target.teamId && issue.id === target.workItemId
    )
      ? allowTaskAction()
      : denyTaskAction(teamActionDisabledReasons.unavailable)
  }, [teamActionDisabledReasons, actionIssues])

  /** Evaluates one canonical mutation against the current Team-qualified Work Item scope. */
  const evaluateTeamIssueMutationPermission = useCallback((context: WorkItemActionContext) => {
    if (isAiSummaryOperationPendingRef.current) {
      return denyTaskAction(teamActionDisabledReasons.unavailable)
    }
    const targets = resolveTaskSurfaceActionTargets(context)
    if (targets.length === 0) return allowTaskAction()
    if (targets.length !== 1) {
      return denyTaskAction(teamActionDisabledReasons.singleSelectionRequired)
    }
    const target = targets[0]
    const issue = target
      ? actionIssues.find((candidate) =>
          candidate.teamId === target.teamId && candidate.id === target.workItemId
        )
      : undefined
    return issue && canMutateTeamIssueAction(issue)
      ? allowTaskAction()
      : denyTaskAction(teamActionDisabledReasons.unavailable)
  }, [
    canMutateTeamIssueAction,
    teamActionDisabledReasons,
    actionIssues,
  ])

  const teamActionPermissions = useMemo<TaskSurfaceActionPermissions>(() => ({
    assign: evaluateTeamIssueMutationPermission,
    edit: evaluateTeamIssueMutationPermission,
    move: (context) => {
      if (isAiSummaryOperationPendingRef.current) {
        return denyTaskAction(teamActionDisabledReasons.unavailable)
      }
      const targets = resolveTaskSurfaceActionTargets(context)
      if (targets.length === 0) return allowTaskAction()
      if (targets.length !== 1) {
        return denyTaskAction(teamActionDisabledReasons.singleSelectionRequired)
      }
      const target = targets[0]
      const issue = target
        ? actionIssues.find((candidate) =>
            candidate.teamId === target.teamId && candidate.id === target.workItemId
          )
        : undefined
      return issue && canMoveTeamIssueAction(issue)
        ? allowTaskAction()
        : denyTaskAction(teamActionDisabledReasons.unavailable)
    },
    open: evaluateTeamIssueTargetPermission,
    relation: evaluateTeamIssueMutationPermission,
    watch: (context) => {
      if (isAiSummaryOperationPendingRef.current) {
        return denyTaskAction(teamActionDisabledReasons.unavailable)
      }
      if (opensWatchOnPage) return evaluateTeamIssueTargetPermission(context)
      const target = resolveTaskSurfaceActionTarget(context)
      return target && selectedIssue && toggleIssueWatch &&
          selectedIssue.teamId === target.teamId && selectedIssue.id === target.workItemId
        ? allowTaskAction()
        : denyTaskAction(teamActionDisabledReasons.unavailable)
    },
  }), [
    canMoveTeamIssueAction,
    evaluateTeamIssueMutationPermission,
    evaluateTeamIssueTargetPermission,
    opensWatchOnPage,
    selectedIssue,
    teamActionDisabledReasons,
    toggleIssueWatch,
    actionIssues,
  ])

  /**
   * Projects normalized Team action failures into an accessible local notice.
   *
   * @param result - Canonical action execution result to present.
   * @returns Nothing.
   */
  const handleTeamActionExecution = useCallback((result: TaskActionExecutionResult) => {
    setTaskActionErrorMessage(resolveTaskActionExecutionFailureMessage(
      result,
      t('taskViews.action.failed'),
    ))
  }, [t])

  const teamActions = useTaskSurfaceActions({
    ...(activeTaskViewId !== undefined ? { activeViewId: activeTaskViewId } : {}),
    disabledReasons: teamActionDisabledReasons,
    handlers: teamActionHandlers,
    labels: teamActionLabels,
    onExecutionResult: handleTeamActionExecution,
    permissions: teamActionPermissions,
    registrationId: `team-task-actions:${teamId}`,
    scope: teamActionScope,
    selection: teamActionSelection,
    surface: 'team',
  })

  /**
   * Routes header and Board-column Create clicks through the canonical Team registry.
   *
   * @param workflowStatusId - Optional Board-column status default for the create editor.
   * @param workItemTypeId - Optional Board-column Work Item Type default for the create editor.
   */
  const handleTeamCreateClick = useCallback((workflowStatusId?: string, workItemTypeId?: string) => {
    if (isAiSummaryOperationPendingRef.current) return
    pendingCreateContextRef.current = { workflowStatusId, workItemTypeId }
    void teamActions.execute(
      'create',
      'click',
      undefined,
      { mode: 'none', targets: [] },
    )
  }, [teamActions])

  /**
   * Opens the create form with a draft copied from an existing Work Item.
   *
   * @param issue - Work Item to duplicate.
   */
  const handleDuplicateIssue = useCallback((issue: TeamIssue) => {
    if (isAiSummaryOperationPendingRef.current) return
    pendingCreateContextRef.current = { duplicateDraft: createWorkItemDuplicateDraft(issue) }
    void teamActions.execute(
      'create',
      'click',
      undefined,
      { mode: 'none', targets: [] },
    )
  }, [teamActions])

  /**
   * Returns a detail-form mutation outcome to a pending Edit, Move, or Assign action.
   *
   * @param issueId - Team Issue persisted by the existing detail form.
   * @param input - Validated detail patch submitted by the form.
   * @returns Nothing after the existing mutation and completion bridge settle.
   */
  const handleTeamIssueActionUpdate = useCallback(async (
    issueId: string,
    input: UpdateTeamIssueInput,
  ): Promise<void> => {
    if (!onUpdateIssue || isAiSummaryOperationPendingRef.current) return
    // Checking externally written text is its own action, so it neither completes nor cancels
    // another action still waiting on this Work Item (ADR 0148).
    const pendingCandidate = input.originReviewed === undefined
      ? resolvePendingTaskActionContext(
        taskActionCompletion,
        ['assign', 'edit', 'move', 'relation'],
        { teamId, workItemId: issueId },
      )
      : undefined
    const currentIssue = selectedIssue?.id === issueId ? selectedIssue : undefined
    const pendingContext = pendingCandidate && (
      pendingCandidate.actionId === 'edit' ||
      (pendingCandidate.actionId === 'move' &&
        currentIssue !== undefined &&
        input.workflowStatusId !== resolveWorkItemWorkflowStatusId(currentIssue)) ||
      (pendingCandidate.actionId === 'assign' &&
        input.assigneeUserId !== undefined &&
        input.assigneeUserId !== currentIssue?.assigneeUserId)
    )
      ? pendingCandidate
      : undefined
    if (pendingCandidate && !pendingContext) {
      taskActionCompletion.cancelContext(pendingCandidate)
    }
    const target = pendingContext
      ? resolveTaskSurfaceActionTarget(pendingContext)
      : undefined
    const claimedContext = pendingContext && target && taskActionCompletion.claim(pendingContext)
      ? pendingContext
      : undefined
    setDetailUpdateError(undefined)

    try {
      const outcome = await onUpdateIssue(issueId, input)
      if (claimedContext && target) {
        taskActionCompletion.settle(claimedContext, isCancelledTeamIssueUpdate(outcome)
          ? createCancelledTaskActionResult(claimedContext.actionId, [target])
          : createSucceededTaskActionMutationResult(
            claimedContext.actionId,
            target,
            outcome?.revision,
          ))
      }
    } catch (error) {
      if (claimedContext) {
        const isConflict = isTeamIssueRevisionConflict(error)
        const canDismissOwner = canDismissCompletedTaskActionOwner(
          taskActionCompletion,
          claimedContext,
        )
        taskActionCompletion.settle(claimedContext, createFailedTaskActionResult(
          claimedContext.actionId,
          target,
          isConflict ? 'WorkItemRevisionConflict' : 'TeamTaskActionMutationFailed',
          isConflict ? 'conflict' : 'unknown',
          isConflict
            ? t('tasks.action.conflict')
            : describeWorkflowRuleRejection(error, t) ?? t('taskViews.action.failed'),
          isConflict,
        ))
        // A page has no list beside it, so a failed save keeps the page open with its reason on it.
        if (canDismissOwner && !isWorkItemPage) clearSelectedIssueIfAllowed(issueId)
      }
      if (
        selectedIssueUpdateErrorKey &&
        (isWorkItemPage || !claimedContext || canDismissCompletedTaskActionOwner(
          taskActionCompletion,
          claimedContext,
        ))
      ) {
        setDetailUpdateError([
          selectedIssueUpdateErrorKey,
          error instanceof Error ? error.message : t('issues.error.update'),
          isCompletionGateRejection(error) ? { view: 'criteria', source: {} } : undefined,
        ])
      }
    }
  }, [
    onUpdateIssue,
    selectedIssueUpdateErrorKey,
    selectedIssue,
    t,
    taskActionCompletion,
    teamId,
    clearSelectedIssueIfAllowed,
    isWorkItemPage,
  ])

  /**
   * Returns a relation editor mutation to a pending canonical Relation action.
   *
   * @param issueId - Team Issue whose relation graph is being changed.
   * @param mutate - Existing add or delete relation mutation.
   * @returns Nothing after the relation graph refresh completes.
   */
  const handleTeamIssueActionRelation = useCallback(async (
    issueId: string,
    mutate: () => Promise<void>,
  ): Promise<void> => {
    if (isAiSummaryOperationPendingRef.current) return
    const pendingCandidate = resolvePendingTaskActionContext(
      taskActionCompletion,
      ['assign', 'edit', 'move', 'relation'],
      { teamId, workItemId: issueId },
    )
    const pendingContext = pendingCandidate?.actionId === 'relation'
      ? pendingCandidate
      : undefined
    if (pendingCandidate && !pendingContext) {
      taskActionCompletion.cancelContext(pendingCandidate)
    }
    const target = pendingContext
      ? resolveTaskSurfaceActionTarget(pendingContext)
      : undefined
    const claimedContext = pendingContext && target && taskActionCompletion.claim(pendingContext)
      ? pendingContext
      : undefined

    try {
      await mutate()
      if (claimedContext && target) {
        taskActionCompletion.settle(claimedContext, createSucceededTaskActionMutationResult(
          claimedContext.actionId,
          target,
        ))
      }
    } catch (error) {
      if (claimedContext) {
        const isConflict = isWorkItemRelationGraphConflict(error)
        const canDismissOwner = canDismissCompletedTaskActionOwner(
          taskActionCompletion,
          claimedContext,
        )
        taskActionCompletion.settle(claimedContext, createFailedTaskActionResult(
          claimedContext.actionId,
          target,
          isConflict ? 'WorkItemRelationGraphConflict' : 'TeamTaskRelationMutationFailed',
          isConflict ? 'conflict' : 'unknown',
          t('taskViews.action.failed'),
          isConflict,
        ))
        // A page has no list beside it, so a failed Relation keeps the page open with its reason on it.
        if (canDismissOwner && !isWorkItemPage) clearSelectedIssueIfAllowed(issueId)
      }
      throw error
    }
  }, [clearSelectedIssueIfAllowed, isWorkItemPage, t, taskActionCompletion, teamId])

  useEffect(() => {
    queueMicrotask(() => {
      setTaskViewSelection((currentSelection) => reduceTaskViewSelection(currentSelection, {
        availableKeys: visibleIssueKeys,
        type: 'prune',
      }))
    })
  }, [visibleIssueKeys])

  // While the create form is open, going back leaves the form open on its own, as the list used to.
  const pageBackLink = isCreateOpen && createBackLink ? createBackLink : listBackLink
  // A pending AI operation fences navigation away from its Work Item, and the back link is one way out.
  const fencedListBackLink = pageBackLink ? (
    <span
      aria-disabled={isAiSummaryOperationPending || undefined}
      className="contents"
      onClickCapture={(event) => {
        if (isAiSummaryOperationPendingRef.current) event.preventDefault()
      }}
    >
      {pageBackLink}
    </span>
  ) : pageBackLink

  /**
   * Renders the calendar and planning read failures, which the create form and the schedule editors
   * both depend on.
   *
   * @returns The alerts, or nothing while both reads are fine.
   */
  const renderScheduleAlerts = (): ReactNode => (
    <>
      {workingCalendarErrorMessage ? (
        <div
          className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-3"
          data-testid="team-issue-workspace-calendar-error"
          role="alert"
        >
          <p className="text-sm font-semibold text-[var(--workbench-warning)]">{workingCalendarErrorMessage}</p>
          {onRetryWorkingCalendar ? (
            <button className="workbench-button-secondary min-h-9 px-3" onClick={onRetryWorkingCalendar} type="button">
              {t('tasks.workspaceCalendar.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
      {planningErrorMessage ? (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3" role="alert">
          <p className="text-sm font-bold text-fg-red-700">{planningErrorMessage}</p>
          {onRetryPlanning ? (
            <button className="workbench-button-secondary min-h-9 px-3" onClick={onRetryPlanning} type="button">
              {t('planning.action.retry')}
            </button>
          ) : null}
        </div>
      ) : isPlanningLoading ? (
        <p className="mt-5 text-sm font-semibold text-[var(--workbench-muted)]">
          {t('planning.loading')}
        </p>
      ) : null}
    </>
  )

  /**
   * Renders the create form while it is open; a duplicate asked for on a Work Item page opens it there.
   *
   * @returns The create form, or nothing while it is closed.
   */
  const renderCreatePanel = (): ReactNode => isCreateOpen && onCreateIssue ? (
    <CreateIssuePanel
      // A Team switch starts a new form, so text typed for one Team is never kept for another.
      key={`create-issue-${teamId}-${createWorkItemTypeId ?? ''}-${createWorkflowStatusId ?? ''}-${createDuplicateDraft?.sourceWorkItemId ?? ''}-${JSON.stringify(createOpenedValues ?? {})}`}
      assigneeOptions={assigneeOptions}
      calendarPolicy={workingCalendar}
      canCreateUnassignedIssue={canCreateUnassignedIssue}
      configuration={configuration}
      duplicateDraft={createDuplicateDraft}
      initialDueDate={createKeptDueDate ?? createOpenedValues?.dueDate}
      initialProjectId={createOpenedValues?.projectId}
      initialStartDate={createKeptStartDate ?? createOpenedValues?.startDate}
      {...(accessToken ? { rangeCalendar: { accessToken, teamId } } : {})}
      errorMessage={createErrorMessage}
      onApplyTemplate={(template, dueDate, startDate) => {
        setCreateErrorMessage(undefined)
        // The restarted form keeps the dates the member entered, with or without a template.
        setCreateKeptDueDate(dueDate)
        setCreateKeptStartDate(startDate)
        setCreateDuplicateDraft(template ? createWorkItemTemplateDraft(template) : undefined)
        // The restarted form starts without typed text.
        reportCreateDraftDirty(false)
      }}
      templateLoadFailed={createTemplates.hasLoadError}
      onRetryTemplates={createTemplates.retry}
      templates={teamCreateTemplates}
      workItemTypeId={createWorkItemTypeId}
      workflowStatusId={createWorkflowStatusId}
      locale={locale}
      onCancel={() => {
        closeCreateIssue()
      }}
      onDraftDirtyChange={reportCreateDraftDirty}
      onSubmit={async (input) => {
        if (!onCreateIssue || isAiSummaryOperationPendingRef.current) {
          return
        }

        setCreateErrorMessage(undefined)

        const pendingContext = resolvePendingTaskActionContext(
          taskActionCompletion,
          ['create'],
        )
        const claimedContext = pendingContext &&
            taskActionCompletion.claim(pendingContext)
          ? pendingContext
          : undefined
        try {
          const createdMutation = await onCreateIssue(input)
          const canDismissOwner = claimedContext
            ? canDismissCompletedTaskActionOwner(
                taskActionCompletion,
                claimedContext,
              )
            : true
          if (claimedContext) {
            taskActionCompletion.settle(claimedContext, createSucceededTaskCreateActionResult(
              createdMutation
                ? {
                    expectedRevision: createdMutation.issue.revision,
                    teamId: createdMutation.issue.teamId,
                    workItemId: createdMutation.issue.id,
                  }
                : undefined,
              createdMutation?.navigationPath,
            ))
          }
          if (canDismissOwner) dismissCreateIssueEditor()
        } catch (error) {
          if (claimedContext) {
            taskActionCompletion.settle(claimedContext, createFailedTaskActionResult(
              claimedContext.actionId,
              undefined,
              'TeamTaskCreateFailed',
              'unknown',
              describeWorkflowRuleRejection(error, t) ?? t('issues.error.create'),
            ))
          }
          // No list is left under the form to report the failure, so the form stays open with its
          // error and the text that was not created, whichever action opened it, and leaving asks
          // again.
          setCreateErrorMessage(
            describeWorkflowRuleRejection(error, t)
              ?? (error instanceof Error ? error.message : t('issues.error.create')),
          )
          reportCreateDraftDirty(true)
        }
      }}
      sessionDraftKey={createSessionDraftKey}
      projects={createIssueProjects ?? activeTeam?.projects ?? []}
      t={t}
      workspaceMembers={workspaceMembers}
    />
  ) : null

  /**
   * Renders the selected Work Item beside the list or as its own page.
   *
   * @param layout - Whether the Work Item sits beside the list or fills the page.
   * @returns The Work Item detail.
   */
  const renderIssueDetail = (layout: WorkItemDetailLayout): ReactNode => (
    <IssueDetailPane
      backLink={fencedListBackLink}
      layout={layout}
      aiAssistanceEnabled={aiAssistanceEnabled}
      aiPlanningAssistanceEnabled={aiPlanningAssistanceEnabled}
      softwareFactoryEnabled={softwareFactoryEnabled}
      accessToken={accessToken}
      assigneeOptions={assigneeOptions}
      artifacts={artifacts}
      canManageDependencyEndpoint={canManageDependencyEndpoint}
      canCorrectActualDates={canCorrectActualDates}
      customerImpact={customerImpact}
      canAccessTriage={canAccessTriage}
      triageContextSnapshots={triageContextSnapshots}
      canManageExternalLinks={canManageExternalLinks}
      collaboration={collaboration}
      collaborationRoute={collaborationRoute}
      configuration={configuration}
      currentWorkspaceMemberKey={currentWorkspaceMemberKey}
      detailErrorMessage={detailErrorMessage ?? detailErrorMessageLocal}
      {...(detailErrorMessage && onRetryIssues ? { onRetryDetail: onRetryIssues } : {})}
      {...(onPreviewScheduleChange && onConfirmScheduleChange && canEditIssueAction
        ? { onConfirmScheduleChange, onPreviewScheduleChange }
        : {})}
      detailErrorReveal={detailErrorRevealLocal}
      externalLinksAccessToken={externalLinksAccessToken}
      focusedCommentId={focusedCommentId}
      focusedRootCommentId={focusedRootCommentId}
      issue={selectedIssue}
      isAiSummaryOperationPending={isAiSummaryOperationPending}
      isRelationsLoading={isRelationsLoading}
      locale={locale}
      onAuthenticatedApiError={onAuthenticatedApiError}
      onAiSummaryOperationPendingChange={reportAiSummaryOperationPending}
      onCommentDraftDirtyChange={handleCommentDraftDirtyChange}
      onDuplicateIssue={onCreateIssue ? handleDuplicateIssue : undefined}
      onArchiveIssue={canMutateSelectedIssue ? onArchiveIssue : undefined}
      onAddRelation={canMutateSelectedIssue && onAddRelation
        ? (issueId, input) => handleTeamIssueActionRelation(
            issueId,
            () => onAddRelation(issueId, input),
          )
        : undefined}
      onCreateScheduleDependency={canMutateSelectedIssue
        ? onCreateScheduleDependency
        : undefined}
      onDeleteRelation={canMutateSelectedIssue && onDeleteRelation
        ? (issueId, relation) => handleTeamIssueActionRelation(
            issueId,
            () => onDeleteRelation(issueId, relation),
          )
        : undefined}
      onDeleteScheduleDependency={canMutateSelectedIssue
        ? onDeleteScheduleDependency
        : undefined}
      onUpdateIssue={canMutateSelectedIssue && onUpdateIssue
        ? handleTeamIssueActionUpdate
        : undefined}
      onUpdateScheduleDependency={canMutateSelectedIssue
        ? onUpdateScheduleDependency
        : undefined}
      planningSnapshot={planningSnapshot}
      canAssignUnassigned={canCreateUnassignedIssue}
      projects={createIssueProjects ?? activeTeam?.projects ?? []}
      relationCandidates={issues}
      relations={relations}
      t={t}
      workspaceMembers={workspaceMembers}
    />
  )

  /**
   * Draws the notice that the writable scopes could not be read, with a retry, so missing create
   * and edit controls are not taken for missing permission.
   *
   * @returns The notice, or nothing when the scopes were read.
   */
  const renderWriteAccessError = () => writeAccessErrorMessage ? (
    <div
      className="mx-[clamp(16px,3vw,34px)] mt-5 flex flex-wrap items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-fg-red-700"
      data-testid="work-item-write-access-error"
      role="alert"
    >
      <span>{writeAccessErrorMessage}</span>
      {onRetryWriteAccess ? (
        <button className="min-h-[44px] px-3 font-semibold underline-offset-2 hover:underline" onClick={onRetryWriteAccess} type="button">
          {t('issues.writeAccess.retry')}
        </button>
      ) : null}
    </div>
  ) : null

  // Without a Work Item or the create form there is nothing to show here; the page decides what
  // its route does then.
  if (selectedIssueId === undefined && !isCreateOpen && !defaultCreateIssueOpen) {
    return <>{emptyContent ?? null}</>
  }

  return (
    <>
        {isWorkItemPage ? null : (
        <header className="workbench-header flex-none px-[clamp(20px,3vw,34px)] py-4">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
            <div className="flex min-w-0 items-start gap-3">
              <div className="min-w-0">
                <p className="workbench-eyebrow">
                  {t('issues.eyebrow')}
                </p>
                <h1
                  className="workbench-title mt-2 truncate text-page-title"
                  data-testid="team-issues-heading"
                >
                  {teamName ?? t('issues.title')}
                </h1>
                <p className="workbench-description mt-2 max-w-[760px]">
                  {t('issues.description')}
                </p>
              </div>
            </div>
            <div className="flex flex-none items-center gap-3">
              {onCreateIssue ? (
                <button
                  aria-expanded={isCreateOpen}
                  className="workbench-button-primary inline-flex h-10 items-center gap-2 px-4"
                  disabled={isAiSummaryOperationPending}
                  onClick={() => isCreateOpen ? closeCreateIssue() : handleTeamCreateClick()}
                  type="button"
                >
                  + {t('issues.action.new')}
                </button>
              ) : null}
              <div className="grid h-10 w-10 place-items-center rounded-full border border-tone-99d7cf bg-tone-e5f7f4 text-sm font-semibold text-[var(--workbench-primary-text)]">
                {userInitial}
              </div>
            </div>
          </div>
        </header>
        )}

        {isLoading ? null : (
          // One mount point for the create form, also under a page, keeps an unsaved draft across both.
          // It waits for the configuration, because the form picks its first Work Item Type when it mounts.
          <div className="px-[clamp(16px,3vw,34px)] pt-5 empty:hidden">{renderCreatePanel()}</div>
        )}
        {!isLoading && !isWorkItemPage ? renderWriteAccessError() : null}
        {/* The create form is not drawn for a viewer who may not create here, so the screen says why and leads back. */}
        {!isLoading && !isWorkItemPage && isCreateOpen && !onCreateIssue && createUnavailableMessage ? (
          <div
            className="mx-[clamp(16px,3vw,34px)] mt-5 grid gap-2 rounded-lg border border-[var(--workbench-border)] px-4 py-3 text-sm font-bold"
            data-testid="create-issue-unavailable"
            role="status"
          >
            <span>{createUnavailableMessage}</span>
            {/* Closing the form leaves nothing to show, so the page's own route takes over. */}
            <button
              className="min-h-[44px] justify-self-start font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
              onClick={closeCreateIssue}
              type="button"
            >
              {t('issues.create.unavailableClose')}
            </button>
          </div>
        ) : null}
        {/* Without the configuration the create form is not drawn, so the create screen says why. */}
        {!isLoading && !isWorkItemPage && configurationErrorMessage ? (
          <p
            className="mx-[clamp(16px,3vw,34px)] mt-5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-fg-red-700"
            data-testid="create-issue-configuration-error"
            role="alert"
          >
            {configurationErrorMessage}
          </p>
        ) : null}
        {/* The create form falls back to the default calendar when the Workspace calendar cannot be read. */}
        {!isLoading && !isWorkItemPage && isCreateOpen ? (
          <div className="px-[clamp(16px,3vw,34px)] empty:hidden">{renderScheduleAlerts()}</div>
        ) : null}
        {isLoading ? (
          <div className="grid min-h-0 flex-1 place-items-center px-6 text-sm font-medium text-[var(--workbench-muted)]">
            {t('issues.loading')}
          </div>
        ) : isWorkItemPage ? (
          <div className="min-h-0 flex-1">
            {renderWriteAccessError()}
            {configurationErrorMessage ? (
              <p
                className="mx-[clamp(16px,3vw,34px)] mt-5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-fg-red-700"
                role="alert"
              >
                {configurationErrorMessage}
              </p>
            ) : null}
            {/* The list under the page is hidden, so a failed action such as Duplicate reports here. */}
            {taskActionErrorMessage ? (
              <p
                className="mx-[clamp(16px,3vw,34px)] mt-5 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-fg-red-700"
                data-testid="work-item-page-action-error"
                role="alert"
              >
                {taskActionErrorMessage}
              </p>
            ) : null}
            {issueErrorMessage ? (
              <div className="grid gap-3 px-[clamp(16px,3vw,34px)] pt-5">
                {/* Without the list, a failed read must not read as a missing Work Item. */}
                {selectedIssue ? null : listBackLink}
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3"
                  data-testid="work-item-page-list-error"
                  role="alert"
                >
                  <p className="text-sm font-bold text-fg-red-700">{issueErrorMessage}</p>
                  {retryIssuesButton}
                </div>
              </div>
            ) : null}
            <div className="px-[clamp(16px,3vw,34px)] empty:hidden">{renderScheduleAlerts()}</div>
            {selectedIssue || !issueErrorMessage ? renderIssueDetail('page') : null}
          </div>
        ) : null}
    </>
  )
}

/** Sequence number of the latest detail control focus request; older requests stop at their next frame. */
let detailControlFocusRequest = 0

/**
 * Focuses and reveals a control after React commits a selected Team Issue detail update.
 *
 * A Work Item page replaces the list after navigation, so the control may appear some frames later;
 * at phone width the page also hides all but one part, so the control's part is shown first. Each
 * frame checks the control again until it is shown and focused, or the time runs out.
 *
 * A newer focus request, or a move to another Work Item, ends the earlier one, so a slow retry never
 * focuses a control of a Work Item opened after it.
 *
 * @param selector - Selector scoped to the active Team Issue detail pane.
 * @param isTargetShown - Tells whether the Work Item the request was made for is still the one shown.
 * @param deadline - `performance.now()` time after which the reveal gives up.
 * @param request - Sequence number of this request; a newer one replaces it.
 * @returns Nothing.
 */
function focusTeamIssueDetailControl(
  selector: string,
  isTargetShown: () => boolean,
  deadline = performance.now() + 3000,
  request = ++detailControlFocusRequest,
): void {
  requestAnimationFrame(() => {
    if (request !== detailControlFocusRequest || !isTargetShown()) return
    const detailPane = document.querySelector<HTMLElement>(
      '[data-testid="team-issue-detail-pane"]',
    )
    const control = detailPane?.querySelector<HTMLElement>(selector)
    if (control && control.getClientRects().length > 0) {
      control.focus()
      control.scrollIntoView({ block: 'nearest' })
      if (document.activeElement === control) return
    } else if (control) {
      const part = control.closest('[data-work-item-page-part]')?.getAttribute('data-work-item-page-part')
      const partSwitch = part
        ? detailPane?.querySelector<HTMLElement>(`[data-work-item-page-view="${part}"]`)
        : undefined
      if (partSwitch?.getAttribute('aria-pressed') !== 'true') partSwitch?.click()
    }
    if (performance.now() < deadline) focusTeamIssueDetailControl(selector, isTargetShown, deadline, request)
  })
}
