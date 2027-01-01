import type { CanonicalWorkItem } from '@mukuroji/contracts'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useBlocker, useNavigate, useParams, useSearchParams } from 'react-router'
import { canMutateWorkspaceContent } from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { formatLocalCalendarDate } from '../../features/focus-queue/model/homeQueue'
import { readPlanDisplay, writePlanDisplay, type PlanDisplay } from '../../features/plan/model/planDisplay'
import { planWeekdayKeys, readPlanLayout, writePlanLayout, type PlanLayout } from '../../features/plan/model/planCalendar'
import { createPlanScopeKey, readPlanScope, writePlanScope, type PlanScope } from '../../features/plan/model/planRows'
import { createPlanAssigneeOptions, createPlanTaskViewRowsKey, removePlanTaskViewParams, resolvePlanTaskViewTarget } from '../../features/plan/model/planTaskView'
import { useRestoredWorkItemCacheRefresh } from '../../issues/mutations/useRestoredWorkItemCacheRefresh'
import { usePlanDependencies } from '../../features/plan/mutations/usePlanDependencies'
import { usePlanBulkEdit } from '../../features/plan/mutations/usePlanBulkEdit'
import { usePlanHierarchyMove } from '../../features/plan/mutations/usePlanHierarchyMove'
import { usePlanTaskView } from '../../features/plan/mutations/usePlanTaskView'
import { usePlanScheduleChange } from '../../features/plan/mutations/usePlanScheduleChange'
import { usePlanRows } from '../../features/plan/queries/usePlanRows'
import { PlanTaskViewControls } from '../../features/plan/ui/PlanTaskViewControls'
import { PlanView } from '../../features/plan/ui/PlanView'
import { opensProjectPlanWorkItem } from '../../projects/model/projectPlanMode'
import { createTranslator } from '../../shared/i18n/i18n'
import { filterTaskViewAudienceTeams } from '../../task-views/model/taskViewSurfaceState'
import { createTeamIssuesPath } from '../../shared/routing/paths'
import { resolveWorkItemPersonOptions } from '../../work-items/model/workItemDisplay'
import { useWorkspaceAccess } from '../../workspace/queries/useWorkspaceAccess'
import { WorkspaceAccessApiError } from '../../workspace/api/errors'
import { useWorkspaceCalendarSettings } from '../../workspace/queries/useWorkspaceCalendarSettings'
import { useWorkCalendar } from '../../workspace/queries/useWorkCalendar'
import { useTeamWorkItemConfigurations } from '../../work-items/queries/useWorkItemConfigurations'
import { countTaskSchedulePolicyWorkingDays, createWorkspaceTaskScheduleCalendarPolicy } from '../../tasks/model/taskSchedule'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { readWorkItemArchiveFailureMessageKey } from '../../bulk-operations/model/workItemArchive'
import { applyWorkItemArchive } from '../../bulk-operations/mutations/workItemArchive'
import type { TeamIssue } from '../../issues/api/workItems'
import { useArchivedWorkItemsRefresh } from '../../issues/queries/useArchivedWorkItems'
import { ArchivedWorkItemsPanelContainer } from '../../issues/ui/ArchivedWorkItemsPanelContainer'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { canWriteTaskViewWorkItem } from '../../task-views/model/taskViewWorkItemPermission'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Team's Tasks: the plan of the viewer's own, the Team's, or one Project's Work Items,
 * with the scope kept in the URL so a link reopens the same view.
 *
 * @returns The plan inside the shared Workspace shell.
 */
export function TeamTasksPage() {
  const { teamId = '' } = useParams()
  return <PlanScreen teamId={teamId} />
}

/**
 * Tells whether a Project plan tab URL may open a plan other than the shown Team's: it names
 * another Team, or names none, so the route picks the owner again from the Project directory,
 * which may since have changed.
 *
 * @param search - Query string of the next URL.
 * @param teamId - Team whose plan is shown.
 * @returns Whether the URL does not name the shown Team.
 */
function leavesPlanTeam(search: string, teamId: string): boolean {
  return new URLSearchParams(search).get('teamId') !== teamId
}

/** Props of {@link PlanScreen}. */
export type PlanScreenProps = {
  /** Team whose plan is shown, and whose Projects the scope can pick. */
  teamId: string
  /** Project the plan is fixed to, as a Project's plan tab shows it; without it the scope can be switched. */
  projectId?: string
}

/**
 * Renders the plan of a Team with its editing, saved views, and output. A Team's Tasks let the
 * viewer switch the scope; a Project's plan tab fixes it to that Project.
 *
 * @param props - Team, and the Project the plan is fixed to.
 * @returns The plan inside the shared Workspace shell.
 */
export function PlanScreen({ teamId, projectId }: PlanScreenProps) {
  const workspace = useWorkspaceRouteContext()
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const { data: currentUser } = useCurrentUser(workspace.accessToken)
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  // A bulk apply whose answer never arrived lives only in this page, so leaving for another page
  // asks first; switching the scope or layout keeps the page and its toolbar. On a Project's plan
  // tab, another owning Team's plan, or a URL that names no Team (the owner it resolves to may
  // have changed), leaves this plan on the same path, and so does a Work Item or the create form,
  // which the tab sends on to the Team's page.
  const [bulkApplyUnconfirmed, setBulkApplyUnconfirmed] = useState(false)
  const leaveBlocker = useBlocker(({ currentLocation, nextLocation }) =>
    bulkApplyUnconfirmed && (currentLocation.pathname !== nextLocation.pathname ||
      projectId !== undefined && (opensProjectPlanWorkItem(nextLocation.search) ||
        leavesPlanTeam(nextLocation.search, teamId))))
  useEffect(() => {
    if (leaveBlocker.state !== 'blocked') return
    if (globalThis.window.confirm(t('plan.bulk.leaveUnconfirmed'))) leaveBlocker.proceed()
    else leaveBlocker.reset()
  }, [leaveBlocker, t])
  const team = workspace.teams.find((candidate) => candidate.id === teamId)
  const projects = useMemo(
    () => (team?.projects ?? []).map((project) => ({ id: project.id, name: project.name })),
    [team],
  )
  const scope = useMemo<PlanScope>(
    () => projectId === undefined
      ? readPlanScope(searchParams, teamId, projects.map((project) => project.id))
      : { kind: 'project', teamId, projectId },
    [projectId, projects, searchParams, teamId],
  )
  const canLoad = workspace.canLoadWorkspaceData && Boolean(team)
  const workspaceAccess = useWorkspaceAccess(workspace.accessToken, canLoad)
  const workspaceMembers = workspaceAccess.data?.members
  // A member who may not list the Workspace gets 403 and simply filters without names; any other
  // failure is shown with a retry. The error also goes to the page's session handling, which leaves
  // a plain 403 as it is and sends an ended or expired session to sign-in.
  const membersUnavailable = workspaceAccess.error !== undefined &&
    !(workspaceAccess.error instanceof WorkspaceAccessApiError && workspaceAccess.error.status === 403)
  const personOptions = useMemo(() => resolveWorkItemPersonOptions(workspaceMembers ?? []), [workspaceMembers])
  const personLabels = useMemo(
    () => Object.fromEntries((workspaceMembers ?? []).map((member) => [member.email, member.name ?? member.email])),
    [workspaceMembers],
  )
  const taskView = usePlanTaskView({
    accessToken: workspace.accessToken,
    enabled: canLoad,
    locale: workspace.locale,
    onSearchParamsChange: (next) => setSearchParams(next, { replace: true }),
    personLabels,
    scope,
    searchParams,
    t,
    ...(team ? { team } : {}),
  })
  // The plan waits for the view, so it reads closed Work Items only when the view keeps or asks for them.
  const planQuery = usePlanRows(workspace.accessToken, scope, taskView.includeClosed, canLoad && taskView.ready, {
    includeArchived: taskView.includeArchived,
    selectWorkItems: taskView.selectWorkItems,
  })
  // The Work Items are not read until the saved view is known, so the plan shows that wait as loading
  // instead of an empty plan.
  const plan = canLoad && !taskView.ready ? { ...planQuery, isLoading: true } : planQuery
  const assigneeOptions = useMemo(() => createPlanAssigneeOptions(plan.sourceWorkItems), [plan.sourceWorkItems])
  const { writableTeamIds } = taskView.controller
  const viewTeams = useMemo(() => {
    const writable = new Set(writableTeamIds)
    return filterTaskViewAudienceTeams(
      workspace.teams.map((candidate) => ({ id: candidate.id, name: candidate.name })),
      resolvePlanTaskViewTarget(scope).scope,
    ).filter((candidate) => writable.has(candidate.id))
  }, [scope, workspace.teams, writableTeamIds])
  const canEdit = Boolean(team) && canMutateWorkspaceContent(currentUser)
  const dependencies = usePlanDependencies({
    accessToken: workspace.accessToken,
    enabled: canLoad,
    editable: canEdit,
    ...(currentUser ? { user: currentUser } : {}),
    teams: workspace.teams,
    guardEnterpriseSession: workspace.guardEnterpriseSession,
    t,
  })
  const { retry: retryPlan } = plan
  const { refresh: refreshDependencies } = dependencies
  /**
   * Reads the plan's lines and the dependency graph again after a change. A change can break or
   * meet a dependency's rule, so the conflicts and the critical path follow the saved dates and
   * statuses as the bars do. Only the lines are waited for: a saved change reports its result once
   * they are read, and a graph read that hangs or fails is shown by the dependency list instead.
   * The graph is told about the lines' read, so it shows again only once both are read.
   */
  const refreshPlan = useCallback(async () => {
    const linesRead = retryPlan()
    void refreshDependencies(linesRead).catch(() => undefined)
    await linesRead
  }, [refreshDependencies, retryPlan])
  const scheduleChange = usePlanScheduleChange({
    accessToken: workspace.accessToken,
    guardEnterpriseSession: workspace.guardEnterpriseSession,
    refresh: refreshPlan,
  })
  const refreshArchivedWorkItems = useArchivedWorkItemsRefresh()
  /**
   * Reads the plan and the archived Work Items again after a bulk change. An archive, its retry,
   * or its undo moves Work Items between the plan and the archived list under it, so both follow.
   */
  const refreshAfterBulk = useCallback(async () => {
    await Promise.all([refreshPlan(), refreshArchivedWorkItems()])
  }, [refreshArchivedWorkItems, refreshPlan])
  const bulkHandlers = usePlanBulkEdit({
    accessToken: workspace.accessToken,
    guardEnterpriseSession: workspace.guardEnterpriseSession,
    refresh: refreshAfterBulk,
    rows: plan.rows,
    // The view's filters, "Include completed" among them, decide which lines show, so they are part
    // of what the plan shows. Columns and sorting are not, so a shared view's update to those keeps it.
    viewKey: `${createPlanScopeKey(scope)}\u0000${createPlanTaskViewRowsKey(taskView.definition)}`,
    scopeKey: createPlanScopeKey(scope),
    t,
  })
  // A move is offered only to the Team's own Projects, so it is left out where the scope spans Teams.
  const bulkProjectOptions = useMemo(
    () => scope.kind === 'mine' ? [] : projects.map((project) => ({ id: project.id, label: project.name })),
    [projects, scope.kind],
  )
  // Once offered, the bulk toolbar stays for this page even if editing is lost, read-only, so a
  // result it shows, and its undo once editing is back, are not dropped with it.
  const [bulkOffered, setBulkOffered] = useState(canEdit)
  if (canEdit && !bulkOffered) setBulkOffered(true)
  const layout = readPlanLayout(searchParams)
  // The timeline reads the calendar too: its weeks and quarters start where the Workspace's do, and
  // the day scale shades the days off.
  const calendarSettings = useWorkspaceCalendarSettings(workspace.accessToken, workspace.canLoadWorkspaceData)
  // A Project or Team calendar replaces the Workspace one (ADR 0058); across Teams only the
  // Workspace one applies.
  const workCalendar = useWorkCalendar(workspace.accessToken, scope.kind === 'mine' ? undefined : scope.teamId, scope.kind === 'project' ? scope.projectId : undefined, canLoad)
  const timelineCalendarFailed = Boolean(calendarSettings.error) || (scope.kind !== 'mine' && Boolean(workCalendar.error))
  // The days off are shaded only from the calendar that applies, once it is read; a stand-in would
  // shade days that may be working days. While a read of it fails, the calendar held may be out of
  // date, so nothing is shaded and the timeline offers a reload instead.
  const workingPolicy = useMemo(
    () => {
      if (scope.kind !== 'mine') return workCalendar.error ? undefined : workCalendar.data?.resolvedPolicy
      return !calendarSettings.error && calendarSettings.settings ? createWorkspaceTaskScheduleCalendarPolicy(calendarSettings.settings) : undefined
    },
    [calendarSettings.error, calendarSettings.settings, scope.kind, workCalendar.data?.resolvedPolicy, workCalendar.error],
  )
  // Tells whether a date is a working day under the calendar that applies; absent while unknown.
  const isWorkingDate = useMemo(
    () => workingPolicy ? (date: string) => countTaskSchedulePolicyWorkingDays(date, date, workingPolicy) > 0 : undefined,
    [workingPolicy],
  )
  const display = readPlanDisplay(taskView.definition)
  // Across Teams each line counts progress the way its own Team does, so every Team's settings are
  // read for the progress line; a Team or Project plan uses the settings its views already read.
  const progressTeamIds = useMemo(
    () => scope.kind === 'mine' ? [...new Set(plan.rows.map((row) => row.workItem.teamId))].sort() : [],
    [plan.rows, scope.kind],
  )
  const teamConfigurations = useTeamWorkItemConfigurations(workspace.accessToken, 'plan-progress', progressTeamIds, canLoad && display.showsProgressLine)
  const { configuration: viewConfiguration, configurationReadFailed, retryConfiguration } = taskView
  const configurationsByTeam = teamConfigurations.data?.configurationsByTeam
  // A failed re-read may hide a changed progress setting, so a Team or Project plan counts no
  // progress from the settings held until a retry succeeds, as the viewer's own plan does per Team.
  const progressConfigurationFor = useCallback(
    /**
     * Picks the Team settings that decide how a line's progress is counted.
     *
     * @param workItem - Work Item of the line.
     * @returns The line's own Team settings on the viewer's own plan, the shown Team's settings
     * otherwise, or null while those settings are unknown or their latest read failed.
     */
    (workItem: CanonicalWorkItem) => {
      if (scope.kind === 'mine') return configurationsByTeam?.[workItem.teamId]?.configuration ?? null
      return configurationReadFailed ? null : viewConfiguration ?? null
    },
    [configurationReadFailed, configurationsByTeam, scope.kind, viewConfiguration],
  )
  const progressSettingsFailed = display.showsProgressLine && (scope.kind === 'mine'
    ? Boolean(teamConfigurations.error) || (teamConfigurations.data?.failedTeamIds.length ?? 0) > 0
    : configurationReadFailed)
  /** Reads again the Team settings whose failed read left progress uncounted. */
  const retryProgressSettings = () => {
    if (scope.kind === 'mine') void teamConfigurations.mutate()
    else retryConfiguration()
  }
  const hierarchyMove = usePlanHierarchyMove({
    accessToken: workspace.accessToken,
    guardEnterpriseSession: workspace.guardEnterpriseSession,
    hierarchyFor: plan.hierarchyFor,
    refresh: refreshPlan,
    t,
  })
  const [archiveRunner] = useState(() => createMutationRequestRunner())
  const { writableProjectScopes } = taskView.controller
  /** Tells whether the viewer may restore one archived Work Item in its current Team or Project. */
  const canRestoreArchived = useCallback(
    (workItem: TeamIssue) => canEdit && canWriteTaskViewWorkItem({ writableProjectScopes, writableTeamIds }, workItem),
    [canEdit, writableProjectScopes, writableTeamIds],
  )
  /**
   * Restores one archived Work Item, then reads the plan, the archived list, and the Work Item's
   * Team list and detail again, whether or not the restore went through, since a failure is often
   * a revision someone else changed.
   *
   * @param workItem - Archived Work Item at the revision the viewer saw.
   */
  const refreshRestoredWorkItem = useRestoredWorkItemCacheRefresh(workspace.accessToken)
  const restoreArchived = async (workItem: TeamIssue) => {
    const workspaceId = workspace.workspaceId
    if (!workspace.accessToken || !workspaceId) return
    try {
      await workspace.guardEnterpriseSession(applyWorkItemArchive({
        accessToken: workspace.accessToken,
        archived: false,
        fallbackErrorMessage: t('issues.archive.restoreError'),
        localizeFailure: (code) => {
          const key = readWorkItemArchiveFailureMessageKey(code)
          return key ? t(key) : undefined
        },
        runner: archiveRunner,
        target: workItem,
        workspaceId,
      }))
    } finally {
      await Promise.all([refreshPlan(), refreshArchivedWorkItems(), refreshRestoredWorkItem(workItem)]).catch(() => undefined)
    }
  }
  const teamsById = useMemo(() => new Map(workspace.teams.map((candidate) => [candidate.id, candidate])), [workspace.teams])

  /** Describes where a Work Item belongs, as "Team · Project". */
  const describeWorkItem = (workItem: CanonicalWorkItem) => {
    const owner = teamsById.get(workItem.teamId)
    const project = workItem.assignedProjectId
      ? owner?.projects.find((candidate) => candidate.id === workItem.assignedProjectId)
      : undefined
    return [owner?.name, project?.name].filter(Boolean).join(' · ') || undefined
  }

  /** Writes a new scope into the URL; a saved view belongs to one scope, so its selection is dropped. */
  const changeScope = (next: PlanScope) => {
    setSearchParams(writePlanScope(removePlanTaskViewParams(searchParams), next))
  }

  /** Writes a new layout into the URL. */
  const changeLayout = (next: PlanLayout) => {
    setSearchParams(writePlanLayout(searchParams, next))
  }

  /**
   * Opens the Team's create form, starting in the Project in scope and, when days were picked on
   * the calendar, running from the first to the last.
   *
   * @param range - Days picked, in order.
   */
  const startCreate = (range?: { startDate: string; endDate: string }) => {
    const query = new URLSearchParams({ create: '1' })
    if (scope.kind === 'project') query.set('projectId', scope.projectId)
    if (range) {
      query.set('startDate', range.startDate)
      query.set('dueDate', range.endDate)
    }
    navigate(`${createTeamIssuesPath(teamId)}?${query.toString()}`)
  }

  return (
    <WorkspaceRouteContent sessionErrors={[plan.error, calendarSettings.error, workCalendar.error, teamConfigurations.error, ...(teamConfigurations.data?.errors ?? []), workspaceAccess.error, ...dependencies.sessionErrors, ...taskView.sessionErrors]}>
      <div className="grid gap-3 px-[clamp(16px,3vw,32px)] py-4">
        {layout === 'calendar' && calendarSettings.error ? (
          <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-calendar-settings-error" role="status">
            <span>
              {calendarSettings.settings
                ? t('plan.calendar.weekStartReloadError').replace('{day}', t(planWeekdayKeys[calendarSettings.settings.weekStartDay] ?? 'plan.calendar.day.mon'))
                : t('plan.calendar.weekStartError')}
            </span>
            <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" onClick={calendarSettings.retry} type="button">
              {t('plan.retry')}
            </button>
          </div>
        ) : null}
        {layout === 'timeline' && display.scale !== 'auto' && timelineCalendarFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-timeline-calendar-error" role="status">
            <span>{t('plan.display.calendarError')}</span>
            <button
              className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]"
              onClick={() => {
                calendarSettings.retry()
                void workCalendar.mutate()
              }}
              type="button"
            >
              {t('plan.retry')}
            </button>
          </div>
        ) : null}
        {layout === 'timeline' && progressSettingsFailed ? (
          <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-progress-settings-error" role="status">
            <span>{t('plan.display.progressSettingsError')}</span>
            <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" onClick={retryProgressSettings} type="button">
              {t('plan.retry')}
            </button>
          </div>
        ) : null}
        <PlanView
          describeWorkItem={describeWorkItem}
          includeCompleted={taskView.includeCompleted}
          // A change made before the saved views are read would replace the linked or default view
          // instead of adding to it, so the view's settings wait for them, a failed read included.
          includeCompletedDisabled={!taskView.editable}
          onIncludeCompletedChange={taskView.changeIncludeCompleted}
          // Until the saved views are read the lines may be the built-in view's, so output waits too.
          // Without the Team settings no saved view can open, and choosing the built-in view does
          // not settle the lines either, so the note asks for the settings to be read again.
          {...(taskView.settled ? {} : { viewUnsettled: taskView.configurationUnavailable ? 'configuration' : 'view' })}
          {...(taskView.controller.activeSavedView ? { viewName: taskView.controller.activeSavedView.name } : {})}
          viewChanged={taskView.controller.isDirty}
          {...(taskView.filtered && taskView.editable ? { onClearFilters: taskView.clearFilters } : {})}
          viewControls={(
            <PlanTaskViewControls
              assigneeOptions={assigneeOptions}
              configurationUnavailable={taskView.configurationUnavailable}
              onRetryConfiguration={taskView.retryConfiguration}
              membersUnavailable={membersUnavailable}
              onRetryMembers={() => void workspaceAccess.mutate()}
              personOptions={personOptions}
              {...(taskView.configuration ? { configuration: taskView.configuration } : {})}
              controller={taskView.controller}
              definition={taskView.definition}
              filtersDisabled={!taskView.editable}
              locale={workspace.locale}
              onClearFilters={taskView.clearFilters}
              onDefinitionChange={taskView.changeDefinition}
              {...(taskView.teamId ? { teamId: taskView.teamId } : {})}
              t={t}
              teams={viewTeams}
            />
          )}
          onOpenWorkItem={workspace.onOpenTask}
          dependencies={{
            ...dependencies,
            onOpenEndpoint: (workItem) => navigate(createTeamIssuesPath(workItem.teamId, workItem.id)),
          }}
          {...(canEdit
            ? { onCreate: () => startCreate(), onCreateRange: (startDate: string, endDate: string) => startCreate({ endDate, startDate }), scheduleChange, hierarchyMove }
            : {})}
          // An apply whose answer is unknown keeps the bulk edit on the page, read-only, when the
          // viewer loses the right to edit, so it can be sent again once the right comes back.
          {...((canEdit || bulkApplyUnconfirmed || bulkOffered) && workspace.workspaceId
            ? { bulkEdit: { handlers: bulkHandlers, onUnconfirmedApplyChange: setBulkApplyUnconfirmed, projectOptions: bulkProjectOptions, workspaceId: workspace.workspaceId, writable: canEdit } }
            : {})}
          layout={layout}
          onLayoutChange={changeLayout}
          {...(projectId === undefined ? { onScopeChange: changeScope } : {})}
          {...(calendarSettings.settings ? { weekStartDay: calendarSettings.settings.weekStartDay, fiscalYearStartMonth: calendarSettings.settings.fiscalYearStartMonth } : {})}
          display={display}
          // Like the filters, the display waits for the saved views, so a change adds to the view.
          {...(taskView.editable ? { onDisplayChange: (next: PlanDisplay) => taskView.changeDefinition(writePlanDisplay(taskView.definition, next)) } : {})}
          {...(isWorkingDate ? { isWorkingDate } : {})}
          progressConfigurationFor={progressConfigurationFor}
          plan={plan}
          projects={projects}
          scope={scope}
          t={t}
          teamId={teamId}
          today={formatLocalCalendarDate(new Date())}
        />
        {/* Archived Work Items leave the plan, so a Team's or a Project's are listed under it to be restored. */}
        {scope.kind === 'mine' ? null : (
          <ArchivedWorkItemsPanelContainer
            accessToken={workspace.accessToken}
            canRestore={canRestoreArchived}
            key={createPlanScopeKey(scope)}
            locale={workspace.locale}
            {...(canEdit && workspace.workspaceId ? { onRestore: restoreArchived } : {})}
            scope={scope.kind === 'project' ? { kind: 'project', id: scope.projectId } : { kind: 'team', id: scope.teamId }}
            t={t}
          />
        )}
      </div>
    </WorkspaceRouteContent>
  )
}
