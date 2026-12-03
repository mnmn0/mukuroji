import type { AnalyticsReport } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { queryAnalytics } from '../../analytics/api'
import { getDefaultAnalyticsTimeZone } from '../../analytics/model/defaults'
import { serializeAnalyticsRouteState } from '../../analytics/model/queryState'
import {
  createScorecardSections,
  createTeamScorecardQuery,
  sortTeamReports,
  type TeamScorecardPeriod,
} from '../../analytics/model/teamScorecard'
import { useAnalyticsQuery, useAnalyticsReports } from '../../analytics/queries/useAnalyticsQueries'
import { TeamAnalyticsView, type TeamAnalyticsTab } from '../../analytics/ui/TeamAnalyticsView'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders a Team's analytics: the AI-driven development scorecard and the saved reports.
 *
 * The tab and period live in the URL (`?view=reports`, `?days=90`) so they survive a reload and can be shared.
 *
 * @returns Team analytics content rendered inside the shared Workspace shell.
 */
export function TeamAnalyticsPage() {
  const workspace = useWorkspaceRouteContext()
  const params = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const teamId = params.teamId
  const tab: TeamAnalyticsTab = searchParams.get('view') === 'reports' ? 'reports' : 'scorecard'
  const period: TeamScorecardPeriod = searchParams.get('days') === '90' ? 90 : 30
  const canLoad = workspace.canLoadWorkspaceData && Boolean(teamId)
  const [timeZone] = useState(() => getDefaultAnalyticsTimeZone())
  // The key leaves out the time, and the loader reads it when it runs, so every refresh (period switch, retry,
  // focus revalidation) asks for the scorecard up to now.
  const scorecardKey = teamId ? JSON.stringify({ teamId, period, timeZone }) : 'null'
  const scorecard = useAnalyticsQuery(
    workspace.accessToken,
    scorecardKey,
    canLoad && tab === 'scorecard' && teamId !== undefined,
    (token) => teamId
      ? queryAnalytics(token, createTeamScorecardQuery(teamId, period, new Date(), timeZone))
      : Promise.reject(new Error('No Team')),
  )
  const reports = useAnalyticsReports(workspace.accessToken, canLoad && tab === 'reports')
  const sortedReports = useMemo(
    () => teamId ? sortTeamReports(reports.data?.reports ?? [], teamId) : [],
    [reports.data?.reports, teamId],
  )

  /**
   * Writes one search parameter, removing it when it holds the default.
   *
   * @param key - Search parameter.
   * @param value - New value, or undefined for the default.
   */
  const setParam = (key: string, value: string | undefined) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (value === undefined) next.delete(key)
      else next.set(key, value)
      return next
    }, { replace: true })
  }

  return (
    <WorkspaceRouteContent sessionErrors={[scorecard.error, reports.error]}>
      <div className="px-[clamp(16px,3vw,34px)] py-5">
        <TeamAnalyticsView
          hasReportsError={Boolean(reports.error)}
          hasScorecardError={Boolean(scorecard.error)}
          isReportsLoading={Boolean(reports.key && reports.isLoading)}
          isScorecardLoading={Boolean(scorecard.key && scorecard.isLoading)}
          locale={workspace.locale}
          newReportPath="/reports"
          period={period}
          reportPath={createReportPath}
          reports={sortedReports}
          sections={createScorecardSections(scorecard.data)}
          t={t}
          tab={tab}
          onPeriodChange={(days) => setParam('days', days === 30 ? undefined : String(days))}
          onRetryReports={() => { void reports.mutate() }}
          onRetryScorecard={() => { void scorecard.mutate() }}
          onTabChange={(next) => setParam('view', next === 'scorecard' ? undefined : next)}
        />
      </div>
    </WorkspaceRouteContent>
  )
}

/**
 * Builds the report editor URL that opens a saved report with its own filter and time zone.
 *
 * @param report - Saved report.
 * @returns `/reports` with the report's route state.
 */
function createReportPath(report: AnalyticsReport): string {
  const state = serializeAnalyticsRouteState({
    builder: false,
    filter: report.filter,
    ...(report.forecastBaseline ? { forecastBaseline: report.forecastBaseline } : {}),
    ...(report.forecastWeighting ? { forecastWeighting: report.forecastWeighting } : {}),
    reportId: report.id,
    timezone: report.timeZone,
  })
  return `/reports?${state.toString()}`
}
