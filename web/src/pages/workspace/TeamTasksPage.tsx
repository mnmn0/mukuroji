import type { CanonicalWorkItem } from '@mukuroji/contracts'
import { useEffect, useMemo, useState } from 'react'
import { useBlocker, useNavigate, useParams, useSearchParams } from 'react-router'
import { canMutateWorkspaceContent } from '../../auth/api'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { formatLocalCalendarDate } from '../../features/focus-queue/model/homeQueue'
import { planWeekdayKeys, readPlanLayout, writePlanLayout, type PlanLayout } from '../../features/plan/model/planCalendar'
import { createPlanScopeKey, readPlanScope, writePlanScope, type PlanScope } from '../../features/plan/model/planRows'
import { usePlanBulkEdit } from '../../features/plan/mutations/usePlanBulkEdit'
import { usePlanScheduleChange } from '../../features/plan/mutations/usePlanScheduleChange'
import { usePlanRows } from '../../features/plan/queries/usePlanRows'
import { PlanView } from '../../features/plan/ui/PlanView'
import { createTranslator } from '../../shared/i18n/i18n'
import { createProjectIssuesPath, createTeamIssuesPath } from '../../shared/routing/paths'
import { useWorkspaceCalendarSettings } from '../../workspace/queries/useWorkspaceCalendarSettings'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Team's Tasks: the plan of the viewer's own, the Team's, or one Project's Work Items,
 * with the scope kept in the URL so a link reopens the same view.
 *
 * @returns The plan inside the shared Workspace shell.
 */
export function TeamTasksPage() {
  const workspace = useWorkspaceRouteContext()
  const { teamId = '' } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const [includeCompleted, setIncludeCompleted] = useState(false)
  const { data: currentUser } = useCurrentUser(workspace.accessToken)
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  // A bulk apply whose answer never arrived lives only in this page, so leaving for another page
  // asks first; switching the scope or layout keeps the page and its toolbar.
  const [bulkApplyUnconfirmed, setBulkApplyUnconfirmed] = useState(false)
  const leaveBlocker = useBlocker(({ currentLocation, nextLocation }) =>
    bulkApplyUnconfirmed && currentLocation.pathname !== nextLocation.pathname)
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
  const scope = useMemo(
    () => readPlanScope(searchParams, teamId, projects.map((project) => project.id)),
    [projects, searchParams, teamId],
  )
  const plan = usePlanRows(workspace.accessToken, scope, includeCompleted, workspace.canLoadWorkspaceData && Boolean(team))
  const scheduleChange = usePlanScheduleChange({
    accessToken: workspace.accessToken,
    guardEnterpriseSession: workspace.guardEnterpriseSession,
    refresh: plan.retry,
  })
  const bulkHandlers = usePlanBulkEdit({
    accessToken: workspace.accessToken,
    guardEnterpriseSession: workspace.guardEnterpriseSession,
    refresh: plan.retry,
    rows: plan.rows,
    // Completed lines come and go with the toggle, so it is part of what the plan shows.
    viewKey: `${createPlanScopeKey(scope)}\u0000${includeCompleted ? 'with-completed' : 'open'}`,
    t,
  })
  // A move is offered only to the Team's own Projects, so it is left out where the scope spans Teams.
  const bulkProjectOptions = useMemo(
    () => scope.kind === 'mine' ? [] : projects.map((project) => ({ id: project.id, label: project.name })),
    [projects, scope.kind],
  )
  const canEdit = Boolean(team) && canMutateWorkspaceContent(currentUser)
  // Once offered, the bulk toolbar stays for this page even if editing is lost, read-only, so a
  // result it shows, and its undo once editing is back, are not dropped with it.
  const [bulkOffered, setBulkOffered] = useState(canEdit)
  if (canEdit && !bulkOffered) setBulkOffered(true)
  const layout = readPlanLayout(searchParams)
  const calendarSettings = useWorkspaceCalendarSettings(workspace.accessToken, workspace.canLoadWorkspaceData && layout === 'calendar')
  const teamsById = useMemo(() => new Map(workspace.teams.map((candidate) => [candidate.id, candidate])), [workspace.teams])

  /** Describes where a Work Item belongs, as "Team · Project". */
  const describeWorkItem = (workItem: CanonicalWorkItem) => {
    const owner = teamsById.get(workItem.teamId)
    const project = workItem.assignedProjectId
      ? owner?.projects.find((candidate) => candidate.id === workItem.assignedProjectId)
      : undefined
    return [owner?.name, project?.name].filter(Boolean).join(' · ') || undefined
  }

  /** Writes a new scope into the URL. */
  const changeScope = (next: PlanScope) => {
    setSearchParams(writePlanScope(searchParams, next))
  }

  /** Writes a new layout into the URL. */
  const changeLayout = (next: PlanLayout) => {
    setSearchParams(writePlanLayout(searchParams, next))
  }

  /** Opens the create form of the Project in scope, or of the Team. */
  const startCreate = () => {
    const path = scope.kind === 'project'
      ? createProjectIssuesPath(scope.projectId, teamId)
      : createTeamIssuesPath(teamId)
    const url = new URL(path, 'http://localhost')
    url.searchParams.set('create', '1')
    navigate(`${url.pathname}?${url.searchParams.toString()}`)
  }

  return (
    <WorkspaceRouteContent sessionErrors={[plan.error, calendarSettings.error]}>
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
        <PlanView
          describeWorkItem={describeWorkItem}
          includeCompleted={includeCompleted}
          onIncludeCompletedChange={setIncludeCompleted}
          onOpenWorkItem={workspace.onOpenTask}
          {...(canEdit ? { onCreate: startCreate, scheduleChange } : {})}
          // An apply whose answer is unknown keeps the bulk edit on the page, read-only, when the
          // viewer loses the right to edit, so it can be sent again once the right comes back.
          {...((canEdit || bulkApplyUnconfirmed || bulkOffered) && workspace.workspaceId
            ? { bulkEdit: { handlers: bulkHandlers, onUnconfirmedApplyChange: setBulkApplyUnconfirmed, projectOptions: bulkProjectOptions, workspaceId: workspace.workspaceId, writable: canEdit } }
            : {})}
          layout={layout}
          onLayoutChange={changeLayout}
          onScopeChange={changeScope}
          {...(calendarSettings.settings ? { weekStartDay: calendarSettings.settings.weekStartDay } : {})}
          plan={plan}
          projects={projects}
          scope={scope}
          t={t}
          teamId={teamId}
          today={formatLocalCalendarDate(new Date())}
        />
      </div>
    </WorkspaceRouteContent>
  )
}
