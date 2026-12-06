import { useCallback, useEffect, useMemo } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import {
  createPortfolioDashboardModel,
  listPortfolioDashboardErrors,
} from '../../features/portfolio-dashboard/model/portfolioDashboard'
import { usePortfolioDashboard } from '../../features/portfolio-dashboard/queries/usePortfolioDashboard'
import { resolveBrowserTimeZone } from '../../features/time-tracking/model/timePeriod'
import { usePlanningSnapshot } from '../../planning/queries/usePlanningSnapshot'
import { createProjectListRows } from '../../projects/model/projectAttention'
import { ProjectListView } from '../../projects/ui/ProjectListView'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { DirectoryArchiveImpactGate } from '../../workspace/ui/DirectoryArchiveImpactGate'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Renders the Project list of the Workspace, or of one Team when the route names it, in the
 * order the Projects need attention.
 *
 * @returns The Project list inside the Workspace shell.
 */
export function ProjectsPage() {
  const workspace = useWorkspaceRouteContext()
  const { teamId: routeTeamId } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const timeZone = useMemo(() => workspace.timeZone ?? resolveBrowserTimeZone(), [workspace.timeZone])
  const query = searchParams.get('q') ?? ''
  const quickAccessValue = searchParams.get('quickAccess')
  const quickAccessOnly = quickAccessValue === '1' || quickAccessValue === 'true'
  const { quickAccessItems } = workspace
  const teams = useMemo(() => {
    if (routeTeamId) return workspace.teams.filter((team) => team.id === routeTeamId)
    if (!quickAccessOnly) return workspace.teams
    const quickAccessTeamIds = new Set(quickAccessItems.map((item) => item.teamId))
    return workspace.teams.filter((team) => quickAccessTeamIds.has(team.id))
  }, [quickAccessItems, quickAccessOnly, routeTeamId, workspace.teams])
  const teamIds = useMemo(() => teams.map((team) => team.id), [teams])
  const accessToken = workspace.canLoadWorkspaceData ? workspace.accessToken : undefined
  const reads = usePortfolioDashboard(accessToken, teamIds, timeZone, workspace.softwareFactoryEnabled)
  const planning = usePlanningSnapshot(workspace.accessToken, workspace.canLoadWorkspaceData)
  const planningDenied = isGuestDenied(planning.error)
  // A revoked guest keeps the last snapshot in SWR next to the denial, so a denial drops it.
  const updateTargets = planningDenied ? undefined : planning.data?.updateTargets
  const model = useMemo(
    () => createPortfolioDashboardModel({
      teams,
      reads: reads.data?.teams ?? [],
      ...(updateTargets ? { updateTargets } : {}),
    }),
    [reads.data, teams, updateTargets],
  )
  const failedTeamNames = useMemo(
    () => (reads.error ? teams.map((team) => team.name) : model.failedTeamNames),
    [model.failedTeamNames, reads.error, teams],
  )
  const { isProjectQuickAccess } = workspace
  const rows = useMemo(() => {
    const listRows = createProjectListRows(model.rows, updateTargets)
    return quickAccessOnly
      ? listRows.filter((row) => isProjectQuickAccess({ teamId: row.teamId, projectId: row.projectId }))
      : listRows
  }, [isProjectQuickAccess, model.rows, quickAccessOnly, updateTargets])
  const title = routeTeamId
    ? t('projects.directory.teamTitle').replace('{team}', teams[0]?.name ?? t('workspace.team.missing'))
    : t(quickAccessOnly ? 'projects.list.quickAccessTitle' : 'projects.list.title')

  useEffect(() => {
    document.title = `${title} | ${t('app.title')}`
  }, [t, title])

  /** Keeps the filter text in the URL so a reload or a shared link shows the same rows. */
  const handleQueryChange = useCallback((nextQuery: string) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (nextQuery) next.set('q', nextQuery)
      else next.delete('q')
      return next
    }, { replace: true })
  }, [setSearchParams])

  return (
    <>
      <header className="workbench-header flex-none px-[clamp(16px,3vw,32px)] pb-2 pt-6 max-[600px]:pt-4">
        <h1 className="workbench-title break-words text-page-title" id="project-list-title">{title}</h1>
        {quickAccessOnly ? (
          <Link className="mt-1 inline-flex min-h-[44px] items-center text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline focus-visible:underline" to="/projects">
            {t('projects.list.showAll')}
          </Link>
        ) : null}
      </header>
      <WorkspaceRouteContent
        isLoading={Boolean(accessToken && reads.data === undefined && !reads.error) || (quickAccessOnly && workspace.isQuickAccessLoading)}
        sessionErrors={[
          reads.error,
          planning.error,
          ...listPortfolioDashboardErrors(reads.data?.teams ?? []),
        ]}
      >
        <div className="px-[clamp(16px,3vw,32px)] py-5">
          {quickAccessOnly && workspace.hasQuickAccessLoadError ? (
            <p className="mx-auto w-full max-w-[1080px] rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-3 text-app-body font-semibold text-[var(--workbench-warning)]" role="status">
              {t('projects.list.quickAccessFailed')}
            </p>
          ) : (
            <ProjectListView
              ArchiveImpactGate={workspace.onArchiveProject ? DirectoryArchiveImpactGate : undefined}
              failedTeamNames={failedTeamNames}
              hiddenProjectCount={model.hiddenProjectCount}
              locale={workspace.locale}
              onArchiveProject={workspace.onArchiveProject
                ? async (row) => {
                    await workspace.onArchiveProject?.(row.teamId, row.projectId)
                  }
                : undefined}
              onQueryChange={handleQueryChange}
              agentRunsFailed={model.agentRunsIncomplete}
              agentRunsTruncated={model.agentRunsTruncated}
              planningFailed={Boolean(planning.error) && !planningDenied}
              onRetry={() => {
                void reads.mutate()
                if (planning.error) void planning.mutate()
              }}
              query={query}
              rows={rows}
              t={t}
              tooLargeTeamNames={model.tooLargeTeamNames}
              tooManyTeams={reads.data?.tooManyTeams === true}
            />
          )}
        </div>
      </WorkspaceRouteContent>
    </>
  )
}

/**
 * Tells whether a read was denied because the reader is a guest, as Planning is, so the list
 * leaves its values out instead of reporting a failure.
 *
 * @param error - Read failure.
 * @returns Whether the server answered 403 with the guest denial code.
 */
function isGuestDenied(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    Reflect.get(error, 'status') === 403 && Reflect.get(error, 'code') === 'WorkspaceRoleDenied'
}
