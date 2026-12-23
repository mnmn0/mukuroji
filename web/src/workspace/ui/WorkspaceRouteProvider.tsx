import { useSWRConfig } from 'swr'
import {
  PROJECT_QUICK_ACCESS_MAX_ITEMS,
  type AiAssistanceTask,
  type ProjectQuickAccessItem,
  type ProjectQuickAccessPreferences,
  type CanonicalWorkItem,
} from '@mukuroji/contracts'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  Navigate,
  Outlet,
  useLocation,
  useMatch,
  useNavigate,
  useOutletContext,
} from 'react-router'
import {
  canManageWorkspaceStructure,
  canMutateWorkspaceContent,
} from '../../auth/api'
import {
  resolveEnterpriseSessionErrorAction,
  resolveEnterpriseSessionErrorsAction,
  type EnterpriseSessionErrorAction,
} from '../../auth/enterpriseSessionErrors'
import { buildLoginRedirectPath } from '../../auth/model/loginReturnPath'
import { useCurrentUser } from '../../auth/queries/useCurrentUser'
import { clearAuthSession, getAuthSession, hasStoredAuthSession, type AuthSession } from '../../auth/session'
import type { InboxNotification } from '../../notifications/api'
import { resolveNotificationPath } from '../../notifications/model/paths'
import { usePushDeviceRefresh } from '../../notifications/queries/usePushDeviceStatus'
import { countHomeAttention } from '../../features/focus-queue/model/homeQueue'
import { useFocusQueue } from '../../features/focus-queue/queries/useFocusQueue'
import {
  clearAppBadgeAndNotifyTabs,
  keepAppBadgePublished,
  resolveAppBadgeAction,
} from '../../shared/lib/pwa/appBadge'
import {
  aiAssistanceUiEnabled,
  isAiAssistanceTaskEnabled as isSavedAiAssistanceTaskEnabled,
} from '../../features/ai-assistance/model/aiAssistanceRollout'
import {
  useAiAssistancePolicy,
  useAiAssistancePreference,
} from '../../features/ai-assistance/queries/useAiAssistanceSettings'
import type {
  NotificationPreferencesSessionErrorReporter,
} from '../../notifications/queries/useNotificationPreferences'
import {
  archiveProjectDirectoryProject,
  archiveProjectDirectoryTeam,
  createProjectDirectoryProject,
  createProjectDirectoryTeam,
  type CreateProjectDirectoryProjectInput,
  getProjectDirectory,
  type CreateProjectDirectoryTeamInput,
  type ProjectDirectoryTeam,
  replaceProjectQuickAccess,
} from '../../projects/api'
import {
  canUndoProjectQuickAccess,
  isProjectInQuickAccess,
  moveProjectQuickAccessItem,
  resolveProjectQuickAccessItems,
  toggleProjectQuickAccess,
  type ProjectQuickAccessFeedback,
  type ResolvedProjectQuickAccessItem,
} from '../../projects/model/projectQuickAccess'
import { opensProjectPlanList } from '../../projects/model/projectPlanMode'
import { findProjectTab } from '../../projects/model/projectTabs'
import { isDirectoryAdministrationKey } from '../../projects/queries/useDirectoryAdministration'
import { isPortfolioDashboardKey } from '../../features/portfolio-dashboard/queries/usePortfolioDashboard'
import { useProjectDirectory } from '../../projects/queries/useProjectDirectory'
import { useProjectQuickAccess } from '../../projects/queries/useProjectQuickAccess'
import type { MemberPreferenceValues } from '@mukuroji/contracts'
import { useMemberPreferencesSync } from '../mutations/useMemberPreferencesSync'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import {
  createTranslator,
  getInitialLocale,
  setLocalePreference,
  type Locale,
  type MessageKey,
} from '../../shared/i18n/i18n'
import {
  getInitialFontSizePreference,
  setFontSizePreference,
  type FontSizePreference,
} from '../../shared/lib/preferences/fontSize'
import {
  getInitialThemePreference,
  setThemePreference,
  type ThemePreference,
} from '../../shared/lib/preferences/theme'
import {
  createProjectIssuesPath,
  createProjectTabPath,
  createTeamIssuesPath,
  createTeamViewPath,
  workspaceNavPaths,
} from '../../shared/routing/paths'
import type { SidebarNavId, SidebarTeamViewId } from '../../shared/ui/sidebar'
import {
  type AuthenticatedApiErrorReports,
  listAuthenticatedApiErrors,
  updateAuthenticatedApiErrorReport,
} from '../model/authenticatedApiErrors'
import { resolveWorkspaceCommonErrorKey } from '../model/workspaceRouteErrors'

/** Shared data and actions exposed to authenticated workspace routes. */
export type WorkspaceRouteContextValue = {
  /** The access token used by authenticated workspace API requests. */
  accessToken?: string
  /** The locale selected for workspace content and controls. */
  locale: Locale
  /** Stable Workspace identity from the authenticated Cognito membership. */
  workspaceId?: string
  /** The selected application font-size preference. */
  fontSizePreference: FontSizePreference
  /** The selected application color theme. */
  themePreference: ThemePreference
  /** IANA time zone the member saved, or undefined to follow the browser. */
  timeZone?: string
  /** Whether display preferences failed to save to the account and wait for a retry. */
  isMemberPreferencesSaveFailed: boolean
  /** The best available display label for the current user. */
  userLabel: string
  /** Stable identifiers that route models may use to recognize the current user. */
  userIdentityAliases: string[]
  /** Canonical lower-case owner key used by server-side queue filters. */
  userKey?: string
  /** The uppercase initial displayed by the shared workspace header. */
  userInitial: string
  /** The team and project directory displayed by the shared sidebar. */
  teams: ProjectDirectoryTeam[]
  /** Stored Team/Project references in the viewer's stable quick-access order. */
  quickAccessItems: ProjectQuickAccessItem[]
  /** Quick-access references resolved against the current readable directory. */
  quickAccessProjects: ResolvedProjectQuickAccessItem[]
  /** Whether a quick-access replacement is currently being saved. */
  isQuickAccessSaving: boolean
  /** Whether the initial non-blocking quick-access preference is still loading. */
  isQuickAccessLoading: boolean
  /** Whether quick access could not be loaded and mutations are unavailable. */
  hasQuickAccessLoadError: boolean
  /** Latest quick-access mutation feedback shown by the shared shell. */
  quickAccessFeedback?: ProjectQuickAccessFeedback
  /** Number of items waiting on the current user, shown on Home in the navigation. */
  homeBadgeCount: number
  /** Whether the current user may create or archive workspace structure. */
  canManageWorkspaceConfiguration: boolean
  /** Whether the current user may manage Workspace AI assistance policy. */
  canManageAiAssistance: boolean
  /** Whether the current user may edit Team settings across the Workspace. */
  canManageTeams: boolean
  /** Whether the current user may close and reopen a month for every Team. */
  canManageWorkspaceTimePeriods: boolean
  /** Whether the current user may use Customer sensitive search and business-value filters. */
  canViewCustomerSensitiveData: boolean
  /** Whether the current user may read Customer records and relationship identifiers. */
  canReadCustomers: boolean
  /** Whether the current user may search the Workspace audit log. */
  canReadAuditLog: boolean
  /** Whether the current user may request and download audit log exports. */
  canExportAuditLog: boolean
  /** Whether the current user may create Customer Requests. */
  canManageCustomerRequests: boolean
  /** Whether the current user may create or update Customer saved views. */
  canManageCustomerViews: boolean
  /**
   * Whether the deployment serves Software factory: the Factory board, Agent Run history and
   * lanes, Agent settings, agent connection, and Work Item handoff to an agent.
   */
  softwareFactoryEnabled: boolean
  /** Returns whether one AI workflow is currently enabled by rollout and saved settings. */
  isAiAssistanceTaskEnabled?: (task: AiAssistanceTask) => boolean
  /** Whether the current user may perform team-scoped content mutations. */
  canMutateTeamConfiguration: boolean
  /** Whether route-specific workspace queries may load authenticated data. */
  canLoadWorkspaceData: boolean
  /** Whether authentication or common workspace data is still loading. */
  isLoading: boolean
  /** The shared error message shown for a generic common-data load failure. */
  commonErrorKey?: MessageKey
  /** Runs an authenticated request and reports failures to the session guard. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Reports notification-preference errors for enterprise session policy handling. */
  reportNotificationPreferencesError: NotificationPreferencesSessionErrorReporter
  /** Resolves common and route errors into one prioritized session action. */
  resolveSessionErrors: (
    routeSessionErrors?: readonly unknown[],
  ) => EnterpriseSessionErrorAction | undefined
  /** Applies a resolved session redirect and clears stored credentials when required. */
  onSessionErrorAction: (action: EnterpriseSessionErrorAction) => void
  /** Retries the common query that produced the shared error boundary. */
  onRetryCommonData: () => Promise<void>
  /** Retries the non-blocking quick-access query after a load failure. */
  onRetryProjectQuickAccess: () => Promise<void>
  /** Persists and applies a new font-size preference. */
  onFontSizePreferenceChange: (preference: FontSizePreference) => void
  /** Persists and applies a new color theme. */
  onThemePreferenceChange: (preference: ThemePreference) => void
  /** Persists and applies a new workspace locale. */
  onLocaleChange: (locale: Locale) => void
  /** Saves a new time zone; undefined follows the browser. */
  onTimeZoneChange: (timeZone: string | undefined) => void
  /** Saves display preferences again after a failed save. */
  onRetryMemberPreferencesSave: () => void
  /** Clears the authentication session and returns to the public entry route. */
  onLogout: () => void
  /** Navigates to a fixed workspace sidebar destination. */
  onSelectNav: (navId: SidebarNavId) => void
  /** Navigates to a fixed view owned by a team. */
  onSelectTeamView: (teamId: string, viewId: SidebarTeamViewId) => void
  /** Navigates to a project's overview, its default view, within its owning team. */
  onSelectProject: (projectId: string, teamId: string) => void
  /** Tests whether one Team-owned Project is currently starred. */
  isProjectQuickAccess: (item: ProjectQuickAccessItem) => boolean
  /** Adds or removes one Team-owned Project from quick access. */
  onToggleProjectQuickAccess: (
    item: ProjectQuickAccessItem,
    projectName: string,
  ) => Promise<void>
  /** Moves one starred Project by one stable-order position. */
  onMoveProjectQuickAccess: (
    item: ProjectQuickAccessItem,
    direction: 'up' | 'down',
  ) => Promise<void>
  /** Removes one Project from quick access and exposes Undo feedback. */
  onRemoveProjectQuickAccess: (
    item: ProjectQuickAccessItem,
    projectName: string,
  ) => Promise<void>
  /** Restores the quick-access order captured by the latest feedback. */
  onUndoProjectQuickAccess: () => Promise<void>
  /** Dismisses the current quick-access feedback surface. */
  onDismissProjectQuickAccessFeedback: () => void
  /** Navigates to the issue route represented by a workspace task. */
  onOpenTask: (task: CanonicalWorkItem) => void
  /** Navigates to the supported workspace destination represented by a notification. */
  onOpenNotification: (notification: InboxNotification) => void
  /** Creates a team when the current user may manage workspace structure. */
  onCreateTeam?: (input: CreateProjectDirectoryTeamInput) => Promise<void>
  /** Creates a project when the current user may manage workspace structure. */
  onCreateProject?: (
    teamId: string,
    input: CreateProjectDirectoryProjectInput,
  ) => Promise<void>
  /**
   * Reloads the shared Project directory after a feature created a Project through its own
   * endpoint, rejecting when the directory could not be read again; set when the current user
   * may manage workspace structure.
   */
  onProjectCreated?: () => Promise<void>
  /** Archives a team when the current user may manage workspace structure. */
  onArchiveTeam?: (teamId: string) => Promise<void>
  /** Archives a project when the current user may manage workspace structure. */
  onArchiveProject?: (teamId: string, projectId: string) => Promise<void>
}

const emptyProjectDirectory: ProjectDirectoryTeam[] = []
const emptySessionErrors: readonly unknown[] = []
const emptyProjectQuickAccess: ProjectQuickAccessPreferences = {
  items: [],
  revision: 0,
}

/**
 * Provides authentication, common workspace data, and shared actions to pathless child routes.
 *
 * @returns A React Router outlet carrying the shared workspace route context.
 */
export function WorkspaceRouteProvider() {
  const location = useLocation()
  const navigate = useNavigate()
  const activeTeamMatch = useMatch('/teams/:teamId/*')
  const mutationRequestRunner = useRef(createMutationRequestRunner()).current
  const [session] = useState<AuthSession | null>(() => getAuthSession())
  const [locale, setLocale] = useState<Locale>(() => getInitialLocale())
  const [fontSizePreference, setFontSizePreferenceState] =
    useState<FontSizePreference>(() => getInitialFontSizePreference())
  const [themePreference, setThemePreferenceState] =
    useState<ThemePreference>(() => getInitialThemePreference())
  const [timeZone, setTimeZone] = useState<string | undefined>()
  const [authenticatedApiErrorReports, setAuthenticatedApiErrorReports] =
    useState<AuthenticatedApiErrorReports>({
      guardedSessionErrors: [],
    })
  const [isQuickAccessSaving, setIsQuickAccessSaving] = useState(false)
  const quickAccessSaveInFlightRef = useRef(false)
  const [quickAccessFeedback, setQuickAccessFeedback] =
    useState<ProjectQuickAccessFeedback>()
  const t = useMemo(() => createTranslator(locale), [locale])
  const accessToken = session?.accessToken
  const {
    data: user,
    error: currentUserError,
    isLoading: isCurrentUserLoading,
    mutate: mutateCurrentUser,
  } = useCurrentUser(accessToken)
  const { mutate: mutateDirectoryAdministration } = useSWRConfig()
  /** Applies preferences saved on the server so that this device matches the member's choices. */
  const applyMemberPreferences = useCallback((values: MemberPreferenceValues) => {
    if (values.locale) {
      setLocale(values.locale)
      setLocalePreference(values.locale)
    }
    if (values.theme) {
      setThemePreferenceState(values.theme)
      setThemePreference(values.theme)
    }
    if (values.fontSize) {
      setFontSizePreferenceState(values.fontSize)
      setFontSizePreference(values.fontSize)
    }
    setTimeZone(values.timeZone)
  }, [])
  const {
    retry: handleRetryMemberPreferencesSave,
    save: saveMemberPreferences,
    saveFailed: isMemberPreferencesSaveFailed,
  } = useMemberPreferencesSync({
    accessToken,
    apply: applyMemberPreferences,
    enabled: Boolean(user && !currentUserError),
  })
  const {
    data: teams = emptyProjectDirectory,
    error: projectDirectoryError,
    isLoading: isProjectDirectoryLoading,
    mutate: mutateProjectDirectory,
  } = useProjectDirectory({
    accessToken,
    enabled: Boolean(user && !currentUserError),
    locale,
  })
  const {
    data: quickAccessPreference = emptyProjectQuickAccess,
    error: quickAccessError,
    isLoading: isQuickAccessLoading,
    mutate: mutateProjectQuickAccess,
  } = useProjectQuickAccess({
    accessToken,
    enabled: Boolean(user && !currentUserError),
  })
  // Home's badge counts what waits on the member. The shell reads the cached Focus snapshot
  // without polling; the Home page polls it while it is open.
  const homeFocusQuery = useFocusQueue(accessToken, Boolean(user && !currentUserError), { poll: false })
  const loadedHomeBadgeCount = countHomeAttention(homeFocusQuery.data)
  const homeFocusError = homeFocusQuery.error
  const refreshHomeBadgeCount = homeFocusQuery.mutate
  const homeBadgeCount = loadedHomeBadgeCount ?? 0
  // Mirror the Home badge count on the installed app icon. Keep the existing badge while
  // the count is loading or failed, and clear it only for a loaded zero or a signed-out session.
  const badgeAction = resolveAppBadgeAction(Boolean(accessToken), loadedHomeBadgeCount)
  const badgeCount = badgeAction.kind === 'show' ? badgeAction.count : undefined
  const badgeCleared = badgeAction.kind === 'clear'
  useEffect(() => {
    // The badge is shared by every tab: a loaded zero clears it and tells the others. A sign-out
    // already did both in clearAuthSession, and a signed-out page leaves the badge alone.
    if (badgeCleared) void clearAppBadgeAndNotifyTabs()
  }, [badgeCleared])
  useEffect(() => {
    if (badgeCount === undefined || !accessToken) return undefined
    // Publishes only while this tab's session is still stored, since a remembered session
    // may be shared and signed out in another tab, and republishes after other tabs clear.
    return keepAppBadgePublished({
      count: badgeCount,
      isSessionStored: () => hasStoredAuthSession(accessToken),
      refreshCount: () => refreshHomeBadgeCount(),
    })
  }, [accessToken, badgeCount, refreshHomeBadgeCount])
  const userLabel =
    user?.attributes.email ??
    user?.attributes.name ??
    user?.username ??
    t('workspace.user.fallback')
  const userIdentityAliases = useMemo(
    () => [user?.username, user?.attributes.email, user?.attributes.sub]
      .filter(isNonEmptyString),
    [user],
  )
  const userKey = (user?.attributes.email ?? user?.username)?.trim().toLowerCase() || undefined
  const workspaceId = user?.attributes['custom:workspace_id']?.trim() || undefined
  const userInitial = userLabel.trim().charAt(0).toUpperCase() || 'M'
  const canLoadWorkspaceData = Boolean(user && !currentUserError)
  const canManageWorkspaceConfiguration = canManageWorkspaceStructure(user)
  const canManageAiAssistance = user?.canManageAiAssistance ?? canManageWorkspaceConfiguration
  // An Enterprise role with Workspace `teams.manage` edits Team settings without being an admin.
  const canManageTeams = user?.canManageTeams ?? canManageWorkspaceConfiguration
  // An Enterprise role with Workspace `workspace.manage` closes months without the legacy admin role.
  const canManageWorkspaceTimePeriods = user?.canManageWorkspaceTimePeriods ?? canManageWorkspaceConfiguration
  const canViewCustomerSensitiveData = user?.canViewCustomerSensitiveData ?? false
  const canReadCustomers = user?.canReadCustomers ?? false
  // A server that predates these fields still lets owners and admins read, and only owners export.
  const canReadAuditLog = user?.canReadAuditLog ?? canManageWorkspaceConfiguration
  const canExportAuditLog = user?.canExportAuditLog ?? user?.workspaceRole === 'owner'
  const canManageCustomerRequests = user?.canManageCustomerRequests ?? false
  const canManageCustomerViews = user?.canManageCustomerViews ?? false
  // Hidden until the server says the deployment serves it, so the default deploy never flashes it.
  const softwareFactoryEnabled = user?.softwareFactoryEnabled === true
  const canMutateTeamConfiguration = canMutateWorkspaceContent(user)
  const hasQuickAccessLoadError = Boolean(quickAccessError)
  const quickAccessProjects = useMemo(
    () => resolveProjectQuickAccessItems(quickAccessPreference.items, teams),
    [quickAccessPreference.items, teams],
  )
  const currentPath = `${location.pathname}${location.search}${location.hash}`

  /** Records a notification-preference result without clearing guarded mutation failures. */
  const reportNotificationPreferencesError = useCallback<
    NotificationPreferencesSessionErrorReporter
  >((source, error) => {
    setAuthenticatedApiErrorReports((reports) =>
      updateAuthenticatedApiErrorReport(
        reports,
        source === 'query'
          ? 'notification-preferences-query'
          : 'notification-preferences-save',
        error,
      ),
    )
  }, [])

  /** Reports a rejected authenticated request and preserves its rejection for its caller. */
  const guardEnterpriseSession = useCallback(async <Result,>(request: Promise<Result>) => {
    try {
      return await request
    } catch (error) {
      if (resolveEnterpriseSessionErrorAction(error, currentPath).kind !== 'stay') {
        setAuthenticatedApiErrorReports((reports) =>
          updateAuthenticatedApiErrorReport(
            reports,
            'guarded-session-error',
            error,
          ),
        )
      }
      throw error
    }
  }, [currentPath])

  const aiSettingsQueryEnabled = aiAssistanceUiEnabled && canLoadWorkspaceData
  const aiPreferenceQuery = useAiAssistancePreference(
    accessToken,
    aiSettingsQueryEnabled,
    guardEnterpriseSession,
    userKey,
    workspaceId,
  )
  const aiPolicyQuery = useAiAssistancePolicy(
    accessToken,
    aiSettingsQueryEnabled && canManageAiAssistance,
    guardEnterpriseSession,
    userKey,
    workspaceId,
  )
  /** Resolves the effective client-side gate for one AI workflow. */
  const isAiAssistanceTaskEnabled = useCallback((task: AiAssistanceTask) => {
    return isSavedAiAssistanceTaskEnabled(task, {
      authenticated: canLoadWorkspaceData,
      canManagePolicy: canManageAiAssistance,
      policy: aiPolicyQuery.data,
      preferenceEnabled: aiPreferenceQuery.error ? undefined : aiPreferenceQuery.data?.enabled,
      rolloutEnabled: aiSettingsQueryEnabled,
    })
  }, [
    aiPolicyQuery.data,
    aiPreferenceQuery.data?.enabled,
    aiPreferenceQuery.error,
    aiSettingsQueryEnabled,
    canLoadWorkspaceData,
    canManageAiAssistance,
  ])

  /** Combines common and route errors before applying enterprise session precedence. */
  const resolveSessionErrors = useCallback((
    routeSessionErrors: readonly unknown[] = emptySessionErrors,
  ) => resolveEnterpriseSessionErrorsAction(
    currentUserError,
    [
      projectDirectoryError,
      homeFocusError,
      quickAccessError,
      aiPreferenceQuery.error,
      aiPolicyQuery.error,
      ...listAuthenticatedApiErrors(authenticatedApiErrorReports),
      ...routeSessionErrors,
    ],
    currentPath,
  ), [
    authenticatedApiErrorReports,
    currentPath,
    currentUserError,
    aiPolicyQuery.error,
    aiPreferenceQuery.error,
    homeFocusError,
    projectDirectoryError,
    quickAccessError,
  ])

  const commonSessionErrorAction = resolveSessionErrors()
  const commonErrorKey = resolveWorkspaceCommonErrorKey(
    currentUserError,
    projectDirectoryError,
    commonSessionErrorAction,
  )
  const isLoading =
    !session ||
    isCurrentUserLoading ||
    Boolean(
      currentUserError && commonSessionErrorAction?.kind !== 'stay',
    ) ||
    Boolean(user && isProjectDirectoryLoading)

  usePushDeviceRefresh(user ? session?.accessToken : undefined)

  /** Clears the current session and replaces browser history with the public entry route. */
  // Leaving through the router lets the current screen's leave guard save or keep its draft first.
  const handleLogout = useCallback(() => {
    navigate('/logout')
  }, [navigate])

  /** Applies the navigation and storage policy of a resolved enterprise session action. */
  const handleSessionErrorAction = useCallback((action: EnterpriseSessionErrorAction) => {
    if (!action.redirectTo) {
      return
    }

    if (action.clearSession) {
      clearAuthSession()
    }

    navigate(action.redirectTo, { replace: true })
  }, [navigate])

  /** Retries the common query represented by the current shared error boundary. */
  const handleRetryCommonData = useCallback(async () => {
    if (currentUserError) {
      await mutateCurrentUser()
      return
    }

    if (projectDirectoryError) {
      await mutateProjectDirectory()
      return
    }

    if (quickAccessError) {
      await mutateProjectQuickAccess()
    }
  }, [
    currentUserError,
    mutateCurrentUser,
    mutateProjectDirectory,
    mutateProjectQuickAccess,
    projectDirectoryError,
    quickAccessError,
  ])

  /** Retries the viewer's quick-access preference without blocking other workspace data. */
  const handleRetryProjectQuickAccess = useCallback(async () => {
    await mutateProjectQuickAccess()
  }, [mutateProjectQuickAccess])

  /** Saves a font preference and updates provider state for the active route. */
  const handleFontSizePreferenceChange = useCallback((preference: FontSizePreference) => {
    setFontSizePreferenceState(preference)
    setFontSizePreference(preference)
    saveMemberPreferences({ fontSize: preference })
  }, [saveMemberPreferences])

  /** Saves a color theme and updates provider state for the active route. */
  const handleThemePreferenceChange = useCallback((preference: ThemePreference) => {
    setThemePreferenceState(preference)
    setThemePreference(preference)
    saveMemberPreferences({ theme: preference })
  }, [saveMemberPreferences])

  /** Saves a locale preference and updates provider state for the active route. */
  const handleLocaleChange = useCallback((nextLocale: Locale) => {
    setLocale(nextLocale)
    setLocalePreference(nextLocale)
    saveMemberPreferences({ locale: nextLocale })
  }, [saveMemberPreferences])

  /** Saves a time zone and updates provider state for the active route. */
  const handleTimeZoneChange = useCallback((nextTimeZone: string | undefined) => {
    setTimeZone(nextTimeZone)
    saveMemberPreferences({ timeZone: nextTimeZone })
  }, [saveMemberPreferences])

  /** Replaces the complete quick-access order with optimistic rollback semantics. */
  const persistProjectQuickAccess = useCallback(async (
    nextItems: ProjectQuickAccessItem[],
    feedback?: ProjectQuickAccessFeedback,
  ) => {
    if (!accessToken || quickAccessError || quickAccessSaveInFlightRef.current) {
      return false
    }

    const previous = quickAccessPreference
    if (projectQuickAccessItemsEqual(previous.items, nextItems)) {
      return true
    }

    quickAccessSaveInFlightRef.current = true
    setIsQuickAccessSaving(true)
    setQuickAccessFeedback(undefined)
    await mutateProjectQuickAccess(
      { items: nextItems, revision: previous.revision },
      { revalidate: false },
    )

    try {
      const input = { items: nextItems, revision: previous.revision }
      const committed = await guardEnterpriseSession(mutationRequestRunner.run(
        `project-quick-access:${previous.revision}`,
        JSON.stringify(input),
        (context) => replaceProjectQuickAccess(accessToken, input, context),
      ))
      await mutateProjectQuickAccess(committed, { revalidate: false })
      if (feedback) {
        setQuickAccessFeedback({
          ...feedback,
          undoItems: previous.items.map((item) => ({ ...item })),
          undoRevision: committed.revision,
        })
      }
      return true
    } catch (error) {
      await mutateProjectQuickAccess(previous, { revalidate: false })
      setQuickAccessFeedback({ kind: 'error' })
      if (resolveEnterpriseSessionErrorAction(error, currentPath).kind === 'stay') {
        await mutateProjectQuickAccess().catch(() => undefined)
      }
      return false
    } finally {
      quickAccessSaveInFlightRef.current = false
      setIsQuickAccessSaving(false)
    }
  }, [
    accessToken,
    currentPath,
    guardEnterpriseSession,
    mutateProjectQuickAccess,
    mutationRequestRunner,
    quickAccessPreference,
    quickAccessError,
  ])

  /** Adds or removes one Project from quick access. */
  const handleToggleProjectQuickAccess = useCallback(async (
    item: ProjectQuickAccessItem,
    projectName: string,
  ) => {
    const result = toggleProjectQuickAccess(quickAccessPreference.items, item)
    if (result.added && result.items.length > PROJECT_QUICK_ACCESS_MAX_ITEMS) {
      setQuickAccessFeedback({ kind: 'error' })
      return
    }
    await persistProjectQuickAccess(result.items, {
      kind: result.added ? 'added' : 'removed',
      projectName,
    })
  }, [persistProjectQuickAccess, quickAccessPreference.items])

  /** Removes one starred Project while preserving successful Undo feedback. */
  const handleRemoveProjectQuickAccess = useCallback(async (
    item: ProjectQuickAccessItem,
    projectName: string,
  ) => {
    if (!isProjectInQuickAccess(quickAccessPreference.items, item)) {
      return
    }
    const result = toggleProjectQuickAccess(quickAccessPreference.items, item)
    await persistProjectQuickAccess(result.items, {
      focusUndo: true,
      kind: 'removed',
      projectName,
    })
  }, [persistProjectQuickAccess, quickAccessPreference.items])

  /** Moves one Project by a single position in the saved stable order. */
  const handleMoveProjectQuickAccess = useCallback(async (
    item: ProjectQuickAccessItem,
    direction: 'up' | 'down',
  ) => {
    await persistProjectQuickAccess(moveProjectQuickAccessItem(
      quickAccessPreference.items,
      item,
      direction,
    ))
  }, [persistProjectQuickAccess, quickAccessPreference.items])

  /** Restores the quick-access order captured by the latest add/remove feedback. */
  const handleUndoProjectQuickAccess = useCallback(async () => {
    const undoItems = quickAccessFeedback?.undoItems
    if (
      !canUndoProjectQuickAccess(
        quickAccessFeedback,
        quickAccessPreference.revision,
      ) || !undoItems
    ) {
      setQuickAccessFeedback({ kind: 'error' })
      return
    }
    if (await persistProjectQuickAccess(undoItems)) {
      setQuickAccessFeedback(undefined)
    }
  }, [persistProjectQuickAccess, quickAccessFeedback, quickAccessPreference.revision])

  /** Returns whether one Team-owned Project is currently present in quick access. */
  const handleIsProjectQuickAccess = useCallback((item: ProjectQuickAccessItem) =>
    isProjectInQuickAccess(quickAccessPreference.items, item),
  [quickAccessPreference.items])

  /** Dismisses the shell-level quick-access feedback. */
  const handleDismissProjectQuickAccessFeedback = useCallback(() => {
    setQuickAccessFeedback(undefined)
  }, [])

  /** Creates a team and refreshes the shared project directory cache. */
  const handleCreateTeam = useCallback(async (
    input: CreateProjectDirectoryTeamInput,
  ) => {
    if (!accessToken) {
      return
    }

    await guardEnterpriseSession(mutationRequestRunner.run(
      'team:create',
      JSON.stringify(input),
      (context) => createProjectDirectoryTeam(accessToken, input, context),
    ))
    await Promise.all([
      mutateProjectDirectory(),
      mutateDirectoryAdministration(isDirectoryAdministrationKey),
    ])
  }, [
    accessToken,
    guardEnterpriseSession,
    mutateDirectoryAdministration,
    mutateProjectDirectory,
    mutationRequestRunner,
  ])

  /**
   * Refreshes the shared project directory cache after a Project was created elsewhere. The
   * directory is read here rather than revalidated, because a failed revalidation keeps the old
   * data and resolves; a failed read rejects, so the caller does not open a Project it cannot show.
   */
  const handleProjectCreated = useCallback(async () => {
    if (!accessToken) throw new Error('The session is not ready.')
    await Promise.all([
      mutateProjectDirectory(getProjectDirectory(accessToken, locale), { revalidate: false }),
      mutateDirectoryAdministration(isDirectoryAdministrationKey),
    ])
  }, [accessToken, locale, mutateDirectoryAdministration, mutateProjectDirectory])

  /** Creates a project and refreshes the shared project directory cache. */
  const handleCreateProject = useCallback(async (
    teamId: string,
    input: CreateProjectDirectoryProjectInput,
  ) => {
    if (!accessToken) {
      return
    }

    await guardEnterpriseSession(mutationRequestRunner.run(
      'project:create',
      JSON.stringify([teamId, input]),
      (context) => createProjectDirectoryProject(
        accessToken,
        teamId,
        input,
        context,
      ),
    ))
    await Promise.all([
      mutateProjectDirectory(),
      mutateDirectoryAdministration(isDirectoryAdministrationKey),
      mutateDirectoryAdministration(isPortfolioDashboardKey),
    ])
  }, [
    accessToken,
    guardEnterpriseSession,
    mutateDirectoryAdministration,
    mutateProjectDirectory,
    mutationRequestRunner,
  ])

  /** Archives a team, refreshes the directory, and leaves an archived active team route. */
  const handleArchiveTeam = useCallback(async (teamId: string) => {
    if (!accessToken) {
      return
    }

    await guardEnterpriseSession(mutationRequestRunner.run(
      'team:archive',
      teamId,
      (context) => archiveProjectDirectoryTeam(accessToken, teamId, context),
    ))
    await Promise.all([
      mutateProjectDirectory(),
      mutateProjectQuickAccess(),
      mutateDirectoryAdministration(isDirectoryAdministrationKey),
    ])

    if (activeTeamMatch?.params.teamId === teamId) {
      navigate(workspaceNavPaths.home)
    }
  }, [
    accessToken,
    activeTeamMatch?.params.teamId,
    guardEnterpriseSession,
    mutateDirectoryAdministration,
    mutateProjectDirectory,
    mutateProjectQuickAccess,
    mutationRequestRunner,
    navigate,
  ])

  /** Archives a project and refreshes the shared project directory cache. */
  const handleArchiveProject = useCallback(async (
    teamId: string,
    projectId: string,
  ) => {
    if (!accessToken) {
      return
    }

    await guardEnterpriseSession(mutationRequestRunner.run(
      'project:archive',
      JSON.stringify([teamId, projectId]),
      (context) => archiveProjectDirectoryProject(
        accessToken,
        teamId,
        projectId,
        context,
      ),
    ))
    await Promise.all([
      mutateProjectDirectory(),
      mutateProjectQuickAccess(),
      mutateDirectoryAdministration(isDirectoryAdministrationKey),
      mutateDirectoryAdministration(isPortfolioDashboardKey),
    ])
  }, [
    accessToken,
    guardEnterpriseSession,
    mutateDirectoryAdministration,
    mutateProjectDirectory,
    mutateProjectQuickAccess,
    mutationRequestRunner,
  ])

  /** Navigates to a fixed workspace destination selected from the sidebar. */
  const handleSelectNav = useCallback((navId: SidebarNavId) => {
    navigate(workspaceNavPaths[navId])
  }, [navigate])

  /** Navigates to the selected fixed team view. */
  const handleSelectTeamView = useCallback((
    teamId: string,
    viewId: SidebarTeamViewId,
  ) => {
    navigate(createTeamViewPath(teamId, viewId))
  }, [navigate])

  const currentProjectTab = findProjectTab(useMatch('/projects/:projectId/:tab')?.params.tab)?.slug
  const showsProjectPlanList = currentProjectTab === 'plan' && opensProjectPlanList(location.search)

  /**
   * Navigates to the selected project. Switching Projects from one of a Project's tabs opens the
   * same tab of the other Project, so moving between Projects keeps the view the person is
   * working in, including the Work Item list of the plan tab; from anywhere else it opens the
   * overview, the default tab.
   */
  const handleSelectProject = useCallback((projectId: string, teamId: string) => {
    navigate(showsProjectPlanList
      ? createProjectIssuesPath(projectId, teamId)
      : createProjectTabPath(projectId, teamId, currentProjectTab ?? 'overview'))
  }, [currentProjectTab, navigate, showsProjectPlanList])

  /** Navigates to the assigned project or owning team route represented by a task. */
  const handleOpenTask = useCallback((task: CanonicalWorkItem) => {
    if (!task.teamId) {
      return
    }

    navigate(
      task.assignedProjectId
        ? createProjectIssuesPath(task.assignedProjectId, task.teamId, task.id)
        : createTeamIssuesPath(task.teamId, task.id),
    )
  }, [navigate])

  /** Navigates to a notification target when its presentation model supports a route. */
  const handleOpenNotification = useCallback((notification: InboxNotification) => {
    const path = resolveNotificationPath(notification)

    if (path) {
      navigate(path)
    }
  }, [navigate])

  const contextValue = useMemo<WorkspaceRouteContextValue>(() => ({
    accessToken,
    canLoadWorkspaceData,
    canReadCustomers,
    canReadAuditLog,
    canExportAuditLog,
    canManageCustomerRequests,
    canManageAiAssistance,
    canManageTeams,
    canManageWorkspaceTimePeriods,
    canManageCustomerViews,
    canViewCustomerSensitiveData,
    softwareFactoryEnabled,
    isAiAssistanceTaskEnabled,
    canManageWorkspaceConfiguration,
    canMutateTeamConfiguration,
    commonErrorKey,
    fontSizePreference,
    themePreference,
    timeZone,
    isMemberPreferencesSaveFailed,
    guardEnterpriseSession,
    homeBadgeCount,
    hasQuickAccessLoadError,
    isProjectQuickAccess: handleIsProjectQuickAccess,
    isLoading,
    isQuickAccessLoading,
    isQuickAccessSaving,
    locale,
    onArchiveProject: canManageWorkspaceConfiguration
      ? handleArchiveProject
      : undefined,
    onArchiveTeam: canManageWorkspaceConfiguration
      ? handleArchiveTeam
      : undefined,
    onCreateProject: canManageWorkspaceConfiguration
      ? handleCreateProject
      : undefined,
    onCreateTeam: canManageWorkspaceConfiguration
      ? handleCreateTeam
      : undefined,
    onProjectCreated: canManageWorkspaceConfiguration
      ? handleProjectCreated
      : undefined,
    onDismissProjectQuickAccessFeedback: handleDismissProjectQuickAccessFeedback,
    onFontSizePreferenceChange: handleFontSizePreferenceChange,
    onThemePreferenceChange: handleThemePreferenceChange,
    onLocaleChange: handleLocaleChange,
    onTimeZoneChange: handleTimeZoneChange,
    onRetryMemberPreferencesSave: handleRetryMemberPreferencesSave,
    onLogout: handleLogout,
    onOpenNotification: handleOpenNotification,
    onOpenTask: handleOpenTask,
    onMoveProjectQuickAccess: handleMoveProjectQuickAccess,
    onRemoveProjectQuickAccess: handleRemoveProjectQuickAccess,
    onRetryCommonData: handleRetryCommonData,
    onRetryProjectQuickAccess: handleRetryProjectQuickAccess,
    onSelectNav: handleSelectNav,
    onSelectProject: handleSelectProject,
    onSelectTeamView: handleSelectTeamView,
    onSessionErrorAction: handleSessionErrorAction,
    onToggleProjectQuickAccess: handleToggleProjectQuickAccess,
    onUndoProjectQuickAccess: handleUndoProjectQuickAccess,
    quickAccessFeedback,
    quickAccessItems: quickAccessPreference.items,
    quickAccessProjects,
    reportNotificationPreferencesError,
    resolveSessionErrors,
    teams,
    userIdentityAliases,
    userInitial,
    userLabel,
    userKey,
    workspaceId,
  }), [
    accessToken,
    canLoadWorkspaceData,
    canReadCustomers,
    canReadAuditLog,
    canExportAuditLog,
    canManageCustomerRequests,
    canManageAiAssistance,
    canManageTeams,
    canManageWorkspaceTimePeriods,
    canManageCustomerViews,
    canViewCustomerSensitiveData,
    softwareFactoryEnabled,
    isAiAssistanceTaskEnabled,
    canManageWorkspaceConfiguration,
    canMutateTeamConfiguration,
    commonErrorKey,
    fontSizePreference,
    themePreference,
    timeZone,
    isMemberPreferencesSaveFailed,
    guardEnterpriseSession,
    handleArchiveProject,
    handleArchiveTeam,
    handleCreateProject,
    handleCreateTeam,
    handleProjectCreated,
    handleDismissProjectQuickAccessFeedback,
    handleFontSizePreferenceChange,
    handleThemePreferenceChange,
    handleIsProjectQuickAccess,
    handleLocaleChange,
    handleTimeZoneChange,
    handleRetryMemberPreferencesSave,
    handleLogout,
    handleOpenNotification,
    handleOpenTask,
    handleMoveProjectQuickAccess,
    handleRemoveProjectQuickAccess,
    handleRetryCommonData,
    handleRetryProjectQuickAccess,
    handleSelectNav,
    handleSelectProject,
    handleSelectTeamView,
    handleSessionErrorAction,
    handleToggleProjectQuickAccess,
    handleUndoProjectQuickAccess,
    homeBadgeCount,
    hasQuickAccessLoadError,
    isLoading,
    isQuickAccessLoading,
    isQuickAccessSaving,
    locale,
    quickAccessFeedback,
    quickAccessPreference.items,
    quickAccessProjects,
    reportNotificationPreferencesError,
    resolveSessionErrors,
    teams,
    userIdentityAliases,
    userInitial,
    userLabel,
    userKey,
    workspaceId,
  ])

  if (!session) {
    // Keep the requested page so deep links and installed-app shortcuts resume after sign-in.
    return (
      <Navigate
        replace
        to={buildLoginRedirectPath(`${location.pathname}${location.search}${location.hash}`)}
      />
    )
  }

  return <Outlet context={contextValue} />
}

/**
 * Reads the common authenticated workspace context supplied by the pathless route provider.
 *
 * @returns Shared workspace data, permissions, navigation, and mutation callbacks.
 * @throws When the calling route is not nested below `WorkspaceRouteProvider`.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useWorkspaceRouteContext() {
  const context = useOutletContext<WorkspaceRouteContextValue | undefined>()

  if (!context) {
    throw new Error('useWorkspaceRouteContext must be used below WorkspaceRouteProvider.')
  }

  return context
}

/**
 * Reads the shared workspace context when a route is mounted below the shell.
 *
 * Standalone Storybook pages may intentionally omit the provider; those pages
 * can retain their local rollout fallback while production routes use the
 * persisted AI settings gate from the provider.
 *
 * @returns Shared workspace context, or undefined outside the provider.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useOptionalWorkspaceRouteContext() {
  return useOutletContext<WorkspaceRouteContextValue | undefined>()
}

/**
 * Narrows a possible current-user identity value to a non-empty string.
 *
 * @param value - A possible current-user identity attribute.
 * @returns Whether the value is a non-empty string.
 */
function isNonEmptyString(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Compares ordered quick-access references without depending on object identity.
 *
 * @param first - First ordered preference.
 * @param second - Second ordered preference.
 * @returns Whether the same Project references appear in the same order.
 */
function projectQuickAccessItemsEqual(
  first: readonly ProjectQuickAccessItem[],
  second: readonly ProjectQuickAccessItem[],
) {
  return first.length === second.length && first.every((item, index) => {
    const candidate = second[index]
    return candidate?.projectId === item.projectId && candidate.teamId === item.teamId
  })
}
