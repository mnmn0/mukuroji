import { useEffect, useMemo } from 'react'
import { Link, Navigate, Outlet, useLocation, useParams, useSearchParams } from 'react-router'
import { createTranslator } from '../../shared/i18n/i18n'
import { createProjectTabPath } from '../../shared/routing/paths'
import { useWorkspaceRouteContext } from '../../workspace/ui/WorkspaceRouteProvider'
import { findProjectTab, PROJECT_TABS } from '../model/projectTabs'

/**
 * Frames every tab of a Team-qualified Project: the Project name, the eight tabs, and the active
 * tab's page below them.
 *
 * Each tab is a child route whose page draws only its content; the Project name and the tabs
 * belong to this layout. Actions that act on the whole Project go next to the name.
 *
 * @returns The Project header and tabs, with the active tab rendered through the route outlet.
 */
export function ProjectTabsLayout() {
  const workspace = useWorkspaceRouteContext()
  const { projectId = '' } = useParams()
  const [searchParams] = useSearchParams()
  const { pathname } = useLocation()
  const t = useMemo(() => createTranslator(workspace.locale), [workspace.locale])
  const teamId = searchParams.get('teamId') ?? ''
  const team = workspace.teams.find((candidate) => candidate.id === teamId)
  const project = team?.projects.find((candidate) => candidate.id === projectId)
  const activeTab = findProjectTab(pathname.split('/').at(-1))
  const projectName = project?.name ?? projectId

  useEffect(() => {
    if (!activeTab) return
    document.title = `${t(activeTab.labelKey)} · ${projectName} | ${t('app.title')}`
  }, [activeTab, projectName, t])

  if (!activeTab) {
    return <Navigate replace to={createProjectTabPath(projectId, teamId, 'overview')} />
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="project-tabs-layout">
      <header className="workbench-header flex-none px-[clamp(16px,3vw,32px)] pt-5 max-[600px]:pt-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            {team ? (
              <p className="text-xs font-semibold text-[var(--workbench-muted)]">{team.name}</p>
            ) : null}
            <h1
              className="workbench-title mt-1 break-words text-page-title"
              data-testid="project-tabs-name"
            >
              {projectName}
            </h1>
          </div>
        </div>
        <nav
          aria-label={t('projects.tabs.aria')}
          className="-mx-[clamp(16px,3vw,32px)] mt-3 overflow-x-auto px-[clamp(16px,3vw,32px)]"
        >
          <ul className="flex min-w-max gap-1">
            {PROJECT_TABS.map((tab) => {
              const isActive = tab.slug === activeTab?.slug
              return (
                <li key={tab.slug}>
                  <Link
                    aria-current={isActive ? 'page' : undefined}
                    className={`relative inline-flex min-h-11 items-center px-3 text-sm font-semibold transition ${
                      isActive
                        ? 'text-[var(--workbench-primary-text)]'
                        : 'text-[var(--workbench-muted)] hover:text-[var(--workbench-text)]'
                    }`}
                    data-testid={`project-tab-${tab.slug}`}
                    to={createProjectTabPath(projectId, teamId, tab.slug)}
                  >
                    {t(tab.labelKey)}
                    {isActive ? (
                      <span
                        aria-hidden="true"
                        className="absolute inset-x-3 bottom-0 h-0.5 rounded-t-full bg-[var(--workbench-primary)]"
                      />
                    ) : null}
                  </Link>
                </li>
              )
            })}
          </ul>
        </nav>
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        <Outlet context={workspace} />
      </div>
    </div>
  )
}
