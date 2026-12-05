import type { ComponentType } from 'react'
import { CONNECTOR_OAUTH_CALLBACK_APP_PATH } from '@mukuroji/contracts'
import { Navigate, createBrowserRouter, type LazyRouteFunction, type RouteObject } from 'react-router'
import { LoginPage } from '../pages/auth/LoginPage'
import { LogoutPage } from '../pages/auth/LogoutPage'
import { NotFoundPage } from '../pages/public/NotFoundPage'
import { RouteErrorBoundary } from './RouteErrorBoundary'
import { loadPageWithReload } from './staleChunkReload'
import { WorkspaceCommandMenuLayout } from '../commands/ui/WorkspaceCommandMenu'
import { WorkspaceRoute } from '../workspace/ui/WorkspaceRoute'
import { WorkspaceRouteProvider } from '../workspace/ui/WorkspaceRouteProvider'
import { ProjectTabsLayout } from '../pages/workspace/ProjectTabsLayout'

/**
 * Loads a page when its route first matches, so each page ships in its own chunk instead of the
 * initial bundle. A failed load reloads the application once, see {@link loadPageWithReload}.
 *
 * @param load - Imports the page module and returns its component.
 * @returns Route `lazy` function that resolves to the page component.
 */
function lazyPage(load: () => Promise<ComponentType>): LazyRouteFunction<RouteObject> {
  return async () => ({ Component: await loadPageWithReload(load) })
}

/** Page of a Project tab that has not been built yet. */
const projectTabPlaceholder = lazyPage(async () =>
  (await import('../pages/workspace/ProjectTabPlaceholderPage')).ProjectTabPlaceholderPage)

/**
 * Route definitions for the complete application.
 *
 * The pathless root shows an empty busy page while the first page chunk loads; later navigations
 * keep the current page until the next one is ready. A page that fails to load or render shows
 * the route error page, which reports the failure.
 */
export const appRoutes: RouteObject[] = [
  {
    hydrateFallbackElement: <div aria-busy="true" className="min-h-svh" />,
    errorElement: <RouteErrorBoundary />,
    children: [
      {
        path: '/',
        element: <LoginPage />,
      },
      {
        path: '/login',
        element: <LoginPage />,
      },
      {
        // Bundled with the app, not loaded on demand, so signing out works while offline.
        path: '/logout',
        element: <LogoutPage />,
      },
      {
        path: '/auth/sso/callback',
        lazy: lazyPage(async () => (await import('../pages/auth/EnterpriseSsoCallbackPage')).EnterpriseSsoCallbackPage),
      },
      {
        path: '/security/recovery',
        lazy: lazyPage(async () => (await import('../pages/auth/SecurityRecoveryPage')).SecurityRecoveryPage),
      },
      {
        element: <WorkspaceCommandMenuLayout />,
        children: [
          {
            element: <WorkspaceRouteProvider />,
            children: [
              {
                element: <WorkspaceRoute />,
                children: [
                  {
                    path: '/dashboard',
                    lazy: lazyPage(async () => (await import('../pages/workspace/DashboardPage')).DashboardPage),
                  },
                  {
                    path: '/dashboard/portfolio',
                    lazy: lazyPage(async () => (await import('../pages/workspace/PortfolioDashboardPage')).PortfolioDashboardPage),
                  },
                  {
                    path: '/home',
                    lazy: lazyPage(async () => (await import('../pages/workspace/HomePage')).HomePage),
                  },
                  { path: '/updates', lazy: lazyPage(async () => (await import('../pages/workspace/UpdateFeedPage')).UpdateFeedPage) },
                  {
                    path: '/workload',
                    lazy: lazyPage(async () => (await import('../pages/workspace/WorkspaceWorkloadPage')).WorkspaceWorkloadPage),
                  },
                  {
                    path: '/time',
                    lazy: lazyPage(async () => (await import('../pages/workspace/MyTimePage')).MyTimePage),
                  },
                  {
                    path: '/work-items',
                    lazy: lazyPage(async () => (await import('../pages/workspace/WorkItemsPage')).WorkItemsPage),
                  },
                  {
                    path: '/ask',
                    lazy: lazyPage(async () => (await import('../pages/workspace/AskPage')).AskPage),
                  },
                  {
                    path: '/precedents',
                    lazy: lazyPage(async () => (await import('../pages/workspace/PrecedentsPage')).PrecedentsPage),
                  },
                  {
                    path: '/help',
                    lazy: lazyPage(async () => (await import('../pages/workspace/HelpPage')).HelpPage),
                  },
                  {
                    path: '/share',
                    lazy: lazyPage(async () => (await import('../pages/workspace/SharePage')).SharePage),
                  },
                  {
                    path: '/settings',
                    lazy: lazyPage(async () => (await import('../pages/workspace/SettingsPage')).SettingsPage),
                  },
                  {
                    path: '/settings/personal',
                    lazy: lazyPage(async () => (await import('../pages/workspace/SettingsPage')).SettingsPage),
                  },
                  {
                    path: '/settings/workspace',
                    lazy: lazyPage(async () => (await import('../pages/workspace/SettingsPage')).SettingsPage),
                  },
                  {
                    path: '/settings/team',
                    lazy: lazyPage(async () => (await import('../pages/workspace/SettingsPage')).SettingsPage),
                  },
                  {
                    path: '/settings/agent-connection',
                    lazy: lazyPage(async () => (await import('../pages/workspace/AgentConnectionPage')).AgentConnectionPage),
                  },
                  {
                    path: CONNECTOR_OAUTH_CALLBACK_APP_PATH,
                    lazy: lazyPage(async () => (await import('../pages/workspace/ConnectorOAuthCallbackPage')).ConnectorOAuthCallbackPage),
                  },
                  {
                    path: '/settings/security',
                    lazy: lazyPage(async () => (await import('../pages/workspace/EnterpriseSecurityPage')).EnterpriseSecurityPage),
                  },
                  {
                    path: '/teams/:teamId/overview',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamOverviewPage')).TeamOverviewPage),
                  },
                  {
                    path: '/teams/:teamId/members',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamMembersPage')).TeamMembersPage),
                  },
                  {
                    path: '/teams/:teamId/analytics',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamAnalyticsPage')).TeamAnalyticsPage),
                  },
                  {
                    path: '/teams/:teamId/tasks',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamTasksPage')).TeamTasksPage),
                  },
                  {
                    path: '/teams/:teamId/triage',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamTriagePage')).TeamTriagePage),
                  },
                  {
                    path: '/teams/:teamId/factory',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamFactoryBoardPage')).TeamFactoryBoardPage),
                  },
                  {
                    path: '/teams/:teamId/factory/history',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamRunHistoryPage')).TeamRunHistoryPage),
                  },
                  {
                    path: '/teams/:teamId/decisions',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamDecisionLogPage')).TeamDecisionLogPage),
                  },
                  {
                    path: '/teams/:teamId/timesheet',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamTimeTrackingPage')).TeamTimeTrackingPage),
                  },
                  {
                    path: '/teams/:teamId/projects',
                    lazy: lazyPage(async () => (await import('../pages/workspace/ProjectsPage')).ProjectsPage),
                  },
                  {
                    path: '/projects',
                    lazy: lazyPage(async () => (await import('../pages/workspace/ProjectsPage')).ProjectsPage),
                  },
                  {
                    path: '/requests',
                    lazy: lazyPage(async () => (await import('../requests/RequestIntakePage')).RequestIntakePage),
                  },
                  {
                    path: '/my-requests',
                    lazy: lazyPage(async () => (await import('../pages/workspace/MyRequestsPage')).MyRequestsPage),
                  },
                  {
                    path: '/customers',
                    lazy: lazyPage(async () => (await import('../pages/workspace/CustomerPage')).CustomerPage),
                  },
                  {
                    path: '/customers/:customerId',
                    lazy: lazyPage(async () => (await import('../pages/workspace/CustomerPage')).CustomerPage),
                  },
                  {
                    path: '/collections',
                    lazy: lazyPage(async () => (await import('../pages/workspace/CollectionsPage')).CollectionsPage),
                  },
                  {
                    path: '/search',
                    lazy: lazyPage(async () => (await import('../search/SearchPage')).SearchPage),
                  },
                  {
                    path: '/planning',
                    element: <Navigate replace to="/planning/timeline" />,
                  },
                  {
                    path: '/planning/timeline',
                    lazy: lazyPage(async () => (await import('../pages/workspace/PlanningPage')).PlanningPage),
                  },
                  {
                    path: '/planning/roadmap',
                    lazy: lazyPage(async () => (await import('../pages/workspace/PlanningPage')).PlanningPage),
                  },
                  {
                    path: '/planning/portfolio',
                    lazy: lazyPage(async () => (await import('../pages/workspace/PlanningPage')).PlanningPage),
                  },
                  {
                    path: '/documents',
                    lazy: lazyPage(async () => (await import('../documents/DocumentPage')).DocumentPage),
                  },
                  {
                    path: '/documents/:documentId',
                    lazy: lazyPage(async () => (await import('../documents/DocumentPage')).DocumentPage),
                  },
                  {
                    path: '/goals/:goalId/documents',
                    lazy: lazyPage(async () => (await import('../pages/workspace/GoalDocumentsPage')).GoalDocumentsPage),
                  },
                  {
                    path: '/reports',
                    lazy: lazyPage(async () => (await import('../pages/workspace/ReportsPage')).ReportsPage),
                  },
                  {
                    path: '/browse/:workItemKey',
                    lazy: lazyPage(async () => (await import('../pages/workspace/WorkItemKeyPage')).WorkItemKeyPage),
                  },
                  {
                    path: '/teams/:teamId/issues',
                    lazy: lazyPage(async () => (await import('../pages/workspace/TeamIssuePage')).TeamIssuePage),
                  },
                  {
                    path: '/projects/:projectId/closure',
                    lazy: lazyPage(async () => (await import('../pages/workspace/ProjectClosurePage')).ProjectClosurePage),
                  },
                  {
                    path: '/projects/:projectId',
                    element: <ProjectTabsLayout />,
                    children: [
                      {
                        path: 'overview',
                        lazy: lazyPage(async () => (await import('../pages/workspace/ProjectOverviewPage')).ProjectOverviewPage),
                      },
                      {
                        path: 'plan',
                        lazy: lazyPage(async () => (await import('../pages/workspace/TaskPage')).TaskPage),
                      },
                      { path: 'records', lazy: projectTabPlaceholder },
                      { path: 'documents', lazy: projectTabPlaceholder },
                      { path: 'weekly-report', lazy: projectTabPlaceholder },
                      { path: 'budget', lazy: projectTabPlaceholder },
                      { path: 'deliverables', lazy: projectTabPlaceholder },
                      { path: 'members', lazy: projectTabPlaceholder },
                    ],
                  },
                  {
                    path: '/projects/:projectId/precedent',
                    lazy: lazyPage(async () => (await import('../pages/workspace/ProjectPrecedentPage')).ProjectPrecedentPage),
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        path: '/request/:linkToken',
        lazy: lazyPage(async () => (await import('../requests/PublicRequestFormPage')).PublicRequestFormPage),
      },
      {
        path: '/forgot-password',
        lazy: lazyPage(async () => (await import('../pages/auth/ForgotPasswordPage')).ForgotPasswordPage),
      },
      {
        path: '/privacy',
        lazy: lazyPage(async () => (await import('../pages/public/PrivacyPage')).PrivacyPage),
      },
      {
        path: '/terms',
        lazy: lazyPage(async () => (await import('../pages/public/TermsPage')).TermsPage),
      },
      {
        path: '/support',
        lazy: lazyPage(async () => (await import('../pages/public/SupportPage')).SupportPage),
      },
      {
        path: '/share/documents/:shareToken',
        lazy: lazyPage(async () => (await import('../documents/SharedDocumentPage')).SharedDocumentPage),
      },
      {
        path: '/share/project-status/:shareToken',
        lazy: lazyPage(async () => (await import('../pages/public/SharedProjectStatusReportPage')).SharedProjectStatusReportPage),
      },
      {
        path: '*',
        element: <NotFoundPage />,
      },
    ],
  },
]

/**
 * Browser history を利用する application router を作成します。
 *
 * @returns App で利用する browser router です。
 */
export function createAppRouter() {
  return createBrowserRouter(appRoutes)
}
