import {
  DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS,
  isSummaryMonth,
  shiftSummaryMonth,
} from '@mukuroji/contracts'
import { useMemo } from 'react'
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router'
import { TeamMonthlySummaryContainer } from '../../features/time-tracking/ui/TeamMonthlySummaryContainer'
import { TeamWeeklyReportsContainer } from '../../features/time-tracking/ui/TeamWeeklyReportsContainer'
import { TeamWeeklySummaryContainer } from '../../features/time-tracking/ui/TeamWeeklySummaryContainer'
import { TimeApprovalQueueContainer } from '../../features/time-tracking/ui/TimeApprovalQueueContainer'
import { TimePeriodCloseContainer } from '../../features/time-tracking/ui/TimePeriodCloseContainer'
import { TimeReportContainer } from '../../features/time-tracking/ui/TimeReportContainer'
import { TimeTrackingViewTabs, type TimeTrackingView } from '../../features/time-tracking/ui/TimeTrackingViewTabs'
import { resolveBrowserTimeZone, resolveWeekStart, shiftWeek } from '../../features/time-tracking/model/timePeriod'
import { useTeamMonthlySummary, useTeamWeeklySummary } from '../../features/time-tracking/queries/useWeeklyReports'
import { useWorkspaceCalendarSettings } from '../../workspace/queries/useWorkspaceCalendarSettings'
import { useWorkspaceTimeEntryCategories } from '../../workspace/queries/useWorkspaceTimeEntryCategories'
import { TimeEntryCategoryContext } from '../../features/time-tracking/ui/timeEntryCategoryContext'
import { resolveTimeReportGroupBy, resolveTimeReportRange } from '../../features/time-tracking/model/timeReport'
import { useWorkspaceWorkItems } from '../../issues/queries/useWorkItems'
import type { ProjectDirectoryProject } from '../../projects/api'
import { useWorkspaceProjectMembers } from '../../projects/queries/useProjectMembers'
import { useWorkItemConfiguration } from '../../work-items/queries/useWorkItemConfigurations'
import { createTranslator } from '../../shared/i18n/i18n'
import { createMyTimePath, createTeamTimeTrackingPath } from '../../shared/routing/paths'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

const emptyTeamProjects: ProjectDirectoryProject[] = []

/**
 * Returns the current calendar month in the browser's time zone.
 *
 * @returns Month as `YYYY-MM`.
 */
function currentMonth(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

/**
 * Renders a Team's time management: the managers' weekly report status, the weekly and monthly
 * summaries, the approval queue, the Team report with its CSV export and budgets, and the month
 * close. A member's own time and weekly report live on their own page, so a link to the views
 * this page once had for them opens that page.
 *
 * The view, week, and report period live in the URL so a reload or shared link opens the same view.
 *
 * @returns Time tracking content inside the Workspace shell.
 */
export function TeamTimeTrackingPage() {
  const workspace = useWorkspaceRouteContext()
  const teamId = useParams().teamId
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const viewParam = searchParams.get('view')
  const view: TimeTrackingView = viewParam === 'approvals' ||
    viewParam === 'report' ||
    viewParam === 'periods' ||
    viewParam === 'weekly-summary' ||
    viewParam === 'monthly-summary'
    ? viewParam
    : 'team-weekly-reports'
  // The member's timesheet and weekly report moved to their own page.
  const isMemberView = viewParam === 'timesheet' || viewParam === 'weekly-report'
  const reportFrom = searchParams.get('from')
  const reportTo = searchParams.get('to')
  const reportRange = useMemo(() => resolveTimeReportRange(reportFrom, reportTo), [reportFrom, reportTo])
  const reportGroupBy = resolveTimeReportGroupBy(searchParams.get('groupBy'))
  const activeTeam = workspace.teams.find((team) => team.id === teamId)
  // Nothing is read while a link to a member view is sent to the member's own page.
  const enabled = workspace.canLoadWorkspaceData && activeTeam !== undefined && !isMemberView
  const accessToken = enabled ? workspace.accessToken : undefined
  const calendarSettings = useWorkspaceCalendarSettings(accessToken, enabled)
  const weekStartDay = calendarSettings.settings?.weekStartDay
  const categories = useWorkspaceTimeEntryCategories(accessToken, enabled)
  // Until the Workspace categories load, saved entries are labelled with the built-in names; a
  // failed read says so and offers to read them again.
  const categorySettings = categories.settings ?? DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS
  const requestedWeek = searchParams.get('week') ?? undefined
  const weekStart = resolveWeekStart(requestedWeek, undefined, weekStartDay)
  // Until the week start is known, view tabs keep the requested week as is, so a provisional
  // Monday-based date never replaces it in the URL.
  const linkWeek = calendarSettings.settings ? weekStart : requestedWeek
  // Filtered on the server, so other Teams' Work Items cannot push the read past its size limit.
  const teamWorkItemFilter = useMemo(() => ({ teamId: teamId ?? '' }), [teamId])
  // The weekly and monthly summaries are counted on the server, so they do not read the Team's Work Items here.
  const workItems = useWorkspaceWorkItems(
    accessToken,
    enabled && view !== 'weekly-summary' && view !== 'monthly-summary' && view !== 'periods',
    false,
    teamWorkItemFilter,
  )
  const projectMembers = useWorkspaceProjectMembers(
    accessToken,
    activeTeam?.id,
    activeTeam?.projects ?? emptyTeamProjects,
    enabled && (view === 'approvals' || view === 'report' || view === 'team-weekly-reports'),
  )
  const workItemTitles = useMemo(
    () => Object.fromEntries((workItems.data ?? [])
      .filter((item) => item.teamId === teamId)
      .map((item) => [item.id, item.title])),
    [teamId, workItems.data],
  )
  // Read here, not in its view, so a session failure reaches the page's session error handling.
  const weeklySummary = useTeamWeeklySummary(
    view === 'weekly-summary' && calendarSettings.settings ? accessToken : undefined,
    teamId ?? '',
    weekStart,
  )
  const requestedMonth = searchParams.get('month')
  const month = isSummaryMonth(requestedMonth) ? requestedMonth : currentMonth()
  const monthlySummary = useTeamMonthlySummary(view === 'monthly-summary' ? accessToken : undefined, teamId ?? '', month)
  const lookupError = workItems.error ?? projectMembers.error ?? projectMembers.data?.errors[0]
  const memberNames = useMemo(() => {
    const names: Record<string, string> = {}
    for (const access of projectMembers.data?.members ?? []) {
      names[access.member.id] = access.member.name ?? access.member.email ?? access.member.id
    }
    return names
  }, [projectMembers.data?.members])
  const teamProjects = activeTeam?.projects ?? emptyTeamProjects
  const projectNames = useMemo(
    () => Object.fromEntries(teamProjects.map((project) => [project.id, project.name])),
    [teamProjects],
  )
  // The rate card offers the Team's job roles; archived ones stay readable only on rows that use them.
  const workItemConfiguration = useWorkItemConfiguration(accessToken, teamId, enabled && view === 'report')
  // Absent until read, so a failed or pending read is not shown as a Team without job roles.
  const jobRoles = useMemo(
    () => workItemConfiguration.data && (workItemConfiguration.data.configuration.jobRoles ?? [])
      .filter((jobRole) => !jobRole.archived)
      .map((jobRole) => ({ id: jobRole.id, name: jobRole.name })),
    [workItemConfiguration.data],
  )
  const reportLabels = useMemo(() => ({
    members: memberNames,
    projects: projectNames,
    workItems: workItemTitles,
  }), [memberNames, projectNames, workItemTitles])

  /**
   * Opens a view and week through the URL.
   *
   * @param nextView - View to show.
   * @param nextWeekStart - First day of the week to show; undefined shows the current week.
   */
  const open = (nextView: TimeTrackingView, nextWeekStart: string | undefined) => {
    void navigate(createTeamTimeTrackingPath(teamId ?? '', nextView, nextWeekStart), { replace: true })
  }

  /**
   * Moves the week shown; 0 returns to the current week.
   *
   * @param weeks - Weeks to move.
   */
  const moveWeek = (weeks: number) => {
    open(view, weeks === 0 ? resolveWeekStart(null, undefined, weekStartDay) : shiftWeek(weekStart, weeks, weekStartDay))
  }

  /**
   * Moves the month shown by the monthly summary; 0 returns to the current month.
   *
   * @param months - Months to move.
   */
  const moveMonth = (months: number) => {
    open('monthly-summary', months === 0 ? undefined : shiftSummaryMonth(month, months))
  }

  if (isMemberView) return <Navigate replace to={createMyTimePath(requestedWeek, searchParams.get('exactWeek') === '1')} />
  if (!teamId) return null

  /**
   * Builds the link of a view tab.
   *
   * @param candidate - View the tab opens.
   * @returns The tab's path.
   */
  const tabHref = (candidate: TimeTrackingView) => {
    if (candidate === 'report') {
      return createTeamTimeTrackingPath(teamId, 'report', undefined, { ...reportRange, groupBy: reportGroupBy })
    }
    if (candidate === 'periods') return createTeamTimeTrackingPath(teamId, 'periods')
    if (candidate === 'monthly-summary') return createTeamTimeTrackingPath(teamId, 'monthly-summary', requestedMonth === null ? undefined : month)
    return createTeamTimeTrackingPath(teamId, candidate, linkWeek)
  }

  return (
    <WorkspaceRouteContent sessionErrors={[workItems.error, projectMembers.error, calendarSettings.error, weeklySummary.error, monthlySummary.error, workItemConfiguration.error, categories.error]}>
      <TimeEntryCategoryContext value={categorySettings}>
        <div className="grid min-w-0 gap-4 px-[clamp(16px,3vw,34px)] py-5">
          <TimeTrackingViewTabs
            getHref={tabHref}
            onSelect={(candidate) => { void navigate(tabHref(candidate), { replace: true }) }}
            t={t}
            view={view}
          />
          {lookupError ? (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
              <span>{t('timeTracking.page.lookupError')}</span>
              <button
                className="workbench-button-secondary min-h-8 px-3"
                onClick={() => { void Promise.all([workItems.mutate(), projectMembers.mutate()]).catch(() => undefined) }}
                type="button"
              >
                {t('timeTracking.page.lookupRetry')}
              </button>
            </div>
          ) : null}
          {categories.error && !categories.settings ? (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
              <span>{t('timeTracking.page.categoryNamesError')}</span>
              <button className="workbench-button-secondary min-h-8 px-3" onClick={categories.retry} type="button">
                {t('timeTracking.page.calendarSettingsRetry')}
              </button>
            </div>
          ) : null}
          {view === 'report' ? (
            <TimeReportContainer
              accessToken={accessToken}
              fiscalYearStartMonth={calendarSettings.settings?.fiscalYearStartMonth}
              // Budgets can still take dates when the fiscal year cannot be read; only a failure
              // before any successful read hides the fiscal years.
              hasFiscalYearError={Boolean(calendarSettings.error) && !calendarSettings.settings}
              onRetryFiscalYear={calendarSettings.retry}
              groupBy={reportGroupBy}
              hasJobRoleError={Boolean(workItemConfiguration.error)}
              {...(jobRoles ? { jobRoles } : {})}
              key={`${teamId}:report`}
              labels={reportLabels}
              locale={workspace.locale}
              onChange={(range, groupBy) => {
                void navigate(createTeamTimeTrackingPath(teamId, 'report', undefined, { ...range, groupBy }), { replace: true })
              }}
              onRetryJobRoles={() => { void workItemConfiguration.mutate().catch(() => undefined) }}
              projects={teamProjects}
              range={reportRange}
              teamId={teamId}
            />
          ) : view === 'periods' ? (
            <TimePeriodCloseContainer
              accessToken={accessToken}
              key={`${teamId}:periods`}
              locale={workspace.locale}
              teamId={teamId}
              timeZone={workspace.timeZone ?? resolveBrowserTimeZone()}
            />
          ) : view === 'monthly-summary' ? (
            <TeamMonthlySummaryContainer
              error={monthlySummary.error}
              key={`${teamId}:monthly-summary:${month}`}
              locale={workspace.locale}
              month={month}
              onMoveMonth={moveMonth}
              onRetry={() => { void monthlySummary.mutate().catch(() => undefined) }}
              projectNames={projectNames}
              summary={monthlySummary.data}
              teamId={teamId}
              teamName={activeTeam?.name ?? teamId}
            />
          ) : !calendarSettings.settings ? (
            calendarSettings.error ? (
              <div className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
                <span>{t('timeTracking.page.calendarSettingsError')}</span>
                <button
                  className="workbench-button-secondary min-h-8 px-3"
                  onClick={calendarSettings.retry}
                  type="button"
                >
                  {t('timeTracking.page.calendarSettingsRetry')}
                </button>
              </div>
            ) : (
              // Weekly views are laid out only once the Workspace week start is known.
              <p className="text-sm font-medium text-[var(--workbench-muted)]" role="status">
                {t('timeTracking.page.calendarSettingsLoading')}
              </p>
            )
          ) : view === 'approvals' ? (
            <TimeApprovalQueueContainer
              accessToken={accessToken}
              key={`${teamId}:approvals`}
              locale={workspace.locale}
              memberNames={memberNames}
              onMoveWeek={moveWeek}
              teamId={teamId}
              weekStart={weekStart}
              weekStartDay={calendarSettings.settings.weekStartDay}
              workItemTitles={workItemTitles}
            />
          ) : view === 'weekly-summary' ? (
            <TeamWeeklySummaryContainer
              error={weeklySummary.error}
              key={`${teamId}:weekly-summary:${weekStart}`}
              locale={workspace.locale}
              onMoveWeek={moveWeek}
              onRetry={() => { void weeklySummary.mutate().catch(() => undefined) }}
              projectNames={projectNames}
              summary={weeklySummary.data}
              teamId={teamId}
              teamName={activeTeam?.name ?? teamId}
              weekStart={weekStart}
              weekStartDay={calendarSettings.settings.weekStartDay}
            />
          ) : (
            <TeamWeeklyReportsContainer
              accessToken={accessToken}
              key={`${teamId}:team-weekly-reports:${weekStart}`}
              locale={workspace.locale}
              memberNames={memberNames}
              onMoveWeek={moveWeek}
              projectNames={projectNames}
              teamId={teamId}
              weekStart={weekStart}
              weekStartDay={calendarSettings.settings.weekStartDay}
            />
          )}
        </div>
      </TimeEntryCategoryContext>
    </WorkspaceRouteContent>
  )
}
