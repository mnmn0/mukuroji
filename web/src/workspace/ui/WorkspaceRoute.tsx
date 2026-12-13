import { DirectoryArchiveImpactGate } from './DirectoryArchiveImpactGate'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { matchPath, Outlet, useLocation, useNavigate } from 'react-router'
import { CONNECTOR_OAUTH_CALLBACK_APP_PATH, GOOGLE_CALENDAR_TIME_OFF_CALLBACK_APP_PATH } from '@mukuroji/contracts'
import { useWorkspaceCommandMenu } from '../../commands/ui/WorkspaceCommandMenuContext'
import type { ProjectDirectoryTeam } from '../../projects/api'
import {
  createProjectsPath,
  createQuickAccessProjectsPath,
  createTeamViewPath,
  workspaceNavPaths,
} from '../../shared/routing/paths'
import {
  createSidebarLabels,
  createTranslator,
  type MessageKey,
} from '../../shared/i18n/i18n'
import {
  MobileTabBar,
  WorkspaceSidebar,
  WorkspaceSidebarProvider,
  useWorkspaceSidebarRouteState,
  type SidebarNavId,
  type MobileTabBarLabels,
  type MobileTabId,
  type SidebarTeamViewId,
} from '../../shared/ui/sidebar'
import { useWorkspaceRouteContext } from './WorkspaceRouteProvider'
import { WorkspaceLastTeamContext } from './workspaceLastTeam'
import { AiActivityProvider } from '../../features/ai-assistance/ui/AiActivityProvider'
import { WorkItemKeyPrefixesProvider } from '../../issues/queries/WorkItemKeyPrefixesProvider'
import { AiActivityLauncher } from '../../features/ai-assistance/ui/AiActivityLauncher'

/** Header and sidebar metadata owned by one authenticated workspace route. */
export type WorkspaceRouteMetadata = {
  /** The fixed sidebar navigation item highlighted for the route. */
  activeNavId?: SidebarNavId
  /** The active team ID extracted from a team-scoped route. */
  activeTeamId?: string
  /** The team view highlighted for a team-scoped route. */
  activeTeamViewId?: SidebarTeamViewId
  /** The active project ID highlighted by a project-scoped route. */
  activeProjectId?: string
  /** The team that owns the project highlighted by a project-scoped route. */
  activeProjectTeamId?: string | null
  /** Whether the route owns its own header and only uses the shared sidebar shell. */
  customHeader?: boolean
  /** Whether mobile sidebar selection closes the drawer before navigation completes. */
  closeMobileOnSelect?: boolean
  /** The translation key for the route's document and visible title. */
  titleKey: MessageKey
}

/** Props accepted by content rendered inside the persistent Workspace route shell. */
export type WorkspaceRouteContentProps = {
  /** Route-specific content rendered inside the shared scroll container. */
  children: ReactNode
  /** Whether route-specific data is still loading. */
  isLoading?: boolean
  /** Route-specific errors considered only for enterprise session redirects. */
  sessionErrors?: readonly unknown[]
}

const homeRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'home',
  titleKey: 'workspace.home.title',
}
const updatesRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'home',
  titleKey: 'updates.title',
}
// The two searches share one screen title; the tabs under it name the search (#865).
const askRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'sidebar.search',
}
const workspaceWorkloadRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'workspaceWorkload.title',
}
const myTimeRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'time',
  customHeader: true,
  titleKey: 'timeTracking.myTime.title',
}
const workItemsRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'workItems.crossProject.title',
}
const helpRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'help',
  titleKey: 'workspace.help.title',
}
const shareRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'triage.share.title',
}
const settingsRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'settings',
  titleKey: 'workspace.settings.title',
}
const enterpriseSecurityRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'settings',
  titleKey: 'security.page.title',
}
const agentConnectionRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'settings',
  titleKey: 'agents.connect.title',
}
const connectorOAuthCallbackRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'settings',
  titleKey: 'connectors.oauthCallback.title',
}
const googleCalendarCallbackRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'settings',
  titleKey: 'calendarTimeOff.callback.title',
}
const teamOverviewRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'overview',
  titleKey: 'workspace.teamOverview.title',
}
const teamMembersRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'members',
  titleKey: 'workspace.teamMembers.title',
}
const teamAnalyticsRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'analytics',
  titleKey: 'analytics.team.title',
}
const projectsRouteMetadata: WorkspaceRouteMetadata = {
  customHeader: true,
  titleKey: 'projects.directory.title',
}
const teamProjectsRouteMetadata: WorkspaceRouteMetadata = {
  ...projectsRouteMetadata,
  activeTeamViewId: 'projects',
}
const requestFormsRouteMetadata: WorkspaceRouteMetadata = {
  customHeader: true,
  titleKey: 'requests.forms.title',
}
const myRequestsRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'requests.mine.title',
}
const customerRouteMetadata: WorkspaceRouteMetadata = {
  customHeader: true,
  titleKey: 'customers.title',
}
const collectionsRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'collections.title',
}
const workItemKeyRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'issues.keyPage.title',
}
const searchRouteMetadata: WorkspaceRouteMetadata = {
  customHeader: true,
  titleKey: 'search.title',
}
const planningRouteMetadata: WorkspaceRouteMetadata = {
  customHeader: true,
  titleKey: 'planning.title',
}
const documentRouteMetadata: WorkspaceRouteMetadata = {
  closeMobileOnSelect: false,
  customHeader: true,
  titleKey: 'documents.title',
}
const goalDocumentsRouteMetadata: WorkspaceRouteMetadata = {
  customHeader: true,
  titleKey: 'documents.related.title',
}
const reportsRouteMetadata: WorkspaceRouteMetadata = {
  activeNavId: 'reports',
  customHeader: true,
  titleKey: 'workspace.reports.title',
}
const teamTasksRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'tasks',
  titleKey: 'plan.title',
}
const teamIssuesRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'tasks',
  customHeader: true,
  titleKey: 'issues.title',
}
const teamTriageRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'triage',
  titleKey: 'triage.title',
}
const teamFactoryBoardRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'factory',
  titleKey: 'factoryBoard.title',
}
const teamRunHistoryRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'factory',
  titleKey: 'factoryBoard.history.title',
}
const teamTimeTrackingRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'timesheet',
  titleKey: 'timeTracking.page.title',
}
const teamDecisionLogRouteMetadata: WorkspaceRouteMetadata = {
  activeTeamViewId: 'decisions',
  titleKey: 'projects.decisionLog.team.title',
}
const projectTabRouteMetadata: WorkspaceRouteMetadata = {
  customHeader: true,
  titleKey: 'projects.overview.title',
}
const projectPrecedentRouteMetadata: WorkspaceRouteMetadata = {
  titleKey: 'precedent.title',
}
const emptySessionErrors: readonly unknown[] = []

/**
 * Renders the persistent authenticated sidebar, header, common boundary, and route outlet.
 *
 * @returns The shared Workspace shell used by all authenticated Workspace routes.
 */
export function WorkspaceRoute() {
  const workspace = useWorkspaceRouteContext()
  const activityFallbackFocusRef = useRef<HTMLElement>(null)
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false)
  /**
   * Opens the persistent mobile sidebar drawer.
   *
   * @returns Nothing.
   */
  const openMobileSidebar = useCallback(() => {
    setIsMobileSidebarOpen(true)
  }, [])
  /**
   * Closes the persistent mobile sidebar drawer.
   *
   * @returns Nothing.
   */
  const closeMobileSidebar = useCallback(() => {
    setIsMobileSidebarOpen(false)
  }, [])
  const sidebarController = useMemo(
    () => ({ closeMobileSidebar, openMobileSidebar }),
    [closeMobileSidebar, openMobileSidebar],
  )

  return (
    <AiActivityProvider fallbackFocusRef={activityFallbackFocusRef} key={workspace.accessToken ?? 'signed-out'} locale={workspace.locale}>
    <WorkItemKeyPrefixesProvider accessToken={workspace.accessToken}>
    <WorkspaceSidebarProvider controller={sidebarController}>
      <WorkspaceRouteShell
        activityFallbackFocusRef={activityFallbackFocusRef}
        closeMobileSidebar={closeMobileSidebar}
        isMobileSidebarOpen={isMobileSidebarOpen}
        openMobileSidebar={openMobileSidebar}
      />
    </WorkspaceSidebarProvider>
    </WorkItemKeyPrefixesProvider>
    </AiActivityProvider>
  )
}

/** Props accepted by the persistent Workspace shell implementation. */
type WorkspaceRouteShellProps = {
  /** Stable shell focus target if the AI activity launcher is removed. */
  activityFallbackFocusRef: RefObject<HTMLElement | null>
  /** Closes the shared mobile sidebar drawer. */
  closeMobileSidebar: () => void
  /** Whether the shared mobile sidebar drawer is open. */
  isMobileSidebarOpen: boolean
  /** Opens the shared mobile sidebar drawer. */
  openMobileSidebar: () => void
}

/**
 * Renders the Workspace shell after its shared sidebar context is available.
 *
 * @param props - Mobile sidebar state and controls owned by the shell.
 * @returns The persistent sidebar, route header, boundaries, and outlet.
 */
function WorkspaceRouteShell({
  activityFallbackFocusRef,
  closeMobileSidebar,
  isMobileSidebarOpen,
  openMobileSidebar,
}: WorkspaceRouteShellProps) {
  const workspace = useWorkspaceRouteContext()
  const location = useLocation()
  const navigate = useNavigate()
  const commandMenu = useWorkspaceCommandMenu()
  const routeState = useWorkspaceSidebarRouteState()
  const t = useMemo(
    () => createTranslator(workspace.locale),
    [workspace.locale],
  )
  const sidebarLabels = useMemo(
    () => createSidebarLabels(workspace.locale),
    [workspace.locale],
  )
  const metadata = resolveWorkspaceRouteMetadata(
    location.pathname,
    location.search,
  )
  const mobileTabLabels: MobileTabBarLabels = {
    ariaLabel: t('sidebar.mobileTabs'),
    tabs: {
      home: t('sidebar.nav.home'),
      tasks: t('sidebar.issues'),
      projects: t('sidebar.projectGroup'),
      search: t('sidebar.search'),
      menu: t('sidebar.mobileMenu'),
    },
  }
  const activeTeam = resolveWorkspaceRouteActiveTeam(
    workspace.teams,
    metadata?.activeTeamId,
  )
  const activeProjectTeamId = resolveWorkspaceRouteProjectTeamId(
    workspace.teams,
    metadata?.activeProjectId,
    metadata?.activeProjectTeamId,
  ) ?? routeState.activeProjectTeamId
  const routeTeamId = metadata?.activeTeamId ?? activeProjectTeamId ?? undefined
  const [lastTeamId, setLastTeamId] = useState(routeTeamId)
  // Remember the Team of the last Team or Project screen. On screens without a Team, such as
  // Help, the sidebar shows this Team and Help's Team links open it.
  if (routeTeamId !== undefined && routeTeamId !== lastTeamId) {
    setLastTeamId(routeTeamId)
  }
  // On a Project screen the Project's Team wins; elsewhere the remembered Team, the one the sidebar
  // shows, wins over the first-Team fallback of activeTeam.
  const rememberedTeamId = workspace.teams.find((team) => team.id === lastTeamId)?.id
  const mobileTasksTeamId = metadata?.activeTeamId ?? activeProjectTeamId ?? rememberedTeamId
    ?? activeTeam?.id ?? workspace.teams[0]?.id
  const mobileTabLinks: Partial<Record<MobileTabId, string>> = {
    home: workspaceNavPaths.home,
    tasks: mobileTasksTeamId ? createTeamViewPath(mobileTasksTeamId, 'tasks') : undefined,
    projects: createProjectsPath(),
  }
  const onArchiveTeam = workspace.onArchiveTeam
  const onArchiveProject = workspace.onArchiveProject
  const onSelectNav = workspace.onSelectNav
  /**
   * Archives a Team and leaves the route when the archived Team is visible.
   *
   * @param teamId - The Team ID to archive.
   * @returns A promise that resolves after the archive operation completes.
   */
  const handleArchiveTeam = async (teamId: string) => {
    if (!onArchiveTeam) {
      return
    }

    await onArchiveTeam(teamId)

    const isActiveTeamArchived =
      metadata?.activeTeamId === teamId ||
      (metadata?.activeProjectId !== undefined &&
        activeProjectTeamId === teamId)

    if (isActiveTeamArchived) {
      onSelectNav('home')
    }
  }
  /**
   * Archives a Project and leaves the route when the archived Project is visible.
   *
   * @param teamId - The owning Team ID.
   * @param projectId - The Project ID to archive.
   * @returns A promise that resolves after the archive operation completes.
   */
  const handleArchiveProject = async (
    teamId: string,
    projectId: string,
  ) => {
    if (!onArchiveProject) {
      return
    }

    await onArchiveProject(teamId, projectId)

    if (
      metadata?.activeProjectId === projectId &&
      activeProjectTeamId === teamId
    ) {
      onSelectNav('home')
    }
  }
  const activeTeamLabel = activeTeam?.name ?? t('workspace.team.missing')
  const title = metadata
    ? formatWorkspaceTeamText(t(metadata.titleKey), activeTeamLabel)
    : t('app.title')
  const commonSessionErrorAction = workspace.resolveSessionErrors()
  const commonSessionRedirectTo = commonSessionErrorAction?.redirectTo
  const commonSessionErrorActionKind = commonSessionErrorAction?.kind
  const shouldClearCommonSession =
    commonSessionErrorAction?.clearSession ?? false
  const onCommonSessionErrorAction = workspace.onSessionErrorAction
  const isCommonSessionRedirecting = commonSessionRedirectTo !== undefined
  const commonErrorMessage = workspace.commonErrorKey &&
    !isCommonSessionRedirecting
    ? t(workspace.commonErrorKey)
    : undefined
  const quickAccessFeedbackMessage = workspace.quickAccessFeedback?.kind === 'error'
    ? t('projects.quickAccess.feedback.error')
    : workspace.quickAccessFeedback?.kind === 'added'
      ? t('projects.quickAccess.feedback.added').replace(
          '{name}',
          workspace.quickAccessFeedback.projectName ?? '',
        )
      : workspace.quickAccessFeedback?.kind === 'removed'
        ? t('projects.quickAccess.feedback.removed').replace(
            '{name}',
            workspace.quickAccessFeedback.projectName ?? '',
          )
        : undefined

  useEffect(() => {
    document.documentElement.lang = workspace.locale
    if (metadata?.customHeader) {
      return
    }

    document.title = metadata
      ? `${title} | ${t('app.title')}`
      : t('app.title')
  }, [metadata, t, title, workspace.locale])

  useEffect(() => {
    if (!commonSessionRedirectTo || !commonSessionErrorActionKind) {
      return
    }

    onCommonSessionErrorAction({
      clearSession: shouldClearCommonSession,
      kind: commonSessionErrorActionKind,
      redirectTo: commonSessionRedirectTo,
    })
  }, [
    commonSessionErrorActionKind,
    commonSessionRedirectTo,
    onCommonSessionErrorAction,
    shouldClearCommonSession,
  ])

  return (
      <main className="workbench-shell flex h-svh min-h-0 overflow-hidden" ref={activityFallbackFocusRef} tabIndex={-1}>
        <WorkspaceSidebar
          autoSelectInitialProject={false}
          activeNavId={metadata?.activeNavId}
          activeTeamId={metadata?.activeTeamViewId ? activeTeam?.id : undefined}
          fallbackTeamId={lastTeamId}
          activeTeamViewId={metadata?.activeTeamViewId}
          activeProjectId={metadata?.activeProjectId}
          activeProjectTeamId={metadata?.activeProjectId
            ? activeProjectTeamId ?? null
            : undefined}
          closeMobileOnSelect={metadata?.closeMobileOnSelect}
          homeBadge={workspace.homeBadgeCount}
          isAllProjectsActive={location.pathname === createProjectsPath()}
          isQuickAccessSaving={
            workspace.isQuickAccessLoading || workspace.isQuickAccessSaving
          }
          isMobileOpen={isMobileSidebarOpen}
          labels={sidebarLabels}
          mobileCloseLabel={t('sidebar.mobileClose')}
          mobileDialogLabel={t('sidebar.mobileDialog')}
          onArchiveProject={onArchiveProject ? handleArchiveProject : undefined}
          onArchiveTeam={onArchiveTeam ? handleArchiveTeam : undefined}
          ArchiveImpactGate={onArchiveTeam || onArchiveProject ? DirectoryArchiveImpactGate : undefined}
          onCreateProject={workspace.onCreateProject}
          onCreateTeam={workspace.onCreateTeam}
          onMobileClose={closeMobileSidebar}
          onOpenSearch={() => {
            closeMobileSidebar()
            commandMenu.open?.()
          }}
          onMoveQuickAccessProject={workspace.hasQuickAccessLoadError
            ? undefined
            : (project, direction) => workspace.onMoveProjectQuickAccess(
                { projectId: project.projectId, teamId: project.teamId },
                direction,
              )}
          onRemoveQuickAccessProject={workspace.hasQuickAccessLoadError
            ? undefined
            : (projectId, teamId, projectName) =>
                workspace.onRemoveProjectQuickAccess(
                  { projectId, teamId },
                  projectName,
                )}
          account={{
            initial: workspace.userInitial,
            logoutLabel: t('dashboard.logout'),
            name: workspace.userLabel,
            onLogout: workspace.onLogout,
          }}
          onSelectNav={workspace.onSelectNav}
          onSelectProject={workspace.onSelectProject}
          onSelectTeamView={workspace.onSelectTeamView}
          showFactoryBoard={workspace.softwareFactoryEnabled}
          onShowAllQuickAccess={() => navigate(createQuickAccessProjectsPath())}
          onShowAllProjects={() => navigate(createProjectsPath())}
          quickAccessProjects={workspace.quickAccessProjects}
          teams={workspace.teams}
        />

        <section
          aria-busy={routeState.isBusy}
          className="workbench-main flex min-w-0 flex-1 flex-col overflow-hidden"
        >
          <AiActivityLauncher enabled={Boolean(
            workspace.isAiAssistanceTaskEnabled?.('planning') ||
            workspace.isAiAssistanceTaskEnabled?.('summary') ||
            workspace.isAiAssistanceTaskEnabled?.('triage') ||
            workspace.isAiAssistanceTaskEnabled?.('search'),
          )} t={t} />
          {metadata && !metadata.customHeader ? (
            <header className="workbench-header flex-none px-[clamp(16px,3vw,32px)] pb-2 pt-6 max-[600px]:pt-4">
              <h1 className="workbench-title break-words text-page-title">
                {title}
              </h1>
            </header>
          ) : null}

        {workspace.hasQuickAccessLoadError && !isCommonSessionRedirecting ? (
          <div
            className="mx-[clamp(20px,3vw,34px)] mt-4 flex flex-none flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-semibold text-fg-amber-900"
            data-testid="quick-access-load-error"
            role="alert"
          >
            <p className="min-w-0 flex-1">{t('projects.quickAccess.loadError')}</p>
            <button
              className="workbench-button-secondary min-h-[44px] px-3"
              onClick={() => void workspace.onRetryProjectQuickAccess()}
              type="button"
            >
              {t('projects.quickAccess.retry')}
            </button>
          </div>
        ) : null}

        {commonErrorMessage ? (
          <div className="min-h-0 flex-1 overflow-auto overscroll-contain px-[clamp(20px,3vw,34px)] py-7">
            <div
              className="grid justify-items-start gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-fg-red-700"
              data-testid="workspace-common-error"
              role="alert"
            >
              <p>{commonErrorMessage}</p>
              <button
                className="workbench-button-secondary min-h-[44px] px-3"
                onClick={() => void workspace.onRetryCommonData()}
                type="button"
              >
                {t('workspace.error.retry')}
              </button>
            </div>
          </div>
        ) : workspace.isLoading || isCommonSessionRedirecting ? (
          <div className="grid min-h-0 flex-1 place-items-center px-6 text-sm font-medium text-[var(--workbench-muted)]">
            {t('workspace.loading')}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-auto overscroll-contain">
            {/* Child screens use this shell-owned container as their sole page scroller. */}
            <WorkspaceLastTeamContext.Provider value={lastTeamId}>
              <Outlet context={workspace} />
            </WorkspaceLastTeamContext.Provider>
          </div>
        )}
        <MobileTabBar
          activeTab={isMobileSidebarOpen ? 'menu' : resolveMobileTab(location.pathname, metadata)}
          homeBadge={workspace.homeBadgeCount}
          labels={mobileTabLabels}
          links={mobileTabLinks}
          onSelect={(tab) => {
            closeMobileSidebar()
            if (tab === 'search') {
              commandMenu.open?.()
            } else if (tab === 'menu') {
              openMobileSidebar()
            }
          }}
        />
        </section>
        {quickAccessFeedbackMessage ? (
          // Stacks above the app's offline notice, which publishes its distance from the viewport bottom.
          <div
            className="fixed bottom-[max(calc(var(--workbench-bottom-bar,0px)_+_1.25rem),var(--app-bottom-notice-offset,0px))] right-5 z-[90] flex max-w-[min(420px,calc(100vw-40px))] items-center gap-3 rounded-lg border border-[var(--workbench-border)] bg-surface px-4 py-3 text-sm font-semibold text-[var(--workbench-text)] shadow-lg"
            role={workspace.quickAccessFeedback?.kind === 'error' ? 'alert' : 'status'}
          >
            <span className="min-w-0 flex-1">{quickAccessFeedbackMessage}</span>
            {workspace.quickAccessFeedback?.undoItems ? (
              <button
                autoFocus={workspace.quickAccessFeedback.focusUndo}
                className="min-h-8 flex-none rounded-lg px-2 text-[var(--workbench-primary-text)] transition hover:bg-teal-50 disabled:opacity-50"
                disabled={workspace.isQuickAccessLoading || workspace.isQuickAccessSaving}
                onClick={() => void workspace.onUndoProjectQuickAccess()}
                type="button"
              >
                {t('projects.quickAccess.feedback.undo')}
              </button>
            ) : null}
            <button
              aria-label={t('projects.quickAccess.feedback.dismiss')}
              className="grid h-8 w-8 flex-none place-items-center rounded-lg text-fg-slate-500 transition hover:bg-slate-100 hover:text-fg-slate-800"
              onClick={workspace.onDismissProjectQuickAccessFeedback}
              type="button"
            >
              ×
            </button>
          </div>
        ) : null}
      </main>
  )
}

/**
 * Applies route-specific loading and enterprise session handling within the shared shell.
 *
 * @param props - Route content, loading state, and errors eligible for session redirects.
 * @returns Route content or the shared loading indicator while the route is unavailable.
 */
export function WorkspaceRouteContent({
  children,
  isLoading = false,
  sessionErrors = emptySessionErrors,
}: WorkspaceRouteContentProps) {
  const workspace = useWorkspaceRouteContext()
  const t = useMemo(
    () => createTranslator(workspace.locale),
    [workspace.locale],
  )
  const sessionErrorAction = workspace.resolveSessionErrors(sessionErrors)
  const sessionRedirectTo = sessionErrorAction?.redirectTo
  const sessionErrorActionKind = sessionErrorAction?.kind
  const shouldClearSession = sessionErrorAction?.clearSession ?? false
  const onSessionErrorAction = workspace.onSessionErrorAction
  const isRedirecting = sessionRedirectTo !== undefined

  useEffect(() => {
    if (!sessionRedirectTo || !sessionErrorActionKind) {
      return
    }

    onSessionErrorAction({
      clearSession: shouldClearSession,
      kind: sessionErrorActionKind,
      redirectTo: sessionRedirectTo,
    })
  }, [
    onSessionErrorAction,
    sessionErrorActionKind,
    sessionRedirectTo,
    shouldClearSession,
  ])

  if (isLoading || isRedirecting) {
    return (
      <div className="grid min-h-full place-items-center px-6 text-sm font-medium text-[var(--workbench-muted)]">
        {t('workspace.loading')}
      </div>
    )
  }

  return children
}

/**
 * Resolves static route metadata and dynamic team parameters for the current pathname.
 *
 * @param pathname - The current URL pathname.
 * @param search - The current URL query string.
 * @returns Metadata for a supported split Workspace route, or `undefined`.
 */
function resolveWorkspaceRouteMetadata(
  pathname: string,
  search: string,
): WorkspaceRouteMetadata | undefined {
  if (matchPath('/settings/security', pathname)) {
    return enterpriseSecurityRouteMetadata
  }

  if (matchPath('/settings/agent-connection', pathname)) {
    return agentConnectionRouteMetadata
  }

  if (matchPath(CONNECTOR_OAUTH_CALLBACK_APP_PATH, pathname)) {
    return connectorOAuthCallbackRouteMetadata
  }

  if (matchPath(GOOGLE_CALENDAR_TIME_OFF_CALLBACK_APP_PATH, pathname)) {
    return googleCalendarCallbackRouteMetadata
  }

  if (matchPath('/home', pathname)) {
    return homeRouteMetadata
  }

  if (matchPath('/updates', pathname)) return updatesRouteMetadata

  if (matchPath('/workload', pathname)) return workspaceWorkloadRouteMetadata

  if (matchPath('/time', pathname)) return myTimeRouteMetadata

  if (matchPath('/work-items', pathname)) {
    return workItemsRouteMetadata
  }

  if (matchPath('/ask', pathname) || matchPath('/precedents', pathname)) return askRouteMetadata


  if (matchPath('/help', pathname)) {
    return helpRouteMetadata
  }

  if (matchPath('/share', pathname)) {
    return shareRouteMetadata
  }

  if (matchPath('/settings', pathname)) {
    return settingsRouteMetadata
  }

  if (matchPath('/request-forms', pathname)) {
    return requestFormsRouteMetadata
  }

  if (matchPath('/my-requests', pathname)) {
    return myRequestsRouteMetadata
  }

  if (
    matchPath('/customers', pathname) ||
    matchPath('/customers/*', pathname)
  ) {
    return customerRouteMetadata
  }

  if (matchPath('/collections', pathname)) {
    return collectionsRouteMetadata
  }

  if (matchPath('/search', pathname)) {
    return searchRouteMetadata
  }

  if (matchPath('/browse/:workItemKey', pathname)) {
    return workItemKeyRouteMetadata
  }

  if (
    matchPath('/planning', pathname) ||
    matchPath('/planning/*', pathname)
  ) {
    return planningRouteMetadata
  }

  if (
    matchPath('/documents', pathname) ||
    matchPath('/documents/*', pathname)
  ) {
    return documentRouteMetadata
  }

  const goalDocumentsMatch = matchPath('/goals/:goalId/documents', pathname)

  if (goalDocumentsMatch) {
    return goalDocumentsRouteMetadata
  }

  if (matchPath('/reports', pathname)) {
    return reportsRouteMetadata
  }

  if (matchPath('/projects', pathname)) {
    return projectsRouteMetadata
  }

  const teamProjectsMatch = matchPath('/teams/:teamId/projects', pathname)

  if (teamProjectsMatch?.params.teamId) {
    return {
      ...teamProjectsRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamProjectsMatch.params.teamId),
    }
  }

  const teamTasksMatch = matchPath('/teams/:teamId/tasks', pathname)

  if (teamTasksMatch?.params.teamId) {
    return {
      ...teamTasksRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamTasksMatch.params.teamId),
    }
  }

  const teamIssuesMatch = matchPath('/teams/:teamId/issues', pathname)

  if (teamIssuesMatch?.params.teamId) {
    return {
      ...teamIssuesRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamIssuesMatch.params.teamId),
    }
  }

  const teamTriageMatch = matchPath('/teams/:teamId/triage', pathname)

  if (teamTriageMatch?.params.teamId) {
    return {
      ...teamTriageRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamTriageMatch.params.teamId),
    }
  }

  const teamRunHistoryMatch = matchPath('/teams/:teamId/factory/history', pathname)

  if (teamRunHistoryMatch?.params.teamId) {
    return {
      ...teamRunHistoryRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamRunHistoryMatch.params.teamId),
    }
  }

  const teamFactoryBoardMatch = matchPath('/teams/:teamId/factory', pathname)

  if (teamFactoryBoardMatch?.params.teamId) {
    return {
      ...teamFactoryBoardRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamFactoryBoardMatch.params.teamId),
    }
  }

  const teamDecisionLogMatch = matchPath('/teams/:teamId/decisions', pathname)

  if (teamDecisionLogMatch?.params.teamId) {
    return {
      ...teamDecisionLogRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamDecisionLogMatch.params.teamId),
    }
  }

  const teamTimeTrackingMatch = matchPath('/teams/:teamId/timesheet', pathname)

  if (teamTimeTrackingMatch?.params.teamId) {
    return {
      ...teamTimeTrackingRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamTimeTrackingMatch.params.teamId),
    }
  }

  // The precedent procedure has its own heading, so it is matched before the generic Project tab.
  const projectPrecedentMatch = matchPath('/projects/:projectId/precedent', pathname)

  if (projectPrecedentMatch?.params.projectId) {
    const teamId = new URLSearchParams(search).get('teamId')

    return {
      ...projectPrecedentRouteMetadata,
      activeProjectId: decodeWorkspaceRouteParameter(projectPrecedentMatch.params.projectId),
      activeProjectTeamId: teamId ?? null,
    }
  }

  const projectTabMatch = matchPath('/projects/:projectId/:tab', pathname)

  if (projectTabMatch?.params.projectId) {
    const teamId = new URLSearchParams(search).get('teamId')

    return {
      ...projectTabRouteMetadata,
      activeProjectId: decodeWorkspaceRouteParameter(projectTabMatch.params.projectId),
      activeProjectTeamId: teamId ?? null,
    }
  }

  const teamOverviewMatch = matchPath('/teams/:teamId/overview', pathname)
  const overviewTeamId = teamOverviewMatch?.params.teamId

  if (overviewTeamId) {
    return {
      ...teamOverviewRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(overviewTeamId),
    }
  }

  const teamAnalyticsTeamId = matchPath('/teams/:teamId/analytics', pathname)?.params.teamId

  if (teamAnalyticsTeamId) {
    return {
      ...teamAnalyticsRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(teamAnalyticsTeamId),
    }
  }

  const teamMembersMatch = matchPath('/teams/:teamId/members', pathname)
  const membersTeamId = teamMembersMatch?.params.teamId

  if (membersTeamId) {
    return {
      ...teamMembersRouteMetadata,
      activeTeamId: decodeWorkspaceRouteParameter(membersTeamId),
    }
  }

  return undefined
}

/**
 * Decodes a route parameter while preserving malformed input for the missing-team state.
 *
 * @param value - The encoded parameter captured from the pathname.
 * @returns The decoded parameter, or the original value when decoding fails.
 */
function decodeWorkspaceRouteParameter(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Resolves the team represented by a route without falling back from an invalid explicit ID.
 *
 * @param teams - The shared workspace team directory.
 * @param activeTeamId - The optional team ID supplied by the current route.
 * @returns The exact matching team, the first team when no ID is supplied, or `undefined`.
 */
function resolveWorkspaceRouteActiveTeam(
  teams: readonly ProjectDirectoryTeam[],
  activeTeamId?: string,
) {
  if (activeTeamId !== undefined) {
    return teams.find((team) => team.id === activeTeamId)
  }

  return teams[0]
}

/**
 * Resolves the Team that owns the active Project route when that scope is unambiguous.
 *
 * @param teams - The shared workspace team directory.
 * @param projectId - The active Project route parameter.
 * @param selectedTeamId - The optional Team selected by the route query string.
 * @returns The selected or sole owning Team ID, or `undefined` for an ambiguous scope.
 */
function resolveWorkspaceRouteProjectTeamId(
  teams: readonly ProjectDirectoryTeam[],
  projectId?: string,
  selectedTeamId?: string | null,
) {
  if (!projectId) {
    return undefined
  }

  if (
    selectedTeamId &&
    teams.some((team) =>
      team.id === selectedTeamId &&
      team.projects.some((project) => project.id === projectId),
    )
  ) {
    return selectedTeamId
  }

  const projectTeamIds = teams
    .filter((team) => team.projects.some((project) => project.id === projectId))
    .map((team) => team.id)

  return projectTeamIds.length === 1 ? projectTeamIds[0] : undefined
}

/**
 * Replaces the team placeholder used by team-scoped workspace route messages.
 *
 * @param value - A translated route header string.
 * @param teamName - The resolved team label shown by the route.
 * @returns The translated string with its first team placeholder replaced.
 */
function formatWorkspaceTeamText(value: string, teamName: string) {
  return value.replace('{team}', teamName)
}

/**
 * Chooses the bottom tab that represents the current page at phone width.
 *
 * @param pathname - Current URL path.
 * @param metadata - Sidebar metadata of the current route, if the route has any.
 * @returns The tab to highlight, or undefined when no tab owns the page.
 */
function resolveMobileTab(
  pathname: string,
  metadata: WorkspaceRouteMetadata | undefined,
): MobileTabId | undefined {
  if (pathname === '/search') return 'search'
  if (metadata?.activeNavId === 'home') return 'home'
  if (metadata?.activeTeamViewId === 'tasks') return 'tasks'
  if (metadata?.activeProjectId || pathname === createProjectsPath()) return 'projects'
  return undefined
}
