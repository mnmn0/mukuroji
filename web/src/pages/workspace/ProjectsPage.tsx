import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import {
  createPortfolioDashboardModel,
  listPortfolioDashboardErrors,
} from '../../features/portfolio-dashboard/model/portfolioDashboard'
import { usePortfolioDashboard } from '../../features/portfolio-dashboard/queries/usePortfolioDashboard'
import { usePlanningSnapshot } from '../../planning/queries/usePlanningSnapshot'
import { createProjectListRows } from '../../projects/model/projectAttention'
import { ProjectListView } from '../../projects/ui/ProjectListView'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkspaceRouteContent } from '../../workspace/ui/WorkspaceRoute'
import { DirectoryArchiveImpactGate } from '../../workspace/ui/DirectoryArchiveImpactGate'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Reads the browser's IANA time zone, which budget periods are measured in.
 *
 * @returns The time zone, or UTC when the browser does not report one.
 */
function readBrowserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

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
  const timeZone = useMemo(() => readBrowserTimeZone(), [])
  const teams = useMemo(
    () => routeTeamId ? workspace.teams.filter((team) => team.id === routeTeamId) : workspace.teams,
    [routeTeamId, workspace.teams],
  )
  const teamIds = useMemo(() => teams.map((team) => team.id), [teams])
  const accessToken = workspace.canLoadWorkspaceData ? workspace.accessToken : undefined
  const reads = usePortfolioDashboard(accessToken, teamIds, timeZone, workspace.softwareFactoryEnabled)
  const planning = usePlanningSnapshot(workspace.accessToken, workspace.canLoadWorkspaceData)
  const query = searchParams.get('q') ?? ''
  const quickAccessValue = searchParams.get('quickAccess')
  const quickAccessOnly = quickAccessValue === '1' || quickAccessValue === 'true'
  const projectSignature = useMemo(
    () => teams.map((team) => `${team.id}:${team.projects.map((project) => project.id).join(',')}`).join('\n'),
    [teams],
  )
  const teamIdsKey = teamIds.join('\n')
  const readProjectSignature = useRef({ teams: teamIdsKey, projects: projectSignature })
  const model = useMemo(
    () => createPortfolioDashboardModel({
      teams,
      reads: reads.data?.teams ?? [],
      ...(planning.data ? { updateTargets: planning.data.updateTargets } : {}),
    }),
    [planning.data, reads.data, teams],
  )
  const { isProjectQuickAccess } = workspace
  const rows = useMemo(() => {
    const listRows = createProjectListRows(model.rows, planning.data?.updateTargets)
    return quickAccessOnly
      ? listRows.filter((row) => isProjectQuickAccess({ teamId: row.teamId, projectId: row.projectId }))
      : listRows
  }, [isProjectQuickAccess, model.rows, planning.data?.updateTargets, quickAccessOnly])
  const title = routeTeamId
    ? t('projects.directory.teamTitle').replace('{team}', teams[0]?.name ?? t('workspace.team.missing'))
    : t(quickAccessOnly ? 'projects.list.quickAccessTitle' : 'projects.list.title')
  const { mutate: mutateReads } = reads

  // The portfolio is keyed by Team only, so read it again when a Project is created or removed.
  // A change of Teams already changes the key and reads it, so only same-Team changes reread.
  useEffect(() => {
    const previous = readProjectSignature.current
    if (previous.projects === projectSignature) return
    readProjectSignature.current = { teams: teamIdsKey, projects: projectSignature }
    if (previous.teams === teamIdsKey) void mutateReads()
  }, [mutateReads, projectSignature, teamIdsKey])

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
        isLoading={Boolean(accessToken && reads.data === undefined && !reads.error)}
        sessionErrors={[
          reads.error,
          planning.error,
          ...listPortfolioDashboardErrors(reads.data?.teams ?? []),
        ]}
      >
        <div className="px-[clamp(16px,3vw,32px)] py-5">
          <ProjectListView
            ArchiveImpactGate={workspace.onArchiveProject ? DirectoryArchiveImpactGate : undefined}
            failedTeamNames={model.failedTeamNames}
            hiddenProjectCount={model.hiddenProjectCount}
            locale={workspace.locale}
            onArchiveProject={workspace.onArchiveProject
              ? async (row) => {
                  await workspace.onArchiveProject?.(row.teamId, row.projectId)
                  await reads.mutate()
                }
              : undefined}
            onQueryChange={handleQueryChange}
            planningFailed={Boolean(planning.error)}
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
        </div>
      </WorkspaceRouteContent>
    </>
  )
}
