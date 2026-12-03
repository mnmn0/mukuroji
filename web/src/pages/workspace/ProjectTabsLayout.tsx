import { useEffect, useMemo } from 'react'
import { Navigate, Outlet, useMatch, useParams, useSearchParams } from 'react-router'
import { findProjectTab, resolveProjectTabsTarget } from '../../projects/model/projectTabs'
import { ProjectTabsHeader } from '../../projects/ui/ProjectTabsHeader'
import { createTranslator } from '../../shared/i18n/i18n'
import { createProjectTabPath } from '../../shared/routing/paths'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'

/**
 * Frames every tab of a Team-qualified Project: the Project name, the eight tabs, and the active
 * tab's page below them.
 *
 * Each tab is a child route whose page draws only its content; the Project name and the tabs
 * belong to this layout. When the URL leaves the Team out and only one Team lists the Project,
 * the tab links name that Team.
 *
 * @returns The Project header and tabs, with the active tab rendered through the route outlet.
 */
export function ProjectTabsLayout() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  // Read the tab from the matched route so a trailing slash still names the tab.
  const tabSegment = useMatch('/projects/:projectId/:tab')?.params.tab
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const queryTeamId = searchParams.get('teamId') ?? undefined
  const target = resolveProjectTabsTarget(workspace.teams, projectId, queryTeamId)
  const teamId = target?.team.id ?? queryTeamId ?? ''
  const activeTab = findProjectTab(tabSegment)
  const projectName = target?.project.name ?? projectId

  useEffect(() => {
    if (!activeTab) return
    document.title = `${t(activeTab.labelKey)} · ${projectName} | ${t('app.title')}`
  }, [activeTab, projectName, t])

  if (!activeTab) {
    return <Navigate replace to={createProjectTabPath(projectId, teamId, 'overview')} />
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="project-tabs-layout">
      <ProjectTabsHeader
        activeTab={activeTab.slug}
        createTabHref={(tab) => createProjectTabPath(projectId, teamId, tab)}
        projectName={projectName}
        t={t}
        teamName={target?.team.name}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        <Outlet context={workspace} />
      </div>
    </div>
  )
}
