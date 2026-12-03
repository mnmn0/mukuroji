import { factoryBoardFixture } from '../../features/factory-board/fixtures'
import { createHomeAgentRuns } from '../../features/factory-board/model/homeAgentRuns'
import { HomeAgentRuns } from '../../features/factory-board/ui/HomeAgentRuns'
import type { Meta, StoryObj } from '@storybook/react-vite'
import type { CanonicalWorkItem } from '@mukuroji/contracts'
import { useState, type ReactElement } from 'react'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router'
import {
  WorkspaceCommandMenuContext,
  type WorkspaceCommandMenuContextValue,
} from '../../commands/ui/WorkspaceCommandMenuContext'
import { focusQueueResponseFixture } from '../../features/focus-queue/fixtures'
import { projectDirectoryFixtures } from '../../projects/fixtures'
import type { TeamProjectMemberAccess } from '../../projects/model/teamInsights'
import { TeamMembersView } from '../../projects/ui/TeamMembersView'
import { TeamOverviewView } from '../../projects/ui/TeamOverviewView'
import { enterpriseSecuritySnapshotFixture } from '../../security/fixtures'
import { createWorkspaceSecurityScopeOptions } from '../../security/model/workspaceSecurityScopes'
import { EnterpriseSecurityPanel } from '../../security/ui/EnterpriseSecurityPanel'
import { createTranslator } from '../../shared/i18n/i18n'
import { referoTaskFixtures } from '../../tasks/fixtures'
import { inheritedWorkItemConfigurationFixture } from '../../work-items/fixtures'
import { HelpWorkspaceView } from '../../workspace/ui/HelpWorkspaceView'
import { createHomeQueue } from '../../features/focus-queue/model/homeQueue'
import { createdInboxFixture, toReviewInboxFixture } from '../../features/github-reviews/fixtures'
import { notificationInboxControllerFixture } from '../../notifications/fixtures'
import { HomeNotifications } from '../../notifications/ui/HomeNotifications'
import { HomeQueue } from '../../features/focus-queue/ui/HomeQueue'
import {
  WorkspaceRoute,
  WorkspaceRouteContent,
} from '../../workspace/ui/WorkspaceRoute'
import type { WorkspaceRouteContextValue } from '../../workspace/ui/WorkspaceRouteProvider'
import { SettingsSectionNav } from '../../workspace/ui/SettingsSectionNav'
import { WorkspaceSettingsView } from '../../workspace/ui/WorkspaceSettingsView'

const t = createTranslator('ja')
const englishTranslator = createTranslator('en')
const coreTeam = projectDirectoryFixtures[0]
const storyTasks: CanonicalWorkItem[] = referoTaskFixtures.map((task) => ({
  ...task,
  workflowStatusId: task.workflowStatusId === 'todo'
    ? 'ready'
    : task.workflowStatusId === 'in-progress'
      ? 'active'
      : task.workflowStatusId,
}))
const storyWorkItemConfigurations = {
  'core-team': inheritedWorkItemConfigurationFixture,
  'design-team': inheritedWorkItemConfigurationFixture,
}

const storyTeamProjectMembers: TeamProjectMemberAccess[] = [
  {
    member: {
      email: 'demo@example.com',
      id: 'demo@example.com',
      name: 'Demo User',
      role: 'manager',
      updatedAt: '2026-07-12T00:00:00.000Z',
      workspaceStatus: 'active',
    },
    projectId: 'refero',
    projectName: 'Refero',
  },
  {
    member: {
      email: 'sato@example.com',
      id: 'sato@example.com',
      name: '佐藤 花子',
      role: 'member',
      updatedAt: '2026-07-12T00:00:00.000Z',
      workspaceStatus: 'active',
    },
    projectId: 'refero',
    projectName: 'Refero',
  },
  {
    member: {
      email: 'suzuki@example.com',
      id: 'suzuki@example.com',
      name: '鈴木 大輔',
      role: 'viewer',
      updatedAt: '2026-07-12T00:00:00.000Z',
      workspaceStatus: 'active',
    },
    projectId: 'product-roadmap',
    projectName: 'プロダクトロードマップ',
  },
]

const storySecurityScopeOptions = createWorkspaceSecurityScopeOptions(
  projectDirectoryFixtures,
  t('security.scope.workspace'),
)

const storyWorkspaceCommandMenuContext: WorkspaceCommandMenuContextValue = {
  open: () => undefined,
}

const storyWorkspaceRouteContext: WorkspaceRouteContextValue = {
  accessToken: 'storybook-access-token',
  canManageAiAssistance: true,
  canManageTeams: true,
  canManageWorkspaceTimePeriods: true,
  canReadCustomers: true,
  canReadAuditLog: true,
  canExportAuditLog: true,
  canManageCustomerRequests: true,
  canManageCustomerViews: true,
  canViewCustomerSensitiveData: true,
  softwareFactoryEnabled: true,
  canLoadWorkspaceData: true,
  canManageWorkspaceConfiguration: true,
  canMutateTeamConfiguration: true,
  fontSizePreference: 'standard',
  themePreference: 'light',
  guardEnterpriseSession: (request) => request,
  hasQuickAccessLoadError: false,
  homeBadgeCount: 3,
  isProjectQuickAccess: () => false,
  isLoading: false,
  isQuickAccessLoading: false,
  isQuickAccessSaving: false,
  locale: 'ja',
  onArchiveProject: () => Promise.resolve(),
  onArchiveTeam: () => Promise.resolve(),
  onCreateProject: () => Promise.resolve(),
  onCreateTeam: () => Promise.resolve(),
  onDismissProjectQuickAccessFeedback: () => undefined,
  onFontSizePreferenceChange: () => undefined,
  onThemePreferenceChange: () => undefined,
  onLocaleChange: () => undefined,
  onTimeZoneChange: () => undefined,
  onRetryMemberPreferencesSave: () => undefined,
  isMemberPreferencesSaveFailed: false,
  onLogout: () => undefined,
  onOpenNotification: () => undefined,
  onOpenTask: () => undefined,
  onMoveProjectQuickAccess: () => Promise.resolve(),
  onRemoveProjectQuickAccess: () => Promise.resolve(),
  onRetryCommonData: () => Promise.resolve(),
  onRetryProjectQuickAccess: () => Promise.resolve(),
  onSelectNav: () => undefined,
  onSelectProject: () => undefined,
  onSelectTeamView: () => undefined,
  onSessionErrorAction: () => undefined,
  onToggleProjectQuickAccess: () => Promise.resolve(),
  onUndoProjectQuickAccess: () => Promise.resolve(),
  quickAccessItems: [],
  quickAccessProjects: [],
  reportNotificationPreferencesError: () => undefined,
  resolveSessionErrors: () => undefined,
  teams: projectDirectoryFixtures,
  userIdentityAliases: ['demo@example.com'],
  userInitial: 'D',
  userLabel: 'demo@example.com',
}

/**
 * Props for the Storybook-only outlet that supplies Workspace route context.
 */
type WorkspaceRouteStoryOutletProps = {
  /** Fake authenticated Workspace state exposed through React Router outlet context. */
  context: WorkspaceRouteContextValue
}

/**
 * Supplies the same outlet context boundary used by authenticated Workspace routes.
 *
 * @param props - Fake authenticated Workspace state.
 * @returns A React Router outlet carrying the supplied Workspace context.
 */
function WorkspaceRouteStoryOutlet({
  context,
}: WorkspaceRouteStoryOutletProps) {
  return <Outlet context={context} />
}

/**
 * Props for a Storybook route mounted inside the shared Workspace shell.
 */
type WorkspaceRouteStoryHarnessProps = {
  /** Shared Workspace route and its static story content. */
  children: ReactElement
  /** Fake authenticated Workspace state used by the shell. */
  context: WorkspaceRouteContextValue
  /** Absolute route path matched by the story. */
  path: string
}

/**
 * Mounts a Workspace route with Router outlet and command-menu context boundaries.
 *
 * @param props - Route path, shell content, and fake authenticated context.
 * @returns A full-viewport Workspace shell story without HTTP or session dependencies.
 */
function WorkspaceRouteStoryHarness({
  children,
  context,
  path,
}: WorkspaceRouteStoryHarnessProps) {
  return (
    <div className="fixed inset-0 bg-[var(--workbench-bg)]">
      <WorkspaceCommandMenuContext.Provider value={storyWorkspaceCommandMenuContext}>
        <Routes location={path}>
          <Route element={<WorkspaceRouteStoryOutlet context={context} />}>
            <Route element={<WorkspaceRoute />}>
              <Route element={children} path={path} />
            </Route>
          </Route>
        </Routes>
      </WorkspaceCommandMenuContext.Provider>
    </div>
  )
}

/**
 * Renders Home from the Focus fixture with no-op row actions.
 *
 * @returns The Home column.
 */
function HomeQueueStory() {
  return (
    <HomeQueue
      afterMine={(
        <HomeAgentRuns
          hasLoadError={false}
          incomplete={false}
          isLoading={false}
          onOpenRun={() => undefined}
          onRetry={() => undefined}
          runs={createHomeAgentRuns([{ teamId: 'core', board: factoryBoardFixture }], ['sato@example.com', 'tanaka@example.com'])}
          t={t}
        />
      )}
      describeWorkItem={() => 'コアチーム'}
      footer={(
        <HomeNotifications
          controller={notificationInboxControllerFixture}
          locale="ja"
          onOpenPath={() => undefined}
          t={t}
        />
      )}
      isActionPending={() => false}
      locale="ja"
      onComplete={() => Promise.resolve()}
      onDismissMutationError={() => undefined}
      onDismissSnoozeFeedback={() => undefined}
      onOpenItem={() => undefined}
      onOpenPath={() => undefined}
      onRetry={() => undefined}
      onSnooze={() => Promise.resolve()}
      onUndoSnooze={() => Promise.resolve()}
      onUpdatePolicy={() => Promise.resolve()}
      queue={createHomeQueue(
        focusQueueResponseFixture,
        { toReview: toReviewInboxFixture.items, created: createdInboxFixture.items },
        () => true,
      )}
      resolveLaterUntil={() => '2026-11-30T00:00:00.000Z'}
      response={focusQueueResponseFixture}
      t={t}
      today="2026-08-12"
    />
  )
}

/**
 * Renders the shared Home shell with a retryable common-data error boundary.
 *
 * @returns An interactive shell story whose retry action restores route content.
 */
function WorkspaceCommonErrorShellStory() {
  const [hasCommonError, setHasCommonError] = useState(true)
  const context: WorkspaceRouteContextValue = {
    ...storyWorkspaceRouteContext,
    commonErrorKey: hasCommonError ? 'dashboard.loadError' : undefined,
    onRetryCommonData: () => {
      setHasCommonError(false)
      return Promise.resolve()
    },
    resolveSessionErrors: () => hasCommonError
      ? {
          clearSession: false,
          kind: 'stay',
        }
      : undefined,
  }

  return (
    <WorkspaceRouteStoryHarness context={context} path="/home">
      <WorkspaceRouteContent>
        <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
          <HomeQueueStory />
        </div>
      </WorkspaceRouteContent>
    </WorkspaceRouteStoryHarness>
  )
}

const meta = {
  title: 'Application/Pages/WorkspaceRoutes',
  parameters: {
    controls: {
      disable: true,
    },
    layout: 'fullscreen',
  },
  decorators: [
    (Story) => (
      <MemoryRouter initialEntries={['/home']}>
        <div className="min-h-screen bg-[var(--workbench-bg)] px-[clamp(20px,3vw,34px)] py-6">
          <Story />
        </div>
      </MemoryRouter>
    ),
  ],
} satisfies Meta

/** Storybook metadata for the URL-specific Workspace route views. */
export default meta

/** Story definitions for the URL-specific Workspace views. */
type Story = StoryObj<typeof meta>

/** The `/home` route overview in the complete responsive application shell. */
export const HomeRoute: Story = {
  render: () => (
    <WorkspaceRouteStoryHarness context={storyWorkspaceRouteContext} path="/home">
      <WorkspaceRouteContent>
        <div className="px-[clamp(20px,3vw,34px)] py-5">
          <HomeQueueStory />
        </div>
      </WorkspaceRouteContent>
    </WorkspaceRouteStoryHarness>
  ),
}

/** Phone-sized Home shell with the shared accessible navigation drawer. */
export const HomeRouteMobile: Story = {
  ...HomeRoute,
  globals: { viewport: { value: 'mobile1', isRotated: false } },
}

/** Initial loading state retains the compact header and navigation. */
export const HomeRouteLoading: Story = {
  render: () => (
    <WorkspaceRouteStoryHarness context={storyWorkspaceRouteContext} path="/home">
      <WorkspaceRouteContent isLoading><span /></WorkspaceRouteContent>
    </WorkspaceRouteStoryHarness>
  ),
}

/** The `/help` route navigation cards. */
export const HelpRoute: Story = {
  render: () => <HelpWorkspaceView t={t} />,
}

/** The navigation between personal, Workspace admin, and Team settings, on the Team area. */
export const SettingsSectionNavigation: Story = {
  render: () => <SettingsSectionNav current="team" t={t} />,
}

/** The settings navigation with in-page links to each panel of the personal settings. */
export const SettingsSectionNavigationWithPanels: Story = {
  render: () => (
    <SettingsSectionNav
      current="personal"
      panels={[
        { panel: 'profile', section: 'personal' },
        { panel: 'display', section: 'personal' },
        { panel: 'notifications', section: 'personal' },
        { panel: 'agent-connection', section: 'personal' },
      ]}
      t={t}
    />
  ),
}

/** The `/settings/personal` route display preferences without authenticated feature requests. */
export const SettingsRoute: Story = {
  render: () => (
    <WorkspaceSettingsView
      fontSizePreference="standard"
      locale="ja"
      onFontSizePreferenceChange={() => undefined}
      onLocaleChange={() => undefined}
      onThemePreferenceChange={() => undefined}
      t={t}
      themePreference="light"
      userLabel="demo@example.com"
    />
  ),
}

/** The shared `/home` shell with its actual common error and retry boundary. */
export const CommonDataErrorShell: Story = {
  render: () => <WorkspaceCommonErrorShellStory />,
}

/** The shared shell keeps route content usable while Quick Access is unavailable. */
export const QuickAccessErrorShell: Story = {
  render: () => (
    <WorkspaceRouteStoryHarness
      context={{
        ...storyWorkspaceRouteContext,
        hasQuickAccessLoadError: true,
      }}
      path="/home"
    >
      <WorkspaceRouteContent>
        <div className="px-[clamp(20px,3vw,34px)] py-5">
          <p className="text-sm text-[var(--workbench-muted)]">
            Route content remains available.
          </p>
        </div>
      </WorkspaceRouteContent>
    </WorkspaceRouteStoryHarness>
  ),
}

/** The `/settings/security` feature inside the real Workspace sidebar and header shell. */
export const EnterpriseSecurityShellRoute: Story = {
  render: () => (
    <WorkspaceRouteStoryHarness
      context={storyWorkspaceRouteContext}
      path="/settings/security"
    >
      <WorkspaceRouteContent>
        <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
          <EnterpriseSecurityPanel
            locale="ja"
            scopeOptions={storySecurityScopeOptions}
            snapshot={enterpriseSecuritySnapshotFixture}
          />
        </div>
      </WorkspaceRouteContent>
    </WorkspaceRouteStoryHarness>
  ),
}

/** The `/teams/:teamId/overview` route with Project-level delivery summaries. */
export const TeamOverviewRoute: Story = {
  render: () => (
    <TeamOverviewView
      isTeamProjectMembersLoading={false}
      team={coreTeam}
      teamProjectMembers={storyTeamProjectMembers}
      teamProjectMembersFailedProjectIds={[]}
      t={t}
      tasks={storyTasks}
      workItemConfigurationsByTeam={storyWorkItemConfigurations}
    />
  ),
}

/** The `/teams/:teamId/members` route with searchable member workload rows. */
export const TeamMembersRoute: Story = {
  render: () => (
    <TeamMembersView
      isTeamProjectMembersLoading={false}
      team={coreTeam}
      teamProjectMembers={storyTeamProjectMembers}
      teamProjectMembersFailedProjectIds={[]}
      t={t}
      tasks={storyTasks}
    />
  ),
}

/** The Team members route when one Project membership request fails. */
export const TeamMembersPartialFailure: Story = {
  render: () => (
    <TeamMembersView
      isTeamProjectMembersLoading={false}
      team={coreTeam}
      teamProjectMembers={storyTeamProjectMembers.filter(
        (access) => access.projectId !== 'product-roadmap',
      )}
      teamProjectMembersFailedProjectIds={['product-roadmap']}
      t={t}
      tasks={storyTasks}
    />
  ),
}

/** The Team members route with the English message dictionary. */
export const EnglishTeamMembersRoute: Story = {
  render: () => (
    <TeamMembersView
      isTeamProjectMembersLoading={false}
      team={coreTeam}
      teamProjectMembers={storyTeamProjectMembers}
      teamProjectMembersFailedProjectIds={[]}
      t={englishTranslator}
      tasks={storyTasks}
    />
  ),
}
