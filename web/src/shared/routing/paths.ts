import type { SidebarTeamViewId } from '../ui/sidebar'

/** URL segment of one Project tab, the part after `/projects/:projectId/`. */
export type ProjectTabSlug =
  | 'overview'
  | 'plan'
  | 'records'
  | 'documents'
  | 'weekly-report'
  | 'budget'
  | 'deliverables'
  | 'members'

/** Workspace pages that have one fixed URL, including those reached only from search or links. */
export type WorkspacePageId =
  | 'home'
  | 'updates'
  | 'work-items'
  | 'ask'
  | 'request-forms'
  | 'customers'
  | 'collections'
  | 'documents'
  | 'planning'
  | 'reports'
  | 'help'
  | 'settings'
  | 'time'

/**
 * Fixed Workspace page URLs. The sidebar's destinations are a subset of these pages.
 */
export const workspaceNavPaths: Record<WorkspacePageId, string> = {
  home: '/home',
  updates: '/updates',
  'work-items': '/work-items',
  ask: '/ask',
  'request-forms': '/request-forms',
  customers: '/customers',
  collections: '/collections',
  documents: '/documents',
  planning: '/planning/timeline',
  reports: '/reports',
  help: '/help',
  settings: '/settings',
  time: '/time',
}

/**
 * Planning 画面で切り替える表示です。
 */
export type PlanningViewId = 'timeline' | 'roadmap' | 'portfolio'

const planningViewIds: readonly PlanningViewId[] = ['timeline', 'roadmap', 'portfolio']

/**
 * Arrow / Home / End key で移動する Planning view tab を返します。
 *
 * @param currentView - 現在 focus されている Planning view です。
 * @param key - Keyboard event の key です。
 * @returns キーに対応する view。対象外の key では undefined です。
 */
export function resolvePlanningViewTabTarget(currentView: PlanningViewId, key: string) {
  const currentIndex = planningViewIds.indexOf(currentView)
  if (key === 'ArrowRight') {
    return planningViewIds[(currentIndex + 1) % planningViewIds.length]
  }
  if (key === 'ArrowLeft') {
    return planningViewIds[(currentIndex - 1 + planningViewIds.length) % planningViewIds.length]
  }
  if (key === 'Home') return planningViewIds[0]
  if (key === 'End') return planningViewIds.at(-1)
  return undefined
}

/**
 * Planning view と任意の選択 entity に対応する URL を生成します。
 *
 * @param viewId - 表示する Planning view です。
 * @param entityId - 詳細を開く任意の Planning entity ID です。
 * @returns Planning 画面の same-origin path です。
 */
export function createPlanningPath(viewId: PlanningViewId, entityId?: string) {
  const path = `/planning/${viewId}`
  return entityId
    ? `${path}?entityId=${encodeURIComponent(entityId)}`
    : path
}

/**
 * Creates a URL that opens one Team-qualified Project update in the Planning portfolio.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Team-local Project identifier.
 * @returns Same-origin Planning path with an unambiguous Project update target.
 */
export function createPlanningProjectUpdatePath(teamId: string, projectId: string) {
  const parameters = new URLSearchParams({
    targetType: 'project',
    teamId,
    projectId,
  })
  return `/planning/portfolio?${parameters.toString()}`
}

/**
 * Creates the stable DOM anchor used by one Planning dependency ledger row.
 *
 * @param dependencyId - Workspace-local Planning dependency identifier.
 * @returns URL-safe fragment identifier for the Timeline dependency row.
 */
export function createPlanningDependencyAnchorId(dependencyId: string) {
  let encodedDependencyId = ''
  for (let index = 0; index < dependencyId.length; index += 1) {
    encodedDependencyId += dependencyId.charCodeAt(index).toString(16).padStart(4, '0')
  }
  return `planning-dependency-${encodedDependencyId}`
}

/**
 * Creates a Timeline deep link to one Planning dependency ledger row.
 *
 * @param dependencyId - Workspace-local Planning dependency identifier.
 * @returns Same-origin Timeline path with a stable dependency fragment.
 */
export function createPlanningDependencyPath(dependencyId: string) {
  return `/planning/timeline#${createPlanningDependencyAnchorId(dependencyId)}`
}

/**
 * Builds the URL of the request form list, optionally with one form open in the builder.
 *
 * @param formId - Form ID to open, or `new` for an empty form.
 * @returns Application path that keeps the selection in the query.
 */
export function createRequestFormsPath(formId?: string) {
  return formId
    ? `/request-forms?${new URLSearchParams({ formId }).toString()}`
    : '/request-forms'
}

/**
 * Opaque link token から公開 request form の URL を生成します。
 *
 * @param linkToken - Request link 発行 API が返す opaque token です。
 * @returns URL encoded token を含む公開 path です。
 */
export function createPublicRequestPath(linkToken: string) {
  return `/request/${encodeURIComponent(linkToken)}`
}

/**
 * Documents home または指定 Document の application URL を生成します。
 *
 * @param documentId - 開く任意の Document ID です。
 * @param projectId - Home の初期 Project scope に使う任意の Project ID です。
 * @returns Documents home または Document detail URL です。
 */
export function createDocumentPath(
  documentId?: string,
  projectId?: string,
) {
  const path = documentId
    ? `/documents/${encodeURIComponent(documentId)}`
    : '/documents'

  if (!projectId) {
    return path
  }

  const searchParams = new URLSearchParams({ projectId })
  return `${path}?${searchParams.toString()}`
}

/**
 * Expiring public share token の read-only URL を生成します。
 *
 * @param shareToken - API が発行した opaque public share token です。
 * @returns Public Document route URL です。
 */
export function createSharedDocumentPath(shareToken: string) {
  return `/share/documents/${encodeURIComponent(shareToken)}`
}

/**
 * Scope 情報を持たない Work Item ID を実在する Workspace search で開く URL
 * を生成します。
 *
 * @param workItemId - 検索対象の canonical Work Item ID です。
 * @returns Work Item に限定した Workspace search URL です。
 */
export function createWorkItemSearchPath(workItemId: string) {
  const canonicalParts = workItemId.split('/')
  if (
    canonicalParts.length === 4 &&
    canonicalParts[0] === 'team' &&
    canonicalParts[1] &&
    canonicalParts[2] === 'issue' &&
    canonicalParts[3]
  ) {
    return createTeamIssuesPath(
      canonicalParts[1],
      canonicalParts[3],
    )
  }
  const searchParams = new URLSearchParams({
    q: workItemId,
    type: 'work-item',
  })
  return `/search?${searchParams.toString()}`
}

/**
 * Creates the canonical URL of a Work Item key, which keeps working when the Work Item moves.
 *
 * @param key - Canonical Work Item key, such as `PT-12`.
 * @returns A same-origin path that resolves the key to the Work Item.
 */
export function createWorkItemKeyPath(key: string) {
  return `/browse/${encodeURIComponent(key)}`
}

/**
 * Project ID を permission-aware Workspace search で開く URL を生成します。
 */
export function createProjectSearchPath(projectId: string) {
  const searchParams = new URLSearchParams({
    q: projectId,
    type: 'project',
  })
  return `/search?${searchParams.toString()}`
}

/**
 * Creates the global or Team-scoped searchable Project directory path.
 *
 * @param teamId - Optional Team whose Project directory should open.
 * @returns A canonical Project directory path.
 */
export function createProjectsPath(teamId?: string) {
  return teamId
    ? `/teams/${encodeURIComponent(teamId)}/projects`
    : '/projects'
}

/**
 * Creates the Workspace-wide Project directory path filtered to Quick Access.
 *
 * @returns A canonical Project directory path with the supported Quick Access query.
 */
export function createQuickAccessProjectsPath() {
  const searchParams = new URLSearchParams({ quickAccess: '1' })
  return `${createProjectsPath()}?${searchParams.toString()}`
}

/**
 * Goal と関連 Documents を開く URL を生成します。
 */
export function createGoalDocumentsPath(goalId: string) {
  return `/goals/${encodeURIComponent(goalId)}/documents`
}

/** Query parameter that switches a Project's plan tab from the plan to the Work Item list. */
export const projectPlanViewParameter = 'mode'

/** Value of {@link projectPlanViewParameter} that opens the Work Item list. */
export const projectPlanListView = 'list'

/**
 * プロジェクトの Issue 遂行画面 URL を生成します。
 *
 * @param projectId - Work Item が割り当てられた Project ID です。
 * @param teamId - Work Item を所有する Team ID です。
 * @param issueId - 詳細を初期表示する任意の Work Item ID です。
 * @param commentId - 共同作業パネルで focus する任意の comment ID です。
 * @param rootCommentId - reply page を解決する任意の root comment ID です。
 * @returns Project Issue 一覧または指定詳細への URL です。一覧は計画タブの `mode=list` で開きます。
 */
export function createProjectIssuesPath(
  projectId: string,
  teamId: string,
  issueId?: string,
  commentId?: string,
  rootCommentId?: string,
) {
  const searchParams = new URLSearchParams({
    teamId,
  })

  if (issueId) {
    searchParams.set('issueId', issueId)
  }

  if (commentId) {
    searchParams.set('commentId', commentId)
  }

  if (rootCommentId) {
    searchParams.set('rootCommentId', rootCommentId)
  }

  searchParams.set(projectPlanViewParameter, projectPlanListView)

  return `/projects/${encodeURIComponent(projectId)}/plan?${searchParams.toString()}`
}

/**
 * Creates the URL of one Team-qualified Project overview.
 *
 * @param projectId - Project identifier.
 * @param teamId - Team that owns the Project.
 * @returns Same-origin Project overview path.
 */
export function createProjectOverviewPath(projectId: string, teamId: string) {
  return createProjectTabPath(projectId, teamId, 'overview')
}

/**
 * Creates the URL of one tab of a Team-qualified Project.
 *
 * @param projectId - Project identifier.
 * @param teamId - Team that owns the Project.
 * @param tab - Tab to open.
 * @returns Same-origin Project tab path.
 */
export function createProjectTabPath(projectId: string, teamId: string, tab: ProjectTabSlug) {
  const searchParams = new URLSearchParams({ teamId })
  return `/projects/${encodeURIComponent(projectId)}/${tab}?${searchParams.toString()}`
}

/**
 * Creates the URL of the screen that comes before closing a Project.
 *
 * @param projectId - Project identifier.
 * @param teamId - Team that owns the Project.
 * @returns Same-origin Project closure path.
 */
export function createProjectClosurePath(projectId: string, teamId: string) {
  const searchParams = new URLSearchParams({ teamId })
  return `/projects/${encodeURIComponent(projectId)}/closure?${searchParams.toString()}`
}

/**
 * チーム所有 Issue 画面 URL を生成します。
 *
 * @param teamId - Issue を所有する Team ID です。
 * @param issueId - 詳細を初期表示する任意の Issue ID です。
 * @param commentId - 共同作業パネルで focus する任意の comment ID です。
 * @param rootCommentId - reply page を解決する任意の root comment ID です。
 * @returns Team Issue 一覧または指定 Issue 詳細への URL です。
 */
export function createTeamIssuesPath(
  teamId: string,
  issueId?: string,
  commentId?: string,
  rootCommentId?: string,
) {
  const path = `/teams/${encodeURIComponent(teamId)}/issues`

  if (!issueId && !commentId && !rootCommentId) {
    return path
  }

  const searchParams = new URLSearchParams()

  if (issueId) {
    searchParams.set('issueId', issueId)
  }

  if (commentId) {
    searchParams.set('commentId', commentId)
  }

  if (rootCommentId) {
    searchParams.set('rootCommentId', rootCommentId)
  }

  return `${path}?${searchParams.toString()}`
}

/**
 * Creates a canonical Team triage queue or selected-entry deep link.
 *
 * @param teamId - Team whose intake queue should open.
 * @param entryId - Optional triage entry selected in the detail pane.
 * @returns A same-origin Team triage path.
 */
export function createTeamTriagePath(teamId: string, entryId?: string) {
  const path = `/teams/${encodeURIComponent(teamId)}/triage`
  if (!entryId) return path
  const searchParams = new URLSearchParams({ entryId })
  return `${path}?${searchParams.toString()}`
}

/**
 * チーム配下の固定ビュー URL を生成します。
 */
export function createTeamViewPath(teamId: string, viewId: SidebarTeamViewId) {
  return `/teams/${encodeURIComponent(teamId)}/${viewId}`
}

/**
 * Creates the URL of the member's own time and weekly report for one week.
 *
 * @param weekStart - First day of the week as `YYYY-MM-DD`, or an instant inside it; omitted for
 *   the current week.
 * @param exactWeek - Opens the week starting exactly on `weekStart`, even when the Workspace now
 *   starts weeks on another day; used to reopen a weekly report saved under an earlier setting.
 * @returns Same-origin path.
 */
export function createMyTimePath(weekStart?: string, exactWeek = false) {
  const query = new URLSearchParams()
  if (weekStart) {
    query.set('week', weekStart)
    if (exactWeek) query.set('exactWeek', '1')
  }
  const encoded = query.toString()
  return `${workspaceNavPaths.time}${encoded ? `?${encoded}` : ''}`
}

/** View of a Team's time management page. */
export type TeamTimeTrackingView = 'team-weekly-reports' | 'weekly-summary' | 'monthly-summary' | 'approvals' | 'report' | 'periods'

/**
 * Creates the URL of a Team's time management view.
 *
 * @param teamId - Team identifier.
 * @param view - `team-weekly-reports` for the managers' weekly report status, `weekly-summary`
 *   for the Team and Project weekly summary, `monthly-summary` for the monthly one, `approvals`
 *   for the manager queue, `report` for totals, or `periods` for the month close.
 * @param weekStart - First day of the week as `YYYY-MM-DD`; omitted for the current week. Not used
 *   by `report` and `periods`. For `monthly-summary` it is the month as `YYYY-MM` instead.
 * @param report - Period and grouping of the `report` view; omitted for the current week by day.
 * @returns Same-origin path.
 */
export function createTeamTimeTrackingPath(
  teamId: string,
  view: TeamTimeTrackingView = 'team-weekly-reports',
  weekStart?: string,
  report?: { from: string; to: string; groupBy: string },
) {
  const query = new URLSearchParams()
  if (view !== 'team-weekly-reports') query.set('view', view)
  if (view === 'periods') {
    // Month closes are not tied to a week.
  } else if (view === 'report') {
    if (report) {
      query.set('from', report.from)
      query.set('to', report.to)
      query.set('groupBy', report.groupBy)
    }
  } else if (view === 'monthly-summary') {
    if (weekStart) query.set('month', weekStart)
  } else if (weekStart) {
    query.set('week', weekStart)
  }
  const encoded = query.toString()
  return `/teams/${encodeURIComponent(teamId)}/timesheet${encoded ? `?${encoded}` : ''}`
}

/**
 * Creates the URL of the Run history opened from a Team's Factory board.
 *
 * @param teamId - Team whose board opens the history.
 * @returns Run history URL.
 */
export function createTeamRunHistoryPath(teamId: string) {
  return `/teams/${encodeURIComponent(teamId)}/factory/history`
}
