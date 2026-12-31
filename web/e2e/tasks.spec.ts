import { expect, test } from '@playwright/test'
import { workspaceAskCandidatesFixture } from '../src/features/ai-assistance/workspaceAskFixtures'
import { precedentSearchFixture, projectPrecedentFixture } from '../src/features/precedents/precedentFixtures'
import type { Dialog, Locator, Page, Route } from '@playwright/test'
import {
  COLLABORATION_CONTEXT_SCHEMA_VERSION,
  DEFAULT_WORK_ITEM_TYPE,
  DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
  deriveWorkItemScheduleDueDate,
  isWorkspaceCalendarWeekday,
  AUTOMATION_SCHEMA_VERSION,
  FOCUS_SCHEMA_VERSION,
  matchesScopedWorkItemScheduleFilter,
  PLANNING_SCHEMA_VERSION,
  toWorkspaceLocalDate,
  WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  WORK_ITEM_SCHEMA_VERSION,
  type AnalyticsExportInput,
  type AnalyticsQueryInput,
  type ApplyDocumentOperationsInput,
  type ApprovalRequest,
  type BulkOperationAction,
  type ConfirmWorkItemScheduleChangeInput,
  type CuratedContextItem,
  type CustomFieldValue,
  type FileAnnotation,
  type FileAttachment,
  type FileVersion,
  type FocusItem,
  type FocusPolicy,
  type FocusPolicyOverrides,
  type FocusPolicySettings,
  type FocusQueueResponse,
  type FocusQueueSection,
  type ProjectQuickAccessPreferences,
  type PlanningSnapshot,
  type PreviewWorkItemScheduleInput,
  type WorkItemConfiguration,
  type WorkItemRelation,
  type WorkItemRelationType,
  type WorkItemSchedule,
  type WorkItemScheduleCalendarPolicy,
  type WorkItemScheduleChangePreview,
  type WorkItemScheduleDependency,
  type WorkItemScheduleDependencyConflict,
  type WorkItemScheduleImpact,
  type WorkItemScheduleOperation,
  type CanonicalWorkItem,
  parseProjectRetrospectiveInput,
  type SaveProjectRetrospectiveRequest,
  type UpdateWorkItemAgentCostLimitRequest,
} from '@mukuroji/contracts'
import { readFile } from 'node:fs/promises'
import {
  analyticsReportFixtures,
  analyticsSnapshotFixture,
} from '../src/analytics/fixtures'
import { documentRecordFixture, editableDocumentCapabilities } from '../src/documents/fixtures'
import { factoryBoardFixture } from '../src/features/factory-board/fixtures'
import { focusQueueResponseFixture } from '../src/features/focus-queue/fixtures'
import { aiAssistancePolicyFixture, aiAssistancePreferenceFixture } from '../src/features/ai-assistance/fixtures'
import type { TeamIssue, TeamIssueActivity, TeamIssueComment } from '../src/issues/api'
import type { InboxNotification, NotificationPreferences } from '../src/notifications/api'
import { planningSnapshotFixture } from '../src/planning/fixtures'
import type { ProjectDirectoryTeam, ProjectMember, ProjectMemberRole, ProjectUser } from '../src/projects/api'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { referoTaskFixtures } from '../src/tasks/fixtures'
import {
  teamWorkItemConfigurationFixture,
  workspaceWorkItemConfigurationFixture,
} from '../src/work-items/fixtures'
import type { WorkspaceAccess } from '../src/workspace/api'

const authSession = {
  accessToken: 'test-access-token',
  expiresAt: Date.now() + 60 * 60 * 1000,
  tokenType: 'Bearer',
  remember: true,
}
/**
 * Creates an unsigned JWT-shaped access token, so the Web app can tell accounts apart.
 *
 * @param subject - Account subject.
 * @param id - Distinguishes tokens of the same account.
 * @returns The token.
 */
function createJwtShapedAccessToken(subject: string, id: string) {
  const payload = Buffer.from(JSON.stringify({ sub: subject, jti: id })).toString('base64url')
  return `header.${payload}.signature`
}
const workItemConflictMessage =
  '別のメンバーが先に更新しました。最新の内容を確認してから、もう一度保存してください。'
const notificationFixtureNow = new Date('2026-07-12T12:00:00.000Z')

const defaultWorkItemConfiguration = {
  scopeType: 'workspace',
  scopeId: 'workspace-demo',
  schemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
  revision: 1,
  updatedAt: '2026-07-12T00:00:00.000Z',
  workflow: {
    id: 'default-workflow',
    name: 'Default workflow',
    initialStatusId: 'todo',
    statuses: [
      { id: 'todo', name: '未着手', category: 'unstarted', sortOrder: 0 },
      { id: 'in-progress', name: '進行中', category: 'started', sortOrder: 1 },
      { id: 'review', name: 'レビュー', category: 'started', sortOrder: 2 },
      { id: 'done', name: '完了', category: 'completed', sortOrder: 3 },
    ],
    transitions: [
      { fromStatusId: 'todo', toStatusId: 'in-progress' },
      { fromStatusId: 'todo', toStatusId: 'review' },
      { fromStatusId: 'todo', toStatusId: 'done' },
      { fromStatusId: 'in-progress', toStatusId: 'todo' },
      { fromStatusId: 'in-progress', toStatusId: 'review' },
      { fromStatusId: 'in-progress', toStatusId: 'done' },
      { fromStatusId: 'review', toStatusId: 'todo' },
      { fromStatusId: 'review', toStatusId: 'in-progress' },
      { fromStatusId: 'review', toStatusId: 'done' },
      { fromStatusId: 'done', toStatusId: 'todo' },
      { fromStatusId: 'done', toStatusId: 'in-progress' },
      { fromStatusId: 'done', toStatusId: 'review' },
    ],
  },
  customFields: [],
} satisfies WorkItemConfiguration

/** Team configuration used to verify that removing Activity protects dirty comments. */
const activityOptionalTypeConfiguration = {
  ...teamWorkItemConfigurationFixture,
  workItemTypes: [
    DEFAULT_WORK_ITEM_TYPE,
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      detailSections: DEFAULT_WORK_ITEM_TYPE.detailSections.filter((section) => section !== 'activity'),
      id: 'brief',
      name: 'Brief',
    },
    {
      ...DEFAULT_WORK_ITEM_TYPE,
      id: 'activity-brief',
      name: 'Activity Brief',
    },
  ],
} satisfies WorkItemConfiguration

const reciprocalWorkItemRelationTypes = {
  parent: 'child',
  child: 'parent',
  blocks: 'blockedBy',
  blockedBy: 'blocks',
  related: 'related',
  duplicate: 'duplicate',
} as const satisfies Record<WorkItemRelationType, WorkItemRelationType>

/** Counts requests received by the API stub. */
type MockRequestCounts = {
  /** Number of team and project directory API requests. */
  projectDirectory: number
  /** Number of Issue API requests grouped by project. */
  projectIssues: Record<string, number>
  /**
   * Workspace 全体の Work Item 一覧 API request 数です。
   */
  workspaceWorkItems: number
  /**
   * Focus queue snapshot API request count.
   */
  focusReads: number
  /**
   * Focus snooze mutation API request count.
   */
  focusSnoozeUpdates: number
  /**
   * Focus watch mutation API request count.
   */
  focusWatchUpdates: number
  /**
   * Focus policy mutation API request count.
   */
  focusPolicyUpdates: number
  /**
   * Focus policy replacement inputs observed by the mock API.
   */
  focusPolicyInputs: unknown[]
  /**
   * 通知一覧 API の request 数です。
   */
  notificationReads: number
  /**
   * 通知状態 mutation API の request 数です。
   */
  notificationUpdates: number
  /**
   * 通知設定保存 API の request 数です。
   */
  notificationPreferenceUpdates: number
  /**
   * チーム作成 API の request 数です。
   */
  teamCreates: number
  /**
   * プロジェクト作成 API の request 数です。
   */
  projectCreates: number
  /**
   * チームアーカイブ API の request 数です。
   */
  teamArchives: number
  /**
   * プロジェクトアーカイブ API の request 数です。
   */
  projectArchives: number
  /**
   * プロジェクトメンバー一覧 API の request 数です。
   */
  projectMemberReads: number
  /**
   * Cognito user 一覧 API の request 数です。
   */
  projectUserReads: number
  /**
   * プロジェクトメンバー更新 API の request 数です。
   */
  projectMemberUpdates: number
  /**
   * プロジェクトメンバー削除 API の request 数です。
   */
  projectMemberRemoves: number
  /**
   * チーム Issue 一覧 API の request 数です。
   */
  issueReads: number
  /**
   * チーム Issue 作成 API の request 数です。
   */
  issueCreates: number
  /** Idempotency keys observed by the task create API stub. */
  issueCreateIdempotencyKeys: string[]
  /**
   * チーム Issue 更新 API の request 数です。
   */
  issueUpdates: number
  /**
   * Work Item schedule preview API の request 数です。
   */
  schedulePreviews: number
  /**
   * Work Item schedule confirm API の request 数です。
   */
  scheduleConfirms: number
  /**
   * チーム Issue コメント API の request 数です。
   */
  issueComments: number
  /**
   * タスク作成 API の request 数です。
   */
  taskCreates: number
  /**
   * タスク状態更新 API の request 数です。
   */
  taskStatusUpdates: number
  /**
   * Work Item configuration 取得 API の request 数です。
   */
  workItemConfigurationReads: number
  /**
   * Work Item configuration 保存 API の request 数です。
   */
  workItemConfigurationWrites: number
  /**
   * Work Item relation 作成 API の request 数です。
   */
  workItemRelationCreates: number
  /**
   * Work Item relation 削除 API の request 数です。
   */
  workItemRelationDeletes: number
}

const mockRequestCountsByPage = new WeakMap<Page, MockRequestCounts>()

/**
 * 認証済みユーザー API を指定したユーザーへ差し替えます。
 *
 * @param page - API route を差し替える Playwright page です。
 * @param username - username と email に使う識別子です。
 * @param name - 画面に表示するユーザー名です。
 * @param workspaceId - ユーザーの Workspace ID です。
 */
async function mockCurrentUser(
  page: Page,
  username: string,
  name: string,
  workspaceId?: string,
) {
  await page.unroute('**/api/auth/me')
  await page.route('**/api/auth/me', async (route) => {
    await route.fulfill({
      json: {
        username,
        attributes: {
          'custom:workspace_id': workspaceId,
          email: username,
          name,
        },
        groups: ['mukuroji-system-admins'],
        isSystemAdmin: true,
        workspaceRole: 'owner',
        workspaceMemberStatus: 'active',
      },
    })
  })
}

/**
 * 認証済みタスク画面 mock の追加設定です。
 */
type MockAuthenticatedTaskPageOptions = {
  /** Session written to storage instead of the fixture session. */
  authSession?: typeof authSession
  /** Optional GET detail responses used to exercise selected Work Item reconciliation boundaries. */
  issueDetailOverrides?: Partial<Record<string, {
    /** HTTP status returned instead of the canonical detail response. */
    status?: number
    /** Whether the status override should be consumed after one detail request. */
    statusOnce?: boolean
    /** Canonical detail returned when the Issue is intentionally absent from list fixtures. */
    issue?: TeamIssue
    /** Canonical fields overlaid on the detail issue before it is returned. */
    issuePatch?: Partial<TeamIssue>
    /** Explicitly enables a mutable override after the test reaches its retry boundary. */
    enabled?: boolean
  }>>
  /**
   * `/api/auth/me` が返す現在ユーザーの上書きです。
   */
  currentUser?: {
    /** Cognito username と project member key です。 */
    username: string
    /** 画面に表示するユーザー名です。 */
    name: string
    /** Workspace 全体を管理できる system admin かどうかです。 */
    isSystemAdmin: boolean
    /** Workspace 内の content mutation を制御する role です。 */
    workspaceRole: 'guest' | 'member' | 'admin' | 'owner'
  }
  /**
   * Team ID ごとに Sidebar の初期展開状態を上書きする値です。
   */
  teamExpandedById?: Partial<Record<string, boolean>>
  /**
   * Team と Project ID ごとに directory 表示名を上書きする値です。
   */
  projectNamesByTeam?: Partial<Record<string, Partial<Record<string, string>>>>
  /**
   * Project ごとの role 判定に使う member 一覧の上書きです。
   */
  projectMembersByProject?: Partial<Record<string, readonly ProjectMember[]>>
  /**
   * チーム Issue API が初期状態として返す保存済み Issue 一覧です。
   */
  teamIssuesByTeam?: Partial<Record<string, TeamIssue[]>>
  /**
   * 初回更新を revision conflict にする `teamId\0issueId` key の一覧です。
   */
  revisionConflictIssueKeys?: readonly string[]
  /**
   * Schedule preview を permission error にする `teamId\0issueId` key の一覧です。
   */
  forbiddenSchedulePreviewIssueKeys?: readonly string[]
  /** One-based Focus snooze request numbers that should fail without mutating state. */
  failedFocusSnoozeRequestNumbers?: readonly number[]
  /**
   * Planning snapshot と schedule preview に使う canonical dependency 一覧です。
   */
  workItemScheduleDependencies?: readonly WorkItemScheduleDependency[]
  /**
   * Planning snapshot と schedule preview に表示する blocking conflict 一覧です。
   */
  workItemScheduleDependencyConflicts?: readonly WorkItemScheduleDependencyConflict[]
  /** Number of initial Planning snapshot requests that should fail before retry succeeds. */
  planningFailureCount?: number
  /** Number of Project Work Item GET requests to fail after schedule confirmation commits. */
  postConfirmProjectIssueFailureCount?: number
  /** Number of Project Work Item GET requests to fail after a task create commits. */
  postCreateProjectIssueFailureCount?: number
  /** Number of successful Project Work Item GET responses that omit newly created items. */
  postCreateProjectIssueStaleResponseCount?: number
  /** HTTP status returned by the post-create Project Work Item GET failure. */
  postCreateProjectIssueFailureStatus?: number
  /** Stable error code returned by the post-create Project Work Item GET failure. */
  postCreateProjectIssueFailureCode?: string
  /** Number of create requests that should fail before a retry succeeds. */
  createIssueFailureCount?: number
  /**
   * Notification API が初期状態として返す recipient 通知です。
   */
  notifications?: InboxNotification[]
  /**
   * Notification preferences API が初期状態として返す設定です。
   */
  notificationPreferences?: NotificationPreferences
  /**
   * Workspace scope で取得・保存する Work Item configuration です。
   */
  workspaceWorkItemConfiguration?: WorkItemConfiguration
  /**
   * Team scope の override として取得・保存する configuration です。
   */
  teamWorkItemConfigurations?: Partial<Record<string, WorkItemConfiguration>>
  /**
   * Work Item configuration 取得を 500 にする Team ID です。
   */
  failedWorkItemConfigurationTeamIds?: readonly string[]
  /**
   * `teamId\0issueId` ごとの初期 Work Item relation です。
   */
  workItemRelationsByIssue?: Partial<Record<string, readonly WorkItemRelation[]>>
  /**
   * Focus API snapshot used by Workspace queue and attention previews.
   */
  focusQueue?: FocusQueueResponse
}

/**
 * 認証済みタスク画面を開くため、localStorage に session を注入し、
 * `/api/auth/me` と canonical Work Item API を stub します。
 */
/** Requests a mocked Document create received, and how many pages it stored. */
type LostDocumentCreates = {
  /** Idempotency-Key of each create request. */
  keys: (string | null)[]
  /** Body of each create request. */
  bodies: (string | null)[]
  /** Pages stored; a same-key retry returns the stored page instead of storing another. */
  stored: number
}

/**
 * Mocks a Document create whose first response is lost after the page was stored, as the server
 * would: a retry with the same key and body gets the stored page, and any other create is refused.
 *
 * @param page - Playwright page.
 * @param loss - Whether the first response is cut off or arrives unreadable.
 * @returns The requests received, filled in as they arrive.
 */
async function mockLostDocumentCreate(page: Page, loss: 'lost' | 'unreadable'): Promise<LostDocumentCreates> {
  const creates: LostDocumentCreates = { keys: [], bodies: [], stored: 0 }
  const storedPage = {
    ...documentRecordFixture,
    id: 'doc-created-1',
    title: '無題のページ',
    scope: { type: 'project', projectId: 'refero' },
  }
  // The editor's own reads of the stored page, so it opens as it would against the server.
  const documentPath = '/api/documents/doc-created-1'
  await page.route((url) => url.pathname === `${documentPath}/versions`, (route) => route.fulfill({ json: { versions: [] } }))
  await page.route((url) => url.pathname === `${documentPath}/comments`, (route) => route.fulfill({ json: { comments: [] } }))
  await page.route((url) => url.pathname === `${documentPath}/shares`, (route) =>
    route.fulfill({ json: { memberShares: [], publicShares: [] } }))
  await page.route((url) => url.pathname.startsWith(`${documentPath}/presence`), (route) =>
    route.fulfill({ json: { presences: [] } }))
  await page.route((url) => url.pathname === `${documentPath}/recent`, (route) => route.fulfill({ status: 204 }))
  await page.route((url) => url.pathname === `${documentPath}/realtime/tickets`, (route) =>
    route.fulfill({ status: 503, json: { code: 'RealtimeUnavailable', message: 'Unavailable.' } }))
  await page.route((url) => url.pathname === '/api/documents/recent', (route) => route.fulfill({ json: { documents: [] } }))
  await page.route(
    (url) => url.pathname === '/api/documents' && !url.searchParams.has('projectId'),
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      const archived = new URL(route.request().url()).searchParams.get('archived') === 'true'
      await route.fulfill({ json: { nodes: creates.stored > 0 && !archived ? [storedPage] : [] } })
    },
  )
  await page.route(/.*\/api\/documents\/doc-created-1$/, async (route) => {
    if (creates.stored === 0) {
      await route.fulfill({ status: 404, json: { code: 'DocumentNotFound' } })
      return
    }
    await route.fulfill({ json: { document: storedPage } })
  })
  await page.route(/.*\/api\/documents$/, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }
    const key = await route.request().headerValue('idempotency-key')
    const body = route.request().postData()
    creates.keys.push(key)
    creates.bodies.push(body)
    if (creates.keys.length === 1) {
      creates.stored += 1
      if (loss === 'lost') await route.abort('connectionreset')
      else await route.fulfill({ status: 201, contentType: 'application/json', body: '{"document":' })
      return
    }
    if (key !== creates.keys[0] || body !== creates.bodies[0]) {
      await route.fulfill({ status: 409, json: { code: 'IdempotencyConflict' } })
      return
    }
    await route.fulfill({ status: 201, json: { document: storedPage } })
  })
  return creates
}

/** Requests a mocked Work Item create received, and the Work Item it stored. */
type LostWorkItemCreates = {
  /** Idempotency-Key of each create request. */
  keys: (string | null)[]
  /** Body of each create request. */
  bodies: (string | null)[]
  /** Project the first create named, which the stored Work Item belongs to. */
  projectIds: (string | undefined)[]
  /** Work Items stored; a same-key retry returns the stored Work Item instead of storing another. */
  stored: number
  /** Short ID of the Work Item the first create stored. */
  storedId: string
}

/**
 * Tells whether a value is a local `YYYY-MM-DD` date.
 *
 * @param value - Value to check.
 * @returns Whether the value is such a date.
 */
function isLocalDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)
}

/**
 * Reads the schedule of a Work Item create the way the API requires it: complete, with its
 * calendar policy and the dates its mode needs.
 *
 * @param value - The `schedule` field of the request.
 * @returns The schedule, or `undefined` when it is missing or incomplete.
 */
function readCreateSchedule(value: unknown): WorkItemSchedule | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const schedule: Record<string, unknown> = { ...value }
  const policy: unknown = schedule.calendarPolicy
  if (typeof policy !== 'object' || policy === null) return undefined
  const { timeZone, workingWeekdays, holidays }: Record<string, unknown> = { ...policy }
  if (
    typeof timeZone !== 'string' ||
    !Array.isArray(workingWeekdays) || !workingWeekdays.every(isWorkspaceCalendarWeekday) ||
    !Array.isArray(holidays) || !holidays.every(isLocalDate)
  ) {
    return undefined
  }
  const calendarPolicy: WorkItemScheduleCalendarPolicy = { timeZone, workingWeekdays, holidays }
  const { mode, dueDate, startDate, endDate, durationDays } = schedule
  if (mode === 'unscheduled') return { mode, calendarPolicy }
  if (mode === 'due-date') return isLocalDate(dueDate) ? { mode, calendarPolicy, dueDate } : undefined
  if (!isLocalDate(startDate) || !isLocalDate(endDate)) return undefined
  if (mode === 'milestone') return durationDays === 0 ? { mode, calendarPolicy, startDate, endDate, durationDays } : undefined
  if (mode === 'date-range' && typeof durationDays === 'number' && durationDays > 0) {
    return { mode, calendarPolicy, startDate, endDate, durationDays }
  }
  return undefined
}

/** Creation of the `wireframe` Work Item, which has no key, as the mocked AI cost limit is read for it and a save sends it back. */
const agentCostLimitGeneration = { createdAt: '2026-06-01T00:00:00.000Z' }

/** One Work Item's AI cost limit as {@link mockAgentCostLimit} holds it; a test changes it to act for someone else. */
type AgentCostLimitMock = {
  /** Creation of the Work Item that holds the ID now. */
  workItemGeneration: UpdateWorkItemAgentCostLimitRequest['expectedWorkItemGeneration']
  /** Revision of the limit. */
  revision: number
  /** The Work Item's own limit in micro USD, if any. */
  ownLimitMicroUsd?: number
  /** The Team's limit in micro USD, if any. */
  teamLimitMicroUsd?: number
  /** Drops the answer to the next save, `before` it commits or `after`. */
  loseNextSave?: 'before' | 'after'
  /** Refusal of every save, and unless it is a `400` of every read, made before a save's key is looked up. */
  refusal?: {
    /** HTTP status. */
    status: number
    /** Response body. */
    json: {
      /** Error code. */
      code: string
      /** Error message. */
      message: string
    }
  }
  /** Saves received, in order. */
  readonly saves: {
    /** Request body. */
    body: unknown
    /** Idempotency-Key header. */
    key: string | undefined
  }[]
}

/**
 * Mocks a Work Item's AI cost limit for a manager as the server keeps it: a save commits only at the
 * revision and Work Item it was started from, and the same key and body again commit nothing and are
 * answered with the current state, or with the save alone once its Work Item was replaced (ADR 0149).
 *
 * @param page - Test page.
 * @param initial - Values that differ from a Work Item at revision 0 that follows a Team limit of $20.
 * @returns The limit the mock holds.
 */
async function mockAgentCostLimit(page: Page, initial: Partial<AgentCostLimitMock> = {}): Promise<AgentCostLimitMock> {
  const mock: AgentCostLimitMock = {
    workItemGeneration: agentCostLimitGeneration, revision: 0, teamLimitMicroUsd: 20_000_000, saves: [], ...initial,
  }
  const committed = new Map<string, string>()
  await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
    const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
    const id = decodeURIComponent(workItemId)
    if (route.request().method() === 'PUT') {
      const body: UpdateWorkItemAgentCostLimitRequest = route.request().postDataJSON()
      const key = route.request().headers()['idempotency-key'] ?? ''
      mock.saves.push({ body, key })
      if (mock.refusal) {
        await route.fulfill(mock.refusal)
        return
      }
      const lost = mock.loseNextSave
      delete mock.loseNextSave
      if (lost === 'before') {
        await route.abort('connectionreset')
        return
      }
      // Like the server's `isSameWorkItemGeneration`, both halves must match.
      const sameWorkItem = body.expectedWorkItemGeneration.createdAt === mock.workItemGeneration.createdAt
        && body.expectedWorkItemGeneration.key === mock.workItemGeneration.key
      const replayed = committed.get(key) === JSON.stringify(body)
      if (!replayed) {
        if (committed.has(key) || !sameWorkItem || body.expectedRevision !== mock.revision) {
          await route.fulfill({ status: 409, json: { code: 'conflict', message: 'The limit changed.' } })
          return
        }
        committed.set(key, JSON.stringify(body))
        mock.revision += 1
        mock.ownLimitMicroUsd = body.limitMicroUsd ?? undefined
      }
      if (lost === 'after') {
        await route.abort('connectionreset')
        return
      }
      if (!sameWorkItem) {
        await route.fulfill({
          json: {
            workItemReplaced: true,
            workItemId: id,
            workItemGeneration: body.expectedWorkItemGeneration,
            revision: body.expectedRevision + 1,
            limitMicroUsd: body.limitMicroUsd,
          },
        })
        return
      }
    }
    const { ownLimitMicroUsd, refusal, revision, teamLimitMicroUsd } = mock
    // A `400` refuses the body of a save, which a read does not have.
    if (refusal && refusal.status !== 400) {
      await route.fulfill(refusal)
      return
    }
    await route.fulfill({
      json: {
        workItemId: id,
        workItemGeneration: mock.workItemGeneration,
        revision,
        limited: false,
        hasLimit: teamLimitMicroUsd !== undefined,
        canManage: true,
        amounts: {
          workItemLimitMicroUsd: ownLimitMicroUsd,
          ...(teamLimitMicroUsd === undefined
            ? {}
            : { teamLimitMicroUsd, effectiveLimitMicroUsd: ownLimitMicroUsd ?? teamLimitMicroUsd, spentMicroUsd: 18_750_000, spentIsLowerBound: false }),
        },
      },
    })
  })
  return mock
}

/**
 * Answers the Team and Project working calendar reads with Monday-to-Friday weeks.
 *
 * @param route - Intercepted calendar read.
 * @returns A promise that settles once the response is sent.
 */
async function fulfillWeekdayWorkCalendar(route: Route): Promise<void> {
  const policy = { workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], holidays: [], timeZone: 'Asia/Tokyo', calendarSource: 'shared' }
  await route.fulfill({
    json: {
      scope: { kind: 'project', teamId: 'core-team', projectId: 'refero' },
      changeAdjustment: 'keep-duration',
      resolvedPolicy: policy,
      inheritedPolicy: policy,
      canManage: false,
    },
  })
}

/**
 * Mocks a Work Item create whose first response is lost after the Work Item was stored, as the
 * server would: a retry with the same key and body gets the stored Work Item, and any other create
 * is refused.
 *
 * @param page - Playwright page.
 * @param loss - Whether the first response is cut off or arrives without a readable Work Item.
 * @param beforeReplay - Runs just before a same-key retry gets the stored Work Item back.
 * @returns The requests received and the stored Work Item, filled in as they arrive.
 */
async function mockLostWorkItemCreate(
  page: Page,
  loss: 'lost' | 'unreadable',
  beforeReplay: () => void = () => {},
): Promise<LostWorkItemCreates> {
  const creates: LostWorkItemCreates = { keys: [], bodies: [], projectIds: [], stored: 0, storedId: 'web-stored-item-1' }
  let storedIssue: TeamIssue | undefined
  await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }
    const key = await route.request().headerValue('idempotency-key')
    const body = route.request().postData()
    // Like the server, a due date of its own instead of the one the schedule gives is refused
    // before a stored create is looked up or anything is stored.
    const sent: unknown = route.request().postDataJSON()
    if (typeof sent === 'object' && sent !== null && 'dueDate' in sent) {
      await route.fulfill({ status: 400, json: { code: 'InvalidWorkItemSchedule', message: 'dueDate is derived from schedule.' } })
      return
    }
    creates.keys.push(key)
    creates.bodies.push(body)
    if (creates.keys.length === 1) {
      const input: {
        title?: string
        description?: string
        priority?: TeamIssue['priority']
        assignedProjectId?: string
        schedule?: unknown
      } = route.request().postDataJSON()
      // Like the server, a create without a complete schedule is refused before anything is
      // stored, and the stored Work Item keeps the schedule the create sent.
      const schedule = readCreateSchedule(input.schedule)
      if (!schedule) {
        await route.fulfill({ status: 400, json: { code: 'InvalidRequest', message: 'schedule is required.' } })
        return
      }
      // The server does not fill in a Project the request leaves out, so the stored Work Item
      // belongs only to the Project the create names.
      creates.projectIds.push(input.assignedProjectId)
      storedIssue = createStoredTeamIssue({
        id: creates.storedId,
        title: input.title ?? '',
        description: input.description,
        priority: input.priority ?? 'medium',
        assignedProjectId: input.assignedProjectId,
        schedule,
        dueDate: deriveWorkItemScheduleDueDate(schedule),
      })
      creates.stored += 1
      if (loss === 'lost') await route.abort('connectionreset')
      else await route.fulfill({ status: 201, json: {} })
      return
    }
    if (key !== creates.keys[0] || body !== creates.bodies[0] || !storedIssue) {
      await route.fulfill({ status: 409, json: { code: 'IdempotentWorkItemCreateConflict' } })
      return
    }
    beforeReplay()
    await route.fulfill({ status: 201, json: { issue: storedIssue } })
  })
  return creates
}

async function mockAuthenticatedTaskPage(
  page: Page,
  taskResponse = referoTaskFixtures,
  onTaskStatusUpdate?: (
    taskId: string,
    workflowStatusId: string,
  ) => Promise<'fail' | undefined> | 'fail' | undefined,
  options: MockAuthenticatedTaskPageOptions = {},
) {
  const requestCounts: MockRequestCounts = {
    projectDirectory: 0,
    projectIssues: {},
    workspaceWorkItems: 0,
    focusReads: 0,
    focusSnoozeUpdates: 0,
    focusWatchUpdates: 0,
    focusPolicyUpdates: 0,
    focusPolicyInputs: [],
    notificationReads: 0,
    notificationUpdates: 0,
    notificationPreferenceUpdates: 0,
    teamCreates: 0,
    projectCreates: 0,
    teamArchives: 0,
    projectArchives: 0,
    projectMemberReads: 0,
    projectUserReads: 0,
    projectMemberUpdates: 0,
    projectMemberRemoves: 0,
    issueReads: 0,
    issueCreates: 0,
    issueCreateIdempotencyKeys: [],
    issueUpdates: 0,
    schedulePreviews: 0,
    scheduleConfirms: 0,
    issueComments: 0,
    taskCreates: 0,
    taskStatusUpdates: 0,
    workItemConfigurationReads: 0,
    workItemConfigurationWrites: 0,
    workItemRelationCreates: 0,
    workItemRelationDeletes: 0,
  }
  const projectDirectory: ProjectDirectoryTeam[] = projectDirectoryFixtures.map((team) => ({
    ...team,
    expanded: options.teamExpandedById?.[team.id] ?? team.expanded,
    projects: team.projects.map((project) => ({ ...project })),
  }))
  let projectQuickAccess: ProjectQuickAccessPreferences = {
    items: [
      { projectId: 'refero', teamId: 'core-team' },
      { projectId: 'product-roadmap', teamId: 'core-team' },
      { projectId: 'shared-launch', teamId: 'core-team' },
      { projectId: 'brand-refresh', teamId: 'design-team' },
      { projectId: 'shared-launch', teamId: 'design-team' },
    ],
    revision: 1,
  }
  for (const [teamId, projectNames] of Object.entries(options.projectNamesByTeam ?? {})) {
    const team = projectDirectory.find((candidate) => candidate.id === teamId)

    if (!team || !projectNames) {
      continue
    }

    team.projects = team.projects.map((project) => ({
      ...project,
      name: projectNames[project.id] ?? project.name,
    }))
  }
  const taskResponsesByProject: Record<string, CanonicalWorkItem[]> = {
    refero: taskResponse.map((task) => ({ ...task })),
    'product-roadmap': [],
    'brand-refresh': [],
    'shared-launch': [],
  }
  const teamIssuesByTeam: Record<string, TeamIssue[]> = {
    'core-team': [...(options.teamIssuesByTeam?.['core-team'] ?? [])],
    'design-team': [...(options.teamIssuesByTeam?.['design-team'] ?? [])],
  }
  const issueDetailOverrides = options.issueDetailOverrides ?? {}
  const consumedDetailStatusOverrides = new Set<string>()
  const pendingRevisionConflictIssueKeys = new Set(options.revisionConflictIssueKeys ?? [])
  const forbiddenSchedulePreviewIssueKeys = new Set(
    options.forbiddenSchedulePreviewIssueKeys ?? [],
  )
  const failedFocusSnoozeRequestNumbers = new Set(
    options.failedFocusSnoozeRequestNumbers ?? [],
  )
  const workItemScheduleDependencies = structuredClone([
    ...(options.workItemScheduleDependencies ?? []),
  ])
  const workItemScheduleDependencyConflicts = structuredClone([
    ...(options.workItemScheduleDependencyConflicts ?? []),
  ])
  const currentUser = options.currentUser ?? {
    username: 'demo@example.com',
    name: 'Demo User',
    isSystemAdmin: true,
    workspaceRole: 'owner' as const,
  }
  const planningRevision = 1
  let remainingPlanningFailures = Math.max(0, options.planningFailureCount ?? 0)
  let remainingPostConfirmProjectIssueFailures = Math.max(
    0,
    options.postConfirmProjectIssueFailureCount ?? 0,
  )
  let remainingCreateIssueFailures = Math.max(0, options.createIssueFailureCount ?? 0)
  let remainingPostCreateProjectIssueFailures = Math.max(
    0,
    options.postCreateProjectIssueFailureCount ?? 0,
  )
  let remainingPostCreateProjectIssueStaleResponses = Math.max(
    0,
    options.postCreateProjectIssueStaleResponseCount ?? 0,
  )
  let committedIssueCreates = 0
  const committedIssueIds = new Set<string>()
  const failedWorkItemConfigurationTeamIds = new Set(
    options.failedWorkItemConfigurationTeamIds ?? [],
  )
  const issueCommentsByIssue: Record<string, TeamIssueComment[]> = {}
  const issueActivityByIssue: Record<string, TeamIssueActivity[]> = {}
  let notifications = (options.notifications ?? createDefaultNotifications()).map((notification) => ({
    ...notification,
    reasons: [...notification.reasons],
  }))
  let focusQueue = structuredClone(options.focusQueue ?? focusQueueResponseFixture)
  const previousFocusSections = new Map<string, FocusQueueSection>()
  let notificationPreferences = cloneNotificationPreferences(
    options.notificationPreferences ?? createDefaultNotificationPreferences(),
  )
  let workspaceWorkItemConfiguration = structuredClone(
    options.workspaceWorkItemConfiguration ?? defaultWorkItemConfiguration,
  )
  const teamWorkItemConfigurations: Partial<Record<string, WorkItemConfiguration>> =
    Object.fromEntries(
      Object.entries(options.teamWorkItemConfigurations ?? {}).map(([teamId, configuration]) => [
        teamId,
        structuredClone(configuration),
      ]),
    )
  const workItemRelationsByIssue: Record<string, WorkItemRelation[]> = Object.fromEntries(
    Object.entries(options.workItemRelationsByIssue ?? {}).map(([issueKey, relations]) => [
      issueKey,
      structuredClone([...(relations ?? [])]),
    ]),
  )
  const relationGraphRevisionByTeam: Record<string, number> = {
    'core-team': 1,
    'design-team': 1,
  }
  const projectMembersByProject: Record<string, ProjectMember[]> = {
    refero: [
      {
        id: 'demo@example.com',
        email: 'demo@example.com',
        name: 'Demo User',
        role: 'manager',
        updatedAt: '2026-06-08T00:00:00.000Z',
        workspaceStatus: 'active',
      },
      {
        id: 'sato@example.com',
        email: 'sato@example.com',
        name: '佐藤 花子',
        role: 'member',
        updatedAt: '2026-06-08T00:00:00.000Z',
        workspaceStatus: 'active',
      },
      {
        id: 'inactive@example.com',
        email: 'inactive@example.com',
        enabled: false,
        name: 'Inactive User',
        role: 'member',
        updatedAt: '2026-07-11T00:00:00.000Z',
        workspaceStatus: 'deactivated',
      },
    ],
    'product-roadmap': [
      {
        id: 'demo@example.com',
        email: 'demo@example.com',
        name: 'Demo User',
        role: 'manager',
        updatedAt: '2026-06-08T00:00:00.000Z',
        workspaceStatus: 'active',
      },
      {
        id: 'viewer2@example.com',
        email: 'viewer2@example.com',
        name: 'Viewer Two',
        role: 'viewer',
        updatedAt: '2026-06-08T00:00:00.000Z',
        workspaceStatus: 'active',
      },
    ],
  }
  for (const [projectId, members] of Object.entries(options.projectMembersByProject ?? {})) {
    if (members) {
      projectMembersByProject[projectId] = structuredClone([...members])
    }
  }
  const projectUsers: ProjectUser[] = [
    {
      id: 'demo@example.com',
      username: 'demo@example.com',
      email: 'demo@example.com',
      name: 'Demo User',
      enabled: true,
      status: 'CONFIRMED',
      workspaceStatus: 'active',
    },
    {
      id: 'sato@example.com',
      username: 'sato@example.com',
      email: 'sato@example.com',
      name: '佐藤 花子',
      enabled: true,
      status: 'CONFIRMED',
      workspaceStatus: 'active',
    },
    {
      id: 'viewer2@example.com',
      username: 'viewer2@example.com',
      email: 'viewer2@example.com',
      name: 'Viewer Two',
      enabled: true,
      status: 'CONFIRMED',
      workspaceStatus: 'active',
    },
    {
      id: 'inactive@example.com',
      username: 'inactive@example.com',
      email: 'inactive@example.com',
      name: 'Inactive User',
      enabled: false,
      status: 'CONFIRMED',
      workspaceStatus: 'deactivated',
    },
  ]
  const workspaceAccess = {
    capabilities: {
      canInvite: true,
      canManageAdmins: true,
      canManageMembers: true,
    },
    currentMember: {
      createdAt: '2026-07-01T00:00:00.000Z',
      email: 'demo@example.com',
      id: 'workspace-member-demo',
      memberKey: 'demo@example.com',
      name: 'Demo User',
      role: 'owner',
      status: 'active',
      updatedAt: '2026-07-11T00:00:00.000Z',
      version: 4,
    },
    invitations: [
      {
        createdAt: '2026-07-11T01:00:00.000Z',
        deliveryStatus: 'failed',
        email: 'failed@example.com',
        expiresAt: '2026-07-18T01:00:00.000Z',
        failureMessage: 'Delivery failed.',
        id: 'invitation-failed',
        identityOwnership: 'workspace-created',
        role: 'member',
        status: 'delivery-failed',
        updatedAt: '2026-07-11T01:01:00.000Z',
        version: 2,
      },
      {
        createdAt: '2026-07-01T01:00:00.000Z',
        deliveryStatus: 'sent',
        email: 'expired@example.com',
        expiresAt: '2026-07-08T01:00:00.000Z',
        id: 'invitation-expired',
        identityOwnership: 'ambiguous',
        lastSentAt: '2026-07-01T01:01:00.000Z',
        role: 'guest',
        status: 'expired',
        updatedAt: '2026-07-08T01:00:00.000Z',
        version: 3,
      },
    ],
    members: [
      {
        createdAt: '2026-07-01T00:00:00.000Z',
        email: 'demo@example.com',
        id: 'workspace-member-demo',
        lastSignedInAt: '2026-07-10T09:00:00.000Z',
        memberKey: 'demo@example.com',
        name: 'Demo User',
        role: 'owner',
        status: 'active',
        updatedAt: '2026-07-11T00:00:00.000Z',
        version: 4,
      },
      {
        createdAt: '2026-07-02T00:00:00.000Z',
        email: 'sato@example.com',
        id: 'workspace-member-sato',
        memberKey: 'sato@example.com',
        name: '佐藤 花子',
        role: 'member',
        status: 'active',
        updatedAt: '2026-07-10T00:00:00.000Z',
        version: 2,
      },
    ],
  } satisfies WorkspaceAccess

  mockRequestCountsByPage.set(page, requestCounts)

  await page.addInitScript((session) => {
    window.localStorage.setItem('mukuroji.locale', 'ja')
    window.localStorage.setItem('mukuroji.auth', JSON.stringify(session))
  }, options.authSession ?? authSession)

  // A Project's pages are listed empty unless a test answers them, and this viewer may create
  // pages there, as a Project member may.
  await page.route(
    (url) => url.pathname === '/api/documents' && url.searchParams.get('scope') === 'project',
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({ json: { nodes: [], canCreate: true } })
    },
  )
  await page.route('**/api/auth/me', async (route) => {
    await route.fulfill({
      json: {
        username: currentUser.username,
        attributes: {
          'custom:workspace_id': 'workspace-demo',
          email: currentUser.username,
          name: currentUser.name,
        },
        groups: currentUser.isSystemAdmin ? ['mukuroji-system-admins'] : [],
        isSystemAdmin: currentUser.isSystemAdmin,
        // The default deploy has no Software factory; these tests cover a deployment that serves it.
        softwareFactoryEnabled: true,
        workspaceMemberStatus: 'active',
        workspaceRole: currentUser.workspaceRole,
      },
    })
  })

  await page.route('**/api/workspace/access', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    await route.fulfill({ json: workspaceAccess })
  })

  await page.route('**/api/auth/account-security', async (route) => {
    await route.fulfill({
      json: { mfaRequiredByPolicy: false, passwordManaged: true, softwareTokenMfaEnabled: false },
    })
  })

  await page.route('**/api/workspace/members/sign-in-security', async (route) => {
    await route.fulfill({
      json: {
        members: workspaceAccess.members.map((member) => ({
          memberKey: member.memberKey,
          mfa: member.role === 'owner' ? 'enrolled' : 'not-enrolled',
          passwordReset: 'available',
        })),
      },
    })
  })

  await page.route('**/api/projects/quick-access', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    expect(route.request().method()).toBe('GET')
    await route.fulfill({ json: projectQuickAccess })
  })

  await page.route(/.*\/api\/task-views(?:\?.*)?$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    expect(route.request().method()).toBe('GET')
    await route.fulfill({
      json: {
        capabilities: {
          canManageSharedViews: true,
          canSetTeamDefault: true,
          canSetProjectDefault: false,
          canWrite: true,
          writableProjectScopes: projectDirectory.flatMap((team) => team.projects.map((project) => ({
            projectId: project.id,
            teamId: team.id,
          }))),
          writableTeamIds: projectDirectory.map((team) => team.id),
        },
        views: [],
      },
    })
  })

  await page.route('**/api/work-item-configuration', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    if (route.request().method() === 'GET') {
      requestCounts.workItemConfigurationReads += 1
      await route.fulfill({
        json: {
          configuration: structuredClone(workspaceWorkItemConfiguration),
        },
      })
      return
    }

    if (route.request().method() === 'PUT') {
      requestCounts.workItemConfigurationWrites += 1
      const body = route.request().postDataJSON() as WorkItemConfiguration

      workspaceWorkItemConfiguration = {
        ...structuredClone(body),
        scopeType: 'workspace',
        scopeId: workspaceWorkItemConfiguration.scopeId,
        revision: body.revision + 1,
        updatedAt: '2026-07-12T12:00:00.000Z',
      }
      await route.fulfill({
        json: {
          configuration: structuredClone(workspaceWorkItemConfiguration),
        },
      })
      return
    }

    await route.fallback()
  })

  await page.route(/.*\/api\/teams\/[^/]+\/work-item-configuration$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const teamId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] ?? '')
    const teamConfiguration = teamWorkItemConfigurations[teamId]

    if (route.request().method() === 'GET') {
      requestCounts.workItemConfigurationReads += 1
      if (failedWorkItemConfigurationTeamIds.has(teamId)) {
        await route.fulfill({ json: { message: 'configuration unavailable' }, status: 500 })
        return
      }
      await route.fulfill({
        json: teamConfiguration
          ? { configuration: structuredClone(teamConfiguration), canManage: true }
          : {
              configuration: structuredClone(workspaceWorkItemConfiguration),
              inheritedFrom: 'workspace',
              canManage: true,
            },
      })
      return
    }

    if (route.request().method() === 'PUT') {
      requestCounts.workItemConfigurationWrites += 1
      const body = route.request().postDataJSON() as WorkItemConfiguration
      const savedConfiguration = {
        ...structuredClone(body),
        scopeType: 'team',
        scopeId: teamId,
        revision: body.revision + 1,
        updatedAt: '2026-07-12T12:00:00.000Z',
      } satisfies WorkItemConfiguration

      teamWorkItemConfigurations[teamId] = savedConfiguration
      await route.fulfill({
        json: {
          configuration: structuredClone(savedConfiguration),
          canManage: true,
        },
      })
      return
    }

    await route.fallback()
  })

  await page.route('**/api/teams/projects**', async (route) => {
    requestCounts.projectDirectory += 1

    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    await route.fulfill({
      json: {
        teams: projectDirectory,
      },
    })
  })

  // The Project list reads each Team's portfolio; every directory Project is listed with empty metrics.
  await page.route(/.*\/api\/teams\/[^/]+\/portfolio(?:\?.*)?$/, async (route) => {
    const teamId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] ?? '')
    const team = projectDirectory.find((candidate) => candidate.id === teamId)

    await route.fulfill({
      json: {
        schemaVersion: 1,
        teamId,
        generatedAt: '2026-06-08T00:00:00.000Z',
        timeZone: 'Asia/Tokyo',
        projects: (team?.projects ?? []).map((project) => ({
          projectId: project.id,
          workItems: { total: 0, open: 0, completed: 0, overdueOpen: 0 },
          effort: { estimatedCount: 0, plannedMinutes: 0, remainingMinutes: 0 },
          schedule: { hasBaseline: false, delayedOpenCount: 0 },
          raid: { openRisks: 0, openIssues: 0, openChangeRequests: 0 },
          costHidden: false,
        })),
        hiddenProjectCount: 0,
        costHiddenProjectCount: 0,
        viewer: { canCaptureSnapshot: false },
      },
    })
  })

  await page.route('**/api/teams', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }

    requestCounts.teamCreates += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const body = route.request().postDataJSON() as { name?: string }
    const name = body.name ?? '新規チーム'
    const team = {
      id: 'new-team',
      name,
      expanded: true,
      projects: [],
    }

    projectDirectory.push(team)

    await route.fulfill({
      status: 201,
      json: {
        team,
      },
    })
  })

  await page.route('**/api/teams/core-team/projects', async (route) => {
    requestCounts.projectCreates += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const body = route.request().postDataJSON() as { name?: string; tone?: string }
    const name = body.name ?? '新規プロジェクト'
    const project = {
      id: 'new-project',
      name,
      tone: 'green' as const,
    }

    projectDirectory[0]?.projects.push(project)
    taskResponsesByProject[project.id] = []
    projectMembersByProject[project.id] = [
      {
        id: 'demo@example.com',
        email: 'demo@example.com',
        name: 'Demo User',
        role: 'manager',
        updatedAt: '2026-06-08T00:00:00.000Z',
        workspaceStatus: 'active',
      },
    ]

    await route.fulfill({
      status: 201,
      json: {
        project,
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/archive$/, async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback()
      return
    }

    requestCounts.teamArchives += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const teamId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] ?? '')
    const teamIndex = projectDirectory.findIndex((team) => team.id === teamId)

    if (teamIndex >= 0) {
      projectDirectory.splice(teamIndex, 1)
      projectQuickAccess = {
        items: projectQuickAccess.items.filter((item) => item.teamId !== teamId),
        revision: projectQuickAccess.revision + 1,
      }
    }

    await route.fulfill({
      json: {
        teamId,
        archivedAt: '2026-06-06T00:00:00.000Z',
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/projects\/[^/]+\/archive$/, async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback()
      return
    }

    requestCounts.projectArchives += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const projectId = decodeURIComponent(pathSegments[5] ?? '')
    const team = projectDirectory.find((candidate) => candidate.id === teamId)

    if (team) {
      team.projects = team.projects.filter((project) => project.id !== projectId)
      projectQuickAccess = {
        items: projectQuickAccess.items.filter((item) =>
          item.teamId !== teamId || item.projectId !== projectId,
        ),
        revision: projectQuickAccess.revision + 1,
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 150))

    await route.fulfill({
      json: {
        teamId,
        projectId,
        archivedAt: '2026-06-06T00:00:00.000Z',
      },
    })
  })

  await page.route(/.*\/api\/projects\/[^/]+\/issues(?:\?.*)?$/, async (route) => {
    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const projectId = decodeURIComponent(pathSegments[3] ?? '')
    recordProjectIssueRequest(requestCounts, projectId)

    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    if (requestCounts.scheduleConfirms > 0 && remainingPostConfirmProjectIssueFailures > 0) {
      remainingPostConfirmProjectIssueFailures -= 1
      await route.fulfill({
        json: {
          code: 'ProjectIssuesUnavailable',
          message: 'issues.error.loading',
        },
        status: 503,
      })
      return
    }

    if (committedIssueCreates > 0 && remainingPostCreateProjectIssueFailures > 0) {
      remainingPostCreateProjectIssueFailures -= 1
      await route.fulfill({
        json: {
          code: options.postCreateProjectIssueFailureCode ?? 'ProjectIssuesUnavailable',
          message: options.postCreateProjectIssueFailureStatus === 401
            ? 'Unauthorized'
            : 'issues.error.loading',
        },
        status: options.postCreateProjectIssueFailureStatus ?? 503,
      })
      return
    }

    const omitCommittedCreates = committedIssueCreates > 0 &&
      remainingPostCreateProjectIssueStaleResponses > 0
    if (omitCommittedCreates) {
      remainingPostCreateProjectIssueStaleResponses -= 1
    }
    const projectIssues = taskResponsesByProject[projectId] ?? []
    const assignedIssues = Object.values(teamIssuesByTeam)
      .flat()
      .filter((issue) => issue.assignedProjectId === projectId)
      .filter((issue) => !omitCommittedCreates || !committedIssueIds.has(issue.id))

    await route.fulfill({
      json: {
        projectId,
        ...createMockWorkItemListPage(route.request().url(), [...projectIssues, ...assignedIssues]),
      },
    })
  })

  await page.route('**/api/work-items**', async (route) => {
    if (new URL(route.request().url()).pathname.endsWith('/work-items/key-prefixes')) {
      const keys = [...Object.values(taskResponsesByProject).flat(), ...Object.values(teamIssuesByTeam).flat()]
        .map((issue) => issue.key)
        .filter((key): key is string => typeof key === 'string')
      await route.fulfill({ json: { prefixes: [...new Set(keys.map((key) => key.replace(/-\d+$/u, '')))].sort() } })
      return
    }
    requestCounts.workspaceWorkItems += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const projectWorkItems = Object.values(taskResponsesByProject).flat()
    const workItems = [...projectWorkItems, ...Object.values(teamIssuesByTeam).flat()]

    if (new URL(route.request().url()).pathname.endsWith('/work-items/summary')) {
      await route.fulfill({
        json: createMockWorkItemSummary(workItems),
      })
      return
    }

    await route.fulfill({
      json: {
        workItems,
      },
    })
  })

  // The Project overview reads its Team with `?teamId=`.
  await page.route(/.*\/api\/planning(?:\?.*)?$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    expect(route.request().method()).toBe('GET')

    if (remainingPlanningFailures > 0) {
      remainingPlanningFailures -= 1
      await route.fulfill({
        json: {
          code: 'PlanningUnavailable',
          message: 'Planning dependency data is temporarily unavailable.',
        },
        status: 503,
      })
      return
    }

    const query = new URL(route.request().url()).searchParams
    const teamId = query.get('teamId')
    const projectId = query.get('projectId')
    await route.fulfill({
      json: {
        ...createMockPlanningSnapshot(
          taskResponsesByProject,
          teamIssuesByTeam,
          workItemScheduleDependencies,
          workItemScheduleDependencyConflicts,
          planningRevision,
        ),
        ...(teamId === null
          ? {}
          : {
              readScope: projectId === null
                ? { type: 'team', teamId }
                : { type: 'project', teamId, projectId },
            }),
      },
    })
  })

  await page.route(/.*\/api\/focus(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }

    requestCounts.focusReads += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    await route.fulfill({ json: focusQueue })
  })

  await page.route(
    /.*\/api\/focus\/items\/[^/]+\/[^/]+\/snooze(?:\?.*)?$/,
    async (route) => {
      if (route.request().method() !== 'PUT') {
        await route.fallback()
        return
      }

      requestCounts.focusSnoozeUpdates += 1
      expect(route.request().headers().authorization).toBe('Bearer test-access-token')
      if (failedFocusSnoozeRequestNumbers.has(requestCounts.focusSnoozeUpdates)) {
        await route.fulfill({
          status: 503,
          json: { code: 'FocusSnoozeUnavailable', message: 'Focus snooze failed.' },
        })
        return
      }
      const { teamId, workItemId } = readMockFocusItemRoute(route.request().url())
      const body: unknown = route.request().postDataJSON()
      const item = findMockFocusItem(focusQueue, teamId, workItemId)

      if (!isMockFocusSnoozeInput(body) || !item) {
        await route.fulfill({ status: 404, json: { message: 'Focus item not found.' } })
        return
      }
      if (body.expectedVersion !== item.version) {
        await route.fulfill({ status: 409, json: { message: 'Focus item version conflict.' } })
        return
      }

      const itemKey = createMockFocusItemKey(teamId, workItemId)
      if (body.snoozedUntil) previousFocusSections.set(itemKey, item.section)
      const nextSection = body.snoozedUntil
        ? 'snoozed'
        : previousFocusSections.get(itemKey) ?? 'now'
      const updatedItem = structuredClone(item)
      updatedItem.section = nextSection
      updatedItem.updatedAt = new Date().toISOString()
      updatedItem.version += 1
      updatedItem.snoozeRevision += 1
      if (body.snoozedUntil) updatedItem.snoozedUntil = body.snoozedUntil
      else delete updatedItem.snoozedUntil
      focusQueue = moveMockFocusItem(focusQueue, updatedItem)

      await route.fulfill({ json: { item: updatedItem } })
    },
  )

  await page.route(
    /.*\/api\/focus\/items\/[^/]+\/[^/]+\/watch(?:\?.*)?$/,
    async (route) => {
      if (route.request().method() !== 'PUT') {
        await route.fallback()
        return
      }

      requestCounts.focusWatchUpdates += 1
      expect(route.request().headers().authorization).toBe('Bearer test-access-token')
      const { teamId, workItemId } = readMockFocusItemRoute(route.request().url())
      const body: unknown = route.request().postDataJSON()
      const item = findMockFocusItem(focusQueue, teamId, workItemId)

      if (!isMockFocusWatchInput(body) || !item) {
        await route.fulfill({ status: 404, json: { message: 'Focus item not found.' } })
        return
      }
      if (body.expectedVersion !== item.version) {
        await route.fulfill({ status: 409, json: { message: 'Focus item version conflict.' } })
        return
      }

      const updatedItem: FocusItem = {
        ...item,
        updatedAt: new Date().toISOString(),
        version: item.version + 1,
        watching: body.watching,
      }
      focusQueue = replaceMockFocusItem(focusQueue, updatedItem)
      await route.fulfill({ json: { item: updatedItem } })
    },
  )

  await page.route(/.*\/api\/focus\/policies(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'PUT') {
      await route.fallback()
      return
    }

    requestCounts.focusPolicyUpdates += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    const body: unknown = route.request().postDataJSON()
    requestCounts.focusPolicyInputs.push(structuredClone(body))
    const target: FocusPolicy['target'] = isMockRecord(body) &&
      isMockRecord(body.target) &&
      body.target.type === 'team' &&
      typeof body.target.teamId === 'string'
      ? { teamId: body.target.teamId, type: 'team' }
      : { type: 'user' }
    const overrides = isMockRecord(body)
      ? readMockFocusPolicyOverrides(body.overrides)
      : undefined
    if (!overrides) {
      await route.fulfill({ status: 400, json: { message: 'Invalid Focus policy overrides.' } })
      return
    }
    const policy: FocusPolicy = {
      id: target.type === 'team'
        ? `mock-team-focus-policy-${target.teamId}`
        : 'mock-user-focus-policy',
      overrides,
      schemaVersion: FOCUS_SCHEMA_VERSION,
      target,
      updatedAt: new Date().toISOString(),
      version: requestCounts.focusPolicyUpdates + 3,
    }
    const effectivePolicies = focusQueue.effectivePolicies.map((effectivePolicy) => {
      const applies = target.type === 'user' || effectivePolicy.teamId === target.teamId
      if (!applies) return effectivePolicy
      return {
        ...effectivePolicy,
        settings: applyMockFocusPolicyOverrides(effectivePolicy.settings, overrides),
        ...(target.type === 'team'
          ? {
              teamSettings: applyMockFocusPolicyOverrides(
                effectivePolicy.teamSettings,
                overrides,
              ),
            }
          : {}),
      }
    })
    focusQueue = {
      ...focusQueue,
      effectivePolicies,
      ...(target.type === 'user'
        ? { userPolicy: policy }
        : {
            teamPolicies: [
              ...focusQueue.teamPolicies.filter((candidate) =>
                candidate.target.type !== 'team' || candidate.target.teamId !== target.teamId
              ),
              policy,
            ],
          }),
    }
    await route.fulfill({
      json: {
        effectivePolicies,
        policy,
      },
    })
  })

  await page.route('**/api/notifications/unread-count', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    await route.fulfill({
      json: {
        unreadCount: countUnreadNotifications(notifications),
      },
    })
  })

  await page.route('**/api/notifications/mark-all-read', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }

    requestCounts.notificationUpdates += 1
    const updatedCount = countUnreadNotifications(notifications)
    const readAt = new Date().toISOString()
    notifications = notifications.map((notification) =>
      notification.state === 'unread'
        ? { ...notification, readAt, state: 'read' }
        : notification,
    )
    await route.fulfill({
      json: {
        unreadCount: countUnreadNotifications(notifications),
        updatedCount,
      },
    })
  })

  await page.route(/.*\/api\/notifications\/[^/?]+$/, async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback()
      return
    }

    requestCounts.notificationUpdates += 1
    const notificationId = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1) ?? '')
    const body = route.request().postDataJSON() as {
      action?: 'archive' | 'mark-read' | 'mark-unread' | 'restore' | 'snooze'
      snoozedUntil?: string
    }
    const updatedNotification = body.action ? applyMockNotificationAction(notificationId, body.action, body.snoozedUntil) : undefined

    if (!updatedNotification) {
      await route.fulfill({ status: 404, json: { message: 'Notification not found.' } })
      return
    }
    await route.fulfill({ json: updatedNotification })
  })

  await page.route('**/api/notifications/bulk', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }

    requestCounts.notificationUpdates += 1
    const body = route.request().postDataJSON() as {
      action: 'archive' | 'mark-read' | 'mark-unread' | 'restore'
      notificationIds: string[]
    }
    const updated: InboxNotification[] = []
    const failures: Array<{ id: string, status: number, code: string }> = []
    const failIds = new Set((route.request().headers()['x-mock-fail-ids'] ?? '').split(',').filter(Boolean))
    for (const notificationId of body.notificationIds) {
      if (failIds.has(notificationId)) {
        failures.push({ id: notificationId, status: 409, code: 'NotificationVersionConflict' })
        continue
      }
      const updatedNotification = applyMockNotificationAction(notificationId, body.action)
      if (updatedNotification) {
        updated.push(updatedNotification)
      } else {
        failures.push({ id: notificationId, status: 404, code: 'NotificationNotFound' })
      }
    }
    await route.fulfill({
      json: { notifications: updated, failures, unreadCount: countUnreadNotifications(notifications) },
    })
  })

  /** Applies one Inbox action to the mock notification list, returning the updated row. */
  function applyMockNotificationAction(
    notificationId: string,
    action: 'archive' | 'mark-read' | 'mark-unread' | 'restore' | 'snooze',
    snoozedUntil?: string,
  ) {
    const notification = notifications.find((candidate) => candidate.id === notificationId)
    if (!notification) return undefined
    const body = { action, snoozedUntil }
    const updatedStateFields = {
      ...notification,
      ...(body.action === 'mark-read' ? { readAt: new Date().toISOString() } : {}),
      ...(body.action === 'mark-unread' ? { readAt: undefined } : {}),
      ...(body.action === 'archive'
        ? { archivedAt: new Date().toISOString(), snoozedUntil: undefined }
        : {}),
      ...(body.action === 'restore'
        ? { archivedAt: undefined, snoozedUntil: undefined }
        : {}),
      ...(body.action === 'snooze'
        ? { archivedAt: undefined, snoozedUntil: body.snoozedUntil }
        : {}),
    }
    const updatedNotification: InboxNotification = {
      ...updatedStateFields,
      state: resolveMockNotificationState(updatedStateFields),
    }
    notifications = notifications.map((candidate) =>
      candidate.id === notificationId ? updatedNotification : candidate,
    )
    return updatedNotification
  }

  await page.route(/.*\/api\/notifications(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }

    requestCounts.notificationReads += 1
    const url = new URL(route.request().url())
    const filter = url.searchParams.get('filter') ?? 'all'
    const eventType = url.searchParams.get('type')
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '30', 10)
    const cursor = url.searchParams.get('cursor')
    const offset = cursor?.startsWith('offset:')
      ? Number.parseInt(cursor.slice('offset:'.length), 10)
      : 0
    const filteredNotifications = notifications.filter((notification) => {
      if (eventType && notification.eventType !== eventType) {
        return false
      }

      if (filter === 'archived') {
        return notification.state === 'archived'
      }
      if (filter === 'snoozed') {
        return notification.state === 'snoozed'
      }
      if (filter === 'unread') {
        return notification.state === 'unread'
      }
      if (filter === 'read') {
        return notification.state === 'read'
      }

      return notification.state === 'unread' || notification.state === 'read'
    })
    const pageNotifications = filteredNotifications.slice(offset, offset + limit)
    const nextOffset = offset + pageNotifications.length

    await route.fulfill({
      json: {
        notifications: pageNotifications,
        ...(nextOffset < filteredNotifications.length ? { nextCursor: `offset:${nextOffset}` } : {}),
        unreadCount: countUnreadNotifications(notifications),
      },
    })
  })

  await page.route('**/api/notification-preferences', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    if (route.request().method() === 'PUT') {
      requestCounts.notificationPreferenceUpdates += 1
      const input = route.request().postDataJSON() as NotificationPreferences
      notificationPreferences = {
        ...cloneNotificationPreferences(input),
        updatedAt: new Date().toISOString(),
        version: notificationPreferences.version + 1,
      }
    }

    await route.fulfill({ json: notificationPreferences })
  })

  // Slack destinations (#399): nothing is registered unless a test registers one.
  let personalSlackConfigured = false
  await page.route(/\/api\/notification-preferences\/slack-destination(?:\/test)?$/, async (route) => {
    const request = route.request()
    if (request.url().endsWith('/test')) {
      await route.fulfill({ json: { delivered: personalSlackConfigured, ...(personalSlackConfigured ? {} : { code: 'DestinationNotConfigured' }) } })
      return
    }
    if (request.method() === 'PUT') personalSlackConfigured = true
    if (request.method() === 'DELETE') personalSlackConfigured = false
    await route.fulfill({ json: { configured: personalSlackConfigured } })
  })
  await page.route(/\/api\/teams\/([^/]+)(?:\/projects\/([^/]+))?\/notification-channel(?:\/test)?(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    const match = /\/teams\/([^/]+)(?:\/projects\/([^/]+))?\/notification-channel/.exec(url.pathname)
    if (url.pathname.endsWith('/test')) {
      await route.fulfill({ json: { delivered: false, code: 'DestinationNotConfigured' } })
      return
    }
    await route.fulfill({
      json: {
        scope: match?.[2] ? 'project' : 'team',
        teamId: decodeURIComponent(match?.[1] ?? ''),
        ...(match?.[2] ? { projectId: decodeURIComponent(match[2]) } : {}),
        configured: false,
        locale: 'ja',
        revision: 0,
        canManage: true,
      },
    })
  })

  // Detail panes list a Work Item's external links; no Work Item in these fixtures has one.
  await page.route(/.*\/api\/developer\/work-items\/[^/]+\/external-links(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }
    await route.fulfill({ json: { hasMore: false, items: [] } })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues(?:\?.*)?$/, async (route) => {
    const teamId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] ?? '')
    const projects = projectDirectory.find((team) => team.id === teamId)?.projects ?? []

    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    if (route.request().method() === 'POST') {
      requestCounts.issueCreates += 1
      requestCounts.issueCreateIdempotencyKeys.push(
        route.request().headers()['idempotency-key'] ?? '',
      )
      if (remainingCreateIssueFailures > 0) {
        remainingCreateIssueFailures -= 1
        await route.fulfill({
          status: 500,
          json: { message: 'タスク作成に失敗しました。' },
        })
        return
      }
      const body = route.request().postDataJSON() as {
        assignedProjectId?: string
        assigneeUserId?: string
        customFieldValues?: Record<string, CustomFieldValue>
        description?: string
        priority?: TeamIssue['priority']
        schedule?: WorkItemSchedule
        title?: string
        workflowStatusId?: string
      }
      expect(body).not.toHaveProperty('status')
      expect(body).not.toHaveProperty('dueDate')
      expect(body.schedule).toBeDefined()
      if (!body.schedule) {
        await route.fulfill({ status: 400, json: { message: 'A canonical schedule is required.' } })
        return
      }
      const assigneeUser = projectUsers.find((user) => user.id === body.assigneeUserId)
      const configuration = teamWorkItemConfigurations[teamId] ?? workspaceWorkItemConfiguration
      const workflowStatus = configuration.workflow.statuses.find(
        (status) => status.id === body.workflowStatusId,
      )
      const issue = {
        schemaVersion: WORK_ITEM_SCHEMA_VERSION,
        revision: 1,
        id: body.title === '新規タスク' ? 'new-task' : createIssueId(body.title ?? '新規 Issue'),
        teamId,
        assignedProjectId: body.assignedProjectId || undefined,
        title: body.title ?? '新規 Issue',
        description: body.description,
        assigneeUserId: assigneeUser?.id ?? 'sato@example.com',
        creatorMemberKey: 'demo@example.com',
        assigneeEmail: assigneeUser?.email ?? 'sato@example.com',
        assigneeName: assigneeUser?.name ?? '佐藤 花子',
        workflowStatusId: workflowStatus?.id ?? configuration.workflow.initialStatusId,
        statusCategory: workflowStatus?.category ?? configuration.workflow.statuses.find(
          (status) => status.id === configuration.workflow.initialStatusId,
        )!.category,
        workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
        customFieldValues: structuredClone(body.customFieldValues ?? {}),
        relationIds: [],
        dueDate: projectMockScheduleDueDate(body.schedule),
        schedule: structuredClone(body.schedule),
        priority: body.priority ?? 'medium',
        createdAt: '2026-06-08T00:00:00.000Z',
        updatedAt: '2026-06-08T00:00:00.000Z',
        source: 'dynamodb',
      } satisfies TeamIssue

      teamIssuesByTeam[teamId] = [...(teamIssuesByTeam[teamId] ?? []), issue]
      committedIssueCreates += 1
      committedIssueIds.add(issue.id)

      await route.fulfill({
        status: 201,
        json: {
          issue,
        },
      })
      return
    }

    requestCounts.issueReads += 1
    const projectIssues = projects.flatMap((project) =>
      (taskResponsesByProject[project.id] ?? []).filter((issue) => issue.teamId === teamId),
    )

    await route.fulfill({
      json: {
        teamId,
        ...createMockWorkItemListPage(
          route.request().url(),
          [...projectIssues, ...(teamIssuesByTeam[teamId] ?? [])],
        ),
      },
    })
  })

  // Fixture tasks have no children, so completing one never needs the parent completion warning.
  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/children\/open-count$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    expect(route.request().method()).toBe('GET')
    await route.fulfill({ json: { openChildCount: 0 } })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/preview$/, async (route) => {
    requestCounts.schedulePreviews += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    expect(route.request().method()).toBe('POST')

    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const issueId = decodeURIComponent(pathSegments[5] ?? '')
    const issue = findTeamIssue(teamIssuesByTeam, teamId, issueId)
      ?? Object.values(taskResponsesByProject)
        .flat()
        .find((candidate) => candidate.teamId === teamId && candidate.id === issueId)
    const body: PreviewWorkItemScheduleInput = route.request().postDataJSON()

    if (!issue) {
      await route.fulfill({ status: 404, json: { message: 'Issue was not found.' } })
      return
    }
    if (forbiddenSchedulePreviewIssueKeys.has(createIssueCollaborationKey(teamId, issueId))) {
      await route.fulfill({
        status: 403,
        json: {
          code: 'WorkItemScheduleForbidden',
          message: 'Schedule changes require member permission.',
        },
      })
      return
    }
    if (body.expectedRevision !== issue.revision) {
      await route.fulfill({
        status: 409,
        json: {
          code: 'WorkItemRevisionConflict',
          message: 'Work Item changed after it was loaded.',
        },
      })
      return
    }

    const preview = createMockScheduleChangePreview(
      taskResponsesByProject,
      teamIssuesByTeam,
      workItemScheduleDependencies,
      workItemScheduleDependencyConflicts,
      relationGraphRevisionByTeam[teamId] ?? 0,
      planningRevision,
      teamId,
      issueId,
      body.operation,
    )

    await route.fulfill({
      json: preview,
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/confirm$/, async (route) => {
    requestCounts.scheduleConfirms += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    expect(route.request().method()).toBe('POST')

    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const issueId = decodeURIComponent(pathSegments[5] ?? '')
    const issue = findStoredWorkItem(taskResponsesByProject, teamIssuesByTeam, teamId, issueId)
    const body: ConfirmWorkItemScheduleChangeInput = route.request().postDataJSON()

    if (!issue) {
      await route.fulfill({ status: 404, json: { message: 'Issue was not found.' } })
      return
    }
    if (body.expectedRevision !== issue.revision) {
      await route.fulfill({
        status: 409,
        json: {
          code: 'WorkItemRevisionConflict',
          message: 'Work Item changed after it was loaded.',
        },
      })
      return
    }
    const conflictIssueKey = createIssueCollaborationKey(teamId, issueId)
    if (pendingRevisionConflictIssueKeys.delete(conflictIssueKey)) {
      replaceStoredWorkItem(taskResponsesByProject, teamIssuesByTeam, teamId, {
        ...issue,
        description: '別のメンバーが更新した最新内容です。',
        revision: issue.revision + 1,
        statusCategory: 'started',
        workflowStatusId: 'review',
        updatedAt: '2026-06-08T02:30:00.000Z',
      })
      await route.fulfill({
        status: 409,
        json: {
          code: 'WorkItemRevisionConflict',
          message: 'Work Item changed after it was loaded.',
        },
      })
      return
    }
    if (
      body.expectedPlanningRevision !== planningRevision ||
      body.expectedRelationGraphRevision !== (relationGraphRevisionByTeam[teamId] ?? 0)
    ) {
      await route.fulfill({
        status: 409,
        json: {
          code: 'PlanningRevisionConflict',
          message: 'Planning changed after the preview was loaded.',
        },
      })
      return
    }

    const preview = createMockScheduleChangePreview(
      taskResponsesByProject,
      teamIssuesByTeam,
      workItemScheduleDependencies,
      workItemScheduleDependencyConflicts,
      relationGraphRevisionByTeam[teamId] ?? 0,
      planningRevision,
      teamId,
      issueId,
      body.operation,
    )
    expect(body.confirmed).toBe(true)
    expect(body.expectedEvaluatedRevisions).toEqual(preview.evaluatedRevisions)
    expect(body.expectedImpacts).toEqual(preview.impacts)

    const updatedIssues = preview.impacts.flatMap((impact) => {
      const currentIssue = findStoredWorkItem(
        taskResponsesByProject,
        teamIssuesByTeam,
        impact.teamId,
        impact.workItemId,
      )

      if (!currentIssue) {
        return []
      }
      const updatedIssue = {
        ...currentIssue,
        dueDate: projectMockScheduleDueDate(impact.after),
        revision: currentIssue.revision + 1,
        schedule: structuredClone(impact.after),
        updatedAt: '2026-06-08T02:00:00.000Z',
      } satisfies TeamIssue
      replaceStoredWorkItem(
        taskResponsesByProject,
        teamIssuesByTeam,
        impact.teamId,
        updatedIssue,
      )
      return [updatedIssue]
    })

    await route.fulfill({
      json: {
        workItems: updatedIssues.map((updatedIssue) => ({
          id: updatedIssue.id,
          teamId: updatedIssue.teamId,
          revision: updatedIssue.revision,
          schedule: updatedIssue.schedule,
          dueDate: updatedIssue.dueDate,
          ...(updatedIssue.assignedProjectId
            ? { assignedProjectId: updatedIssue.assignedProjectId }
            : {}),
        })),
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+$/, async (route) => {
    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const issueId = decodeURIComponent(pathSegments[5] ?? '')
    const detailOverride = route.request().method() === 'GET'
      ? issueDetailOverrides[createIssueCollaborationKey(teamId, issueId)]
      : undefined
    const activeDetailOverride = detailOverride && detailOverride.enabled !== false
      ? detailOverride
      : undefined
    const issue = findTeamIssue(teamIssuesByTeam, teamId, issueId)
      ?? Object.values(taskResponsesByProject)
        .flat()
        .find((candidate) => candidate.teamId === teamId && candidate.id === issueId)
      ?? activeDetailOverride?.issue

    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const detailOverrideKey = createIssueCollaborationKey(teamId, issueId)
    const shouldApplyDetailStatus = activeDetailOverride?.status !== undefined && (
      !activeDetailOverride.statusOnce || !consumedDetailStatusOverrides.has(detailOverrideKey)
    )
    if (shouldApplyDetailStatus) {
      if (activeDetailOverride.statusOnce) {
        consumedDetailStatusOverrides.add(detailOverrideKey)
      }
      await route.fulfill({
        status: activeDetailOverride.status,
        json: { message: `Mock detail response ${activeDetailOverride.status}.` },
      })
      return
    }

    if (!issue) {
      await route.fulfill({
        status: 404,
        json: {
          message: 'Issue was not found.',
        },
      })
      return
    }

    if (route.request().method() === 'PATCH') {
      requestCounts.issueUpdates += 1
      const body = route.request().postDataJSON() as Partial<TeamIssue> & {
        assignedProjectId?: string | null
        expectedRevision?: number
      }
      expect(body).not.toHaveProperty('status')
      expect(body).not.toHaveProperty('dueDate')
      const { expectedRevision, ...patch } = body

      expect(expectedRevision).toBe(issue.revision)
      const conflictIssueKey = createIssueCollaborationKey(teamId, issueId)

      if (pendingRevisionConflictIssueKeys.delete(conflictIssueKey)) {
        replaceStoredWorkItem(taskResponsesByProject, teamIssuesByTeam, teamId, {
          ...issue,
          description: '別のメンバーが更新した最新内容です。',
          revision: issue.revision + 1,
          statusCategory: 'started',
          workflowStatusId: 'review',
          updatedAt: '2026-06-08T02:30:00.000Z',
        })
        await route.fulfill({
          status: 409,
          json: {
            code: 'WorkItemRevisionConflict',
            message: 'Work Item changed after it was loaded.',
          },
        })
        return
      }

      const updateResult = body.workflowStatusId
        ? await onTaskStatusUpdate?.(issueId, body.workflowStatusId)
        : undefined

      if (updateResult === 'fail') {
        await route.fulfill({
          status: 500,
          json: {
            message: 'issues.error.update',
          },
        })
        return
      }

      const updatedWorkflowStatus = (
        teamWorkItemConfigurations[teamId] ?? workspaceWorkItemConfiguration
      ).workflow.statuses.find((status) => status.id === body.workflowStatusId)
      const updatedIssue = {
        ...issue,
        ...patch,
        ...(patch.contributorAssignments
          ? {
              contributorAssignments: patch.contributorAssignments.map((assignment, index) => ({
                ...assignment,
                assignmentId: assignment.assignmentId ??
                  `${issue.revision + 1}${index}`.padStart(32, '0'),
              })),
            }
          : {}),
        assignedProjectId: body.assignedProjectId === null
          ? undefined
          : body.assignedProjectId ?? issue.assignedProjectId,
        dueDate: patch.schedule
          ? projectMockScheduleDueDate(patch.schedule)
          : issue.dueDate,
        statusCategory: updatedWorkflowStatus?.category ?? issue.statusCategory,
        workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
        revision: issue.revision + 1,
        updatedAt: '2026-06-08T02:00:00.000Z',
      } satisfies TeamIssue
      replaceStoredWorkItem(taskResponsesByProject, teamIssuesByTeam, teamId, updatedIssue)

      await route.fulfill({
        json: {
          issue: updatedIssue,
        },
      })
      return
    }

    const teamConfiguration = teamWorkItemConfigurations[teamId]
    const collaborationKey = createIssueCollaborationKey(teamId, issueId)

    await route.fulfill({
      json: {
        issue: activeDetailOverride?.issuePatch
          ? { ...issue, ...activeDetailOverride.issuePatch }
          : issue,
        comments: issueCommentsByIssue[createIssueCollaborationKey(teamId, issueId)] ?? [
          {
            id: 'comment-1',
            actorUserId: 'demo@example.com',
            body: '背景を確認します。',
            createdAt: '2026-06-08T01:00:00.000Z',
          },
        ],
        activity: issueActivityByIssue[createIssueCollaborationKey(teamId, issueId)] ?? [
          {
            id: 'activity-1',
            type: 'created',
            actorUserId: 'demo@example.com',
            summary: 'Issue was created.',
            createdAt: '2026-06-08T00:00:00.000Z',
          },
        ],
        resolvedConfiguration: teamConfiguration
          ? { configuration: structuredClone(teamConfiguration) }
          : {
              configuration: structuredClone(workspaceWorkItemConfiguration),
              inheritedFrom: 'workspace',
            },
        relations: structuredClone(workItemRelationsByIssue[collaborationKey] ?? []),
        relationGraphRevision: relationGraphRevisionByTeam[teamId] ?? 0,
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/files$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    await route.fulfill({
      status: 200,
      json: {
        approvals: [],
        capabilities: { canRequestApproval: true, canUpload: true },
        files: [],
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-runs(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 200, json: { items: [], hasMore: false } })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-run-reports(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 200, json: { items: [], hasMore: false } })
  })

  // The fixtures' Teams set no AI cost limit, so the Work Item's Run panel shows no limit block.
  await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
    const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
    await route.fulfill({
      status: 200,
      json: { workItemId: decodeURIComponent(workItemId), workItemGeneration: agentCostLimitGeneration, revision: 0, limited: false, hasLimit: false, canManage: false },
    })
  })

  // Factory board read by the Project overview's Agent Run widget.
  await page.route(/.*\/api\/teams\/[^/]+\/agent-runs$/, async (route) => {
    await route.fulfill({ status: 200, json: factoryBoardFixture })
  })

  // Work Item web links shown in the task detail; the fixtures have none.
  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/web-links$/, async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }
    const [, teamId = '', workItemId = ''] = /\/api\/teams\/([^/]+)\/issues\/([^/]+)\/web-links$/u.exec(new URL(route.request().url()).pathname) ?? []
    await route.fulfill({ status: 200, json: { schemaVersion: 1, teamId, workItemId, items: [] } })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/relations$/, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback()
      return
    }

    requestCounts.workItemRelationCreates += 1
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const sourceWorkItemId = decodeURIComponent(pathSegments[5] ?? '')
    const body = route.request().postDataJSON() as {
      expectedGraphRevision?: number
      targetWorkItemId?: string
      type?: WorkItemRelationType
    }
    const targetWorkItemId = body.targetWorkItemId ?? ''
    const relationType = body.type ?? 'related'
    const currentGraphRevision = relationGraphRevisionByTeam[teamId] ?? 0

    expect(body.expectedGraphRevision).toBe(currentGraphRevision)

    const relation = {
      sourceWorkItemId,
      targetWorkItemId,
      type: relationType,
      createdAt: '2026-07-12T12:30:00.000Z',
    } satisfies WorkItemRelation
    const reciprocalRelation = {
      sourceWorkItemId: targetWorkItemId,
      targetWorkItemId: sourceWorkItemId,
      type: reciprocalWorkItemRelationTypes[relationType],
      createdAt: relation.createdAt,
    } satisfies WorkItemRelation
    const sourceKey = createIssueCollaborationKey(teamId, sourceWorkItemId)
    const targetKey = createIssueCollaborationKey(teamId, targetWorkItemId)

    workItemRelationsByIssue[sourceKey] = [
      ...(workItemRelationsByIssue[sourceKey] ?? []).filter(
        (candidate) =>
          candidate.type !== relation.type || candidate.targetWorkItemId !== targetWorkItemId,
      ),
      relation,
    ]
    workItemRelationsByIssue[targetKey] = [
      ...(workItemRelationsByIssue[targetKey] ?? []).filter(
        (candidate) =>
          candidate.type !== reciprocalRelation.type ||
          candidate.targetWorkItemId !== sourceWorkItemId,
      ),
      reciprocalRelation,
    ]
    relationGraphRevisionByTeam[teamId] = currentGraphRevision + 1

    await route.fulfill({
      status: 201,
      json: {
        relation,
        reciprocalRelation,
        graphRevision: relationGraphRevisionByTeam[teamId],
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/projects\/[^/]+\/files$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    await route.fulfill({
      status: 200,
      json: {
        approvals: [],
        capabilities: { canRequestApproval: false, canUpload: true },
        files: [],
      },
    })
  })

  await page.route(
    /.*\/api\/teams\/[^/]+\/issues\/[^/]+\/relations\/[^/]+\/[^/]+$/,
    async (route) => {
      if (route.request().method() !== 'DELETE') {
        await route.fallback()
        return
      }

      requestCounts.workItemRelationDeletes += 1
      expect(route.request().headers().authorization).toBe('Bearer test-access-token')

      const pathSegments = new URL(route.request().url()).pathname.split('/')
      const teamId = decodeURIComponent(pathSegments[3] ?? '')
      const sourceWorkItemId = decodeURIComponent(pathSegments[5] ?? '')
      const targetWorkItemId = decodeURIComponent(pathSegments[7] ?? '')
      const relationType = decodeURIComponent(pathSegments[8] ?? '') as WorkItemRelationType
      const body = route.request().postDataJSON() as { expectedGraphRevision?: number }
      const currentGraphRevision = relationGraphRevisionByTeam[teamId] ?? 0

      expect(body.expectedGraphRevision).toBe(currentGraphRevision)

      const relation = {
        sourceWorkItemId,
        targetWorkItemId,
        type: relationType,
      } satisfies WorkItemRelation
      const reciprocalRelation = {
        sourceWorkItemId: targetWorkItemId,
        targetWorkItemId: sourceWorkItemId,
        type: reciprocalWorkItemRelationTypes[relationType],
      } satisfies WorkItemRelation
      const sourceKey = createIssueCollaborationKey(teamId, sourceWorkItemId)
      const targetKey = createIssueCollaborationKey(teamId, targetWorkItemId)

      workItemRelationsByIssue[sourceKey] = (workItemRelationsByIssue[sourceKey] ?? []).filter(
        (candidate) =>
          candidate.type !== relation.type || candidate.targetWorkItemId !== targetWorkItemId,
      )
      workItemRelationsByIssue[targetKey] = (workItemRelationsByIssue[targetKey] ?? []).filter(
        (candidate) =>
          candidate.type !== reciprocalRelation.type ||
          candidate.targetWorkItemId !== sourceWorkItemId,
      )
      relationGraphRevisionByTeam[teamId] = currentGraphRevision + 1

      await route.fulfill({
        json: {
          relation,
          reciprocalRelation,
          graphRevision: relationGraphRevisionByTeam[teamId],
        },
      })
    },
  )

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/collaboration(?:\?.*)?$/, async (route) => {
    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const issueId = decodeURIComponent(pathSegments[5] ?? '')
    const collaborationKey = createIssueCollaborationKey(teamId, issueId)

    await route.fulfill({
      json: {
        comments: issueCommentsByIssue[collaborationKey] ?? [
          {
            id: 'comment-1',
            rootCommentId: 'comment-1',
            authorMemberKey: 'demo@example.com',
            bodyMarkdown: '背景を確認します。',
            version: 1,
            createdAt: '2026-06-08T01:00:00.000Z',
            updatedAt: '2026-06-08T01:00:00.000Z',
            mentionMemberKeys: [],
            reactions: [],
            acceptedResolutions: [],
            capabilities: { canEdit: true, canDelete: true, canResolve: true, canReply: true, canReact: true, canAttach: true, canPromote: true },
          },
        ],
        watch: {
          subscribed: false,
          explicit: false,
          automatic: false,
          reasons: [],
          watcherCount: 0,
        },
        presence: [],
        capabilities: { canComment: true, canReact: true, canWatch: true },
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/activity(?:\?.*)?$/, async (route) => {
    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const issueId = decodeURIComponent(pathSegments[5] ?? '')
    const collaborationKey = createIssueCollaborationKey(teamId, issueId)

    await route.fulfill({
      json: {
        events: (issueActivityByIssue[collaborationKey] ?? []).map((activity) => ({
          eventId: activity.id,
          eventType: activity.type === 'commented' ? 'comment.created' : `work-item.${activity.type}`,
          occurredAt: activity.createdAt,
          actorUserId: activity.actorUserId,
          summary: activity.summary,
        })),
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/watch$/, async (route) => {
    await route.fulfill({
      json: {
        watch: {
          subscribed: route.request().method() === 'PUT',
          explicit: route.request().method() === 'PUT',
          automatic: false,
          reasons: [],
          watcherCount: route.request().method() === 'PUT' ? 1 : 0,
        },
      },
    })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/presence(?:\/[^/?]+)?$/, async (route) => {
    await route.fulfill({ json: {} })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/slack-messages$/, async (route) => {
    await route.fulfill({ json: { messages: [], truncated: false } })
  })

  await page.route('**/api/realtime/tickets', async (route) => {
    await route.fulfill({ status: 503, json: { message: 'Use polling fallback.' } })
  })

  await page.route(/.*\/api\/teams\/[^/]+\/issues\/[^/]+\/comments$/, async (route) => {
    requestCounts.issueComments += 1
    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const teamId = decodeURIComponent(pathSegments[3] ?? '')
    const issueId = decodeURIComponent(pathSegments[5] ?? '')
    const collaborationKey = createIssueCollaborationKey(teamId, issueId)
    const body = route.request().postDataJSON() as { bodyMarkdown?: string }
    const comment = {
      id: `comment-${requestCounts.issueComments + 1}`,
      rootCommentId: `comment-${requestCounts.issueComments + 1}`,
      authorMemberKey: 'demo@example.com',
      bodyMarkdown: body.bodyMarkdown ?? '追加コメント',
      version: 1,
      createdAt: '2026-06-08T02:00:00.000Z',
      updatedAt: '2026-06-08T02:00:00.000Z',
      mentionMemberKeys: [],
      reactions: [],
      acceptedResolutions: [],
      capabilities: { canEdit: true, canDelete: true, canResolve: true, canReply: true, canReact: true, canAttach: true, canPromote: true },
    } satisfies TeamIssueComment
    const activity = {
      id: `activity-${requestCounts.issueComments + 1}`,
      type: 'commented',
      actorUserId: 'demo@example.com',
      summary: 'Comment was added.',
      createdAt: '2026-06-08T02:00:00.000Z',
    } satisfies TeamIssueActivity

    issueCommentsByIssue[collaborationKey] = [...(issueCommentsByIssue[collaborationKey] ?? []), comment]
    issueActivityByIssue[collaborationKey] = [...(issueActivityByIssue[collaborationKey] ?? []), activity]

    await route.fulfill({
      status: 201,
      json: {
        comment,
        activity,
      },
    })
  })

  await page.route(/.*\/api\/projects\/[^/]+\/users(?:\?.*)?$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const url = new URL(route.request().url())
    const query = url.searchParams.get('query')?.trim().toLowerCase() ?? ''
    const nextToken = url.searchParams.get('nextToken')
    let users = query
      ? projectUsers.filter((user) => user.email.toLowerCase().startsWith(query))
      : projectUsers
    const responseNextToken = !query && !nextToken ? 'project-users-page-2' : undefined

    if (!query && !nextToken) {
      users = projectUsers.slice(0, 2)
    } else if (!query && nextToken === 'project-users-page-2') {
      users = projectUsers.slice(2)
    }

    requestCounts.projectUserReads += 1

    await route.fulfill({
      json: {
        nextToken: responseNextToken,
        users,
      },
    })
  })

  await page.route(/.*\/api\/projects\/[^/]+\/members(?:\/[^/?]+)?(?:\?.*)?$/, async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')

    const pathSegments = new URL(route.request().url()).pathname.split('/')
    const projectId = decodeURIComponent(pathSegments[3] ?? '')
    const memberKey = pathSegments[5] ? decodeURIComponent(pathSegments[5]) : undefined
    const members = projectMembersByProject[projectId] ?? []

    if (route.request().method() === 'GET') {
      requestCounts.projectMemberReads += 1
      await route.fulfill({
        json: {
          projectId,
          members,
          // The signed-in demo user may manage the Project they manage, as the server reports.
          viewerCanManage: members.some((member) => member.id === 'demo@example.com' && member.role === 'manager'),
        },
      })
      return
    }

    if (route.request().method() === 'PATCH' && memberKey) {
      requestCounts.projectMemberUpdates += 1
      const body = route.request().postDataJSON() as {
        role?: ProjectMemberRole
      }
      const existingMember = members.find((member) => member.id === memberKey)
      const projectUser = projectUsers.find((user) => user.id === memberKey)
      const member = {
        id: memberKey,
        email: projectUser?.email ?? memberKey,
        name: projectUser?.name,
        username: projectUser?.username,
        enabled: projectUser?.enabled,
        status: projectUser?.status,
        role: body.role ?? 'viewer',
        updatedAt: '2026-06-08T00:00:00.000Z',
      } satisfies ProjectMember

      if (existingMember) {
        Object.assign(existingMember, member)
      } else {
        members.push(member)
        projectMembersByProject[projectId] = members
      }

      await route.fulfill({
        json: {
          member,
        },
      })
      return
    }

    if (route.request().method() === 'DELETE' && memberKey) {
      requestCounts.projectMemberRemoves += 1
      projectMembersByProject[projectId] = members.filter((member) => member.id !== memberKey)
      await route.fulfill({
        json: {
          projectId,
          memberId: memberKey,
        },
      })
      return
    }

    await route.fallback()
  })

  // Time tracking reads from the Work Item "time" section start empty; tests that need state override them.
  await page.route((url) => url.pathname === '/api/time-tracking/timers/active', (route) => route.fulfill({ json: { timer: null } }))
  await page.route((url) => /^\/api\/teams\/[^/]+\/(?:time-entries|timesheet|time-tracking\/summary)$/u.test(url.pathname), async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback()
      return
    }
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/time-entries')) await route.fulfill({ json: { entries: [] } })
    else if (path.endsWith('/timesheet')) await route.fulfill({ json: { from: '2026-11-10', to: '2026-11-10', timeZone: 'Asia/Tokyo', days: [], weeks: [], costsRedacted: true, canManageTeam: false } })
    else await route.fulfill({ json: { totalMinutes: 0, groups: [] } })
  })

}

/**
 * Reads the encoded Team and Work Item identifiers from a Focus item mutation URL.
 *
 * @param url - Absolute request URL intercepted by Playwright.
 * @returns Decoded identifiers used to locate the mocked Focus item.
 */
function readMockFocusItemRoute(url: string): { teamId: string; workItemId: string } {
  const pathSegments = new URL(url).pathname.split('/')
  return {
    teamId: decodeURIComponent(pathSegments[4] ?? ''),
    workItemId: decodeURIComponent(pathSegments[5] ?? ''),
  }
}

/**
 * Creates the collision-free key used to retain a pre-snooze section.
 *
 * @param teamId - Canonical Team identifier.
 * @param workItemId - Canonical Work Item identifier.
 * @returns Stable compound Focus item key.
 */
function createMockFocusItemKey(teamId: string, workItemId: string): string {
  return `${teamId}\0${workItemId}`
}

/**
 * Reads a retrospective save sent to a mocked route and validates it with the shared parser.
 *
 * @param value - Request body.
 * @returns The expected revision and the normalized retrospective.
 */
function readMockRetrospectiveSave(value: unknown): SaveProjectRetrospectiveRequest {
  if (!isMockRecord(value) || typeof value.expectedRevision !== 'number') throw new Error('Invalid retrospective save.')
  const parsed = parseProjectRetrospectiveInput(value.retrospective)
  if (!parsed.ok) throw new Error(parsed.message)
  return { expectedRevision: value.expectedRevision, retrospective: parsed.value }
}

/**
 * Reads a charter update sent to a mocked route that only the tags of are checked.
 *
 * @param value - Request body.
 * @returns The expected revision and the sent tags.
 */
function readMockCharterTagsUpdate(value: unknown): { expectedRevision: number; charter: { tags: string[] } } {
  if (!isMockRecord(value) || typeof value.expectedRevision !== 'number' || !isMockRecord(value.charter)) {
    throw new Error('Invalid charter update.')
  }
  const tags = value.charter.tags
  if (!Array.isArray(tags) || !tags.every((tag): tag is string => typeof tag === 'string')) throw new Error('Invalid charter tags.')
  return { expectedRevision: value.expectedRevision, charter: { tags } }
}

/**
 * Narrows an unknown request body to a property-readable object.
 *
 * @param value - Untrusted JSON value supplied by the browser.
 * @returns Whether the value is a non-null object.
 */
function isMockRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads the numeric fields supported by the Focus policy E2E mock.
 *
 * @param value - Untrusted policy override request value.
 * @returns A validated sparse override or undefined for an invalid field.
 */
function readMockFocusPolicyOverrides(value: unknown): FocusPolicyOverrides | undefined {
  if (!isMockRecord(value)) return undefined
  const scalarFields: readonly (keyof FocusPolicyOverrides)[] = [
    'cycleDueSoonDays',
    'dueSoonDays',
    'nowScoreThreshold',
    'slaHours',
  ]
  if (scalarFields.some((field) =>
    value[field] !== undefined && typeof value[field] !== 'number'
  )) {
    return undefined
  }
  if (value.weights !== undefined && !isMockRecord(value.weights)) return undefined
  const weights = isMockRecord(value.weights) ? value.weights : undefined
  const weightFields: readonly string[] = [
    'approval',
    'blocker',
    'cycle',
    'dueSoon',
    'mention',
    'overdue',
    'reviewRequest',
    'sla',
    'urgent',
  ]
  if (weights && weightFields.some((field) =>
    weights[field] !== undefined && typeof weights[field] !== 'number'
  )) {
    return undefined
  }

  return {
    ...(typeof value.cycleDueSoonDays === 'number'
      ? { cycleDueSoonDays: value.cycleDueSoonDays }
      : {}),
    ...(typeof value.dueSoonDays === 'number' ? { dueSoonDays: value.dueSoonDays } : {}),
    ...(typeof value.nowScoreThreshold === 'number'
      ? { nowScoreThreshold: value.nowScoreThreshold }
      : {}),
    ...(typeof value.slaHours === 'number' ? { slaHours: value.slaHours } : {}),
    ...(weights
      ? {
          weights: {
            ...(typeof weights.approval === 'number' ? { approval: weights.approval } : {}),
            ...(typeof weights.blocker === 'number' ? { blocker: weights.blocker } : {}),
            ...(typeof weights.cycle === 'number' ? { cycle: weights.cycle } : {}),
            ...(typeof weights.dueSoon === 'number' ? { dueSoon: weights.dueSoon } : {}),
            ...(typeof weights.mention === 'number' ? { mention: weights.mention } : {}),
            ...(typeof weights.overdue === 'number' ? { overdue: weights.overdue } : {}),
            ...(typeof weights.reviewRequest === 'number'
              ? { reviewRequest: weights.reviewRequest }
              : {}),
            ...(typeof weights.sla === 'number' ? { sla: weights.sla } : {}),
            ...(typeof weights.urgent === 'number' ? { urgent: weights.urgent } : {}),
          },
        }
      : {}),
  }
}

/**
 * Applies one sparse policy layer to complete mocked effective settings.
 *
 * @param settings - Current complete settings.
 * @param overrides - Sparse replacement observed by the mock endpoint.
 * @returns Complete settings reflecting the submitted values.
 */
function applyMockFocusPolicyOverrides(
  settings: FocusPolicySettings,
  overrides: FocusPolicyOverrides,
): FocusPolicySettings {
  return {
    ...settings,
    ...overrides,
    weights: {
      ...settings.weights,
      ...overrides.weights,
    },
  }
}

/**
 * Validates the revision-bound fields used by the mocked Focus snooze endpoint.
 *
 * @param value - Untrusted request JSON.
 * @returns Whether the input contains a version and nullable ISO timestamp string.
 */
function isMockFocusSnoozeInput(value: unknown): value is {
  expectedVersion: number
  snoozedUntil: string | null
} {
  return isMockRecord(value) &&
    typeof value.expectedVersion === 'number' &&
    (typeof value.snoozedUntil === 'string' || value.snoozedUntil === null)
}

/**
 * Validates the revision-bound fields used by the mocked Focus watch endpoint.
 *
 * @param value - Untrusted request JSON.
 * @returns Whether the input contains a version and watch state.
 */
function isMockFocusWatchInput(value: unknown): value is {
  expectedVersion: number
  watching: boolean
} {
  return isMockRecord(value) &&
    typeof value.expectedVersion === 'number' &&
    typeof value.watching === 'boolean'
}

/**
 * Finds one Focus item without changing the server-provided queue order.
 *
 * @param response - Current mocked Focus snapshot.
 * @param teamId - Canonical Team identifier.
 * @param workItemId - Canonical Work Item identifier.
 * @returns Matching Focus item, if it remains visible.
 */
function findMockFocusItem(
  response: FocusQueueResponse,
  teamId: string,
  workItemId: string,
): FocusItem | undefined {
  return response.sections
    .flatMap((group) => group.items)
    .find((item) =>
      item.workItem.teamId === teamId && item.workItem.id === workItemId)
}

/**
 * Replaces a mocked Focus item in place while preserving its section order.
 *
 * @param response - Current mocked Focus snapshot.
 * @param updatedItem - New server item representation.
 * @returns Updated snapshot with the same item order.
 */
function replaceMockFocusItem(
  response: FocusQueueResponse,
  updatedItem: FocusItem,
): FocusQueueResponse {
  return {
    ...response,
    generatedAt: new Date().toISOString(),
    sections: response.sections.map((group) => ({
      ...group,
      items: group.items.map((item) =>
        isSameMockFocusItem(item, updatedItem) ? updatedItem : item),
    })),
  }
}

/**
 * Moves a mocked Focus item to the leading position of its new section.
 *
 * @param response - Current mocked Focus snapshot.
 * @param updatedItem - Item carrying the server-selected destination section.
 * @returns Updated snapshot with no duplicate item entries.
 */
function moveMockFocusItem(
  response: FocusQueueResponse,
  updatedItem: FocusItem,
): FocusQueueResponse {
  if (!response.sections.some((group) => group.section === updatedItem.section)) {
    throw new Error(`Mock Focus response is missing section ${updatedItem.section}.`)
  }
  return {
    ...response,
    generatedAt: new Date().toISOString(),
    sections: response.sections.map((group) => {
      const remainingItems = group.items.filter((item) =>
        !isSameMockFocusItem(item, updatedItem))
      return {
        ...group,
        items: group.section === updatedItem.section
          ? [updatedItem, ...remainingItems]
          : remainingItems,
      }
    }),
  }
}

/**
 * Compares mocked Focus items by their canonical Team and Work Item identity.
 *
 * @param left - Existing queue item.
 * @param right - Candidate replacement item.
 * @returns Whether both values represent the same canonical item.
 */
function isSameMockFocusItem(left: FocusItem, right: FocusItem): boolean {
  return left.workItem.teamId === right.workItem.teamId &&
    left.workItem.id === right.workItem.id
}

function createDefaultNotifications(): InboxNotification[] {
  return [
    {
      actorLabel: '佐藤 花子',
      commentId: 'comment-1',
      eventType: 'comment.mentioned',
      id: 'notification-wireframe',
      issueId: 'wireframe',
      occurredAt: '2026-07-12T03:20:00.000Z',
      projectId: 'refero',
      reasons: ['mention'],
      summary: 'コメントであなたに確認を依頼しました。',
      teamId: 'core-team',
      title: 'ワイヤーフレームを作成',
      state: 'unread',
    },
    {
      actorLabel: 'Demo User',
      eventType: 'work-item.updated',
      id: 'notification-brand-guideline',
      issueId: 'brand-guideline',
      occurredAt: '2026-07-11T05:00:00.000Z',
      projectId: 'refero',
      readAt: '2026-07-11T05:05:00.000Z',
      reasons: ['watcher'],
      summary: '状態がレビュー待ちに更新されました。',
      teamId: 'core-team',
      title: 'ブランドガイドラインを整理',
      state: 'read',
    },
    {
      archivedAt: '2026-07-10T02:00:00.000Z',
      eventType: 'comment.created',
      id: 'notification-archived-unread',
      occurredAt: '2026-07-10T02:00:00.000Z',
      reasons: ['watcher'],
      state: 'archived',
      title: 'アーカイブ済みの未読通知',
    },
    {
      eventType: 'comment.created',
      id: 'notification-snoozed-unread',
      occurredAt: '2026-07-10T01:00:00.000Z',
      reasons: ['watcher'],
      snoozedUntil: '2099-07-12T09:00:00.000Z',
      state: 'snoozed',
      title: 'スヌーズ中の未読通知',
    },
  ]
}

function createDefaultNotificationPreferences(): NotificationPreferences {
  return {
    channels: {
      email: true,
      inApp: true,
      push: false,
    },
    frequency: 'instant',
    quietHours: {
      enabled: true,
      end: '08:00',
      start: '22:00',
      timeZone: 'Asia/Tokyo',
    },
    updatedAt: '2026-07-12T00:00:00.000Z',
    version: 2,
  }
}

function cloneNotificationPreferences(
  preferences: NotificationPreferences,
): NotificationPreferences {
  return {
    ...preferences,
    channels: { ...preferences.channels },
    quietHours: { ...preferences.quietHours },
    ...(preferences.categoryChannels ? { categoryChannels: structuredClone(preferences.categoryChannels) } : {}),
    ...(preferences.mutes ? { mutes: structuredClone(preferences.mutes) } : {}),
  }
}

function countUnreadNotifications(notifications: InboxNotification[]) {
  return notifications.filter((notification) => notification.state === 'unread').length
}

function resolveMockNotificationState(
  notification: Pick<
    InboxNotification,
    'archivedAt' | 'readAt' | 'snoozedUntil'
  >,
): InboxNotification['state'] {
  if (notification.archivedAt) {
    return 'archived'
  }
  if (
    notification.snoozedUntil &&
    new Date(notification.snoozedUntil).getTime() > notificationFixtureNow.getTime()
  ) {
    return 'snoozed'
  }
  return notification.readAt ? 'read' : 'unread'
}

/** Older-page reads and hold controls of {@link mockTeamAutomationRuns}. */
type TeamAutomationRunsMock = {
  /** Cursor of every read of the older execution page, in order. */
  olderPageReads: string[]
  /** Lets held older-page and retry responses through. */
  release: () => void
}

/**
 * Serves the Automation APIs behind the Team Automation runs tab: a full first search of 50 Team
 * runs with a cursor, and one older page behind it.
 *
 * @param page - Page whose requests are served.
 * @param hold - Whether older-page and retry responses wait for {@link TeamAutomationRunsMock.release}.
 * @returns The recorded older-page reads and the release control.
 */
async function mockTeamAutomationRuns(page: Page, hold = false): Promise<TeamAutomationRunsMock> {
  const olderPageReads: string[] = []
  let release = () => {}
  const released = hold ? new Promise<void>((resolve) => { release = resolve }) : Promise.resolve()
  /**
   * Builds one failed, retryable Automation run.
   *
   * @param id - Run ID.
   * @param ownerTeamId - Team that owns the run's rule.
   * @returns The run as the execution API returns it.
   */
  const execution = (id: string, ownerTeamId: string) => ({
    schemaVersion: 1,
    id,
    workspaceId: 'workspace-1',
    ruleId: 'rule-1',
    ruleVersion: 1,
    ownerTeamId,
    triggerEventId: `event-${id}`,
    status: 'failed',
    attempts: 1,
    actions: [],
    startedAt: '2026-12-01T00:00:00.000Z',
    retryable: true,
  })
  await page.route('**/automation/management-scopes', (route) =>
    route.fulfill({ json: { workspace: true, teamIds: ['core-team', 'design-team'] } }))
  await page.route('**/automation/rules', (route) => route.fulfill({ json: { rules: [] } }))
  await page.route('**/automation/templates', (route) => route.fulfill({ json: { templates: [] } }))
  await page.route('**/automation/inbound-webhooks', (route) => route.fulfill({ json: { endpoints: [] } }))
  await page.route('**/recurring-work', (route) => route.fulfill({ json: { recurringWorks: [] } }))
  await page.route('**/automation/executions/*/retry', async (route) => {
    await released
    await route.fulfill({ json: execution('run-retried', 'core-team') })
  })
  await page.route('**/automation/executions*', async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor')
    if (cursor === 'older') {
      olderPageReads.push(cursor)
      await released
      await route.fulfill({ json: { executions: [execution('run-older', 'core-team')] } })
      return
    }
    // A full first search (50 runs of the Team) stops there and leaves the older page for later.
    const newest = Array.from({ length: 50 }, (_, index) => execution(`run-newest-${index}`, 'core-team'))
    await route.fulfill({ json: { executions: newest, nextCursor: 'older' } })
  })
  return { olderPageReads, release: () => release() }
}

function getMockRequestCounts(page: Page) {
  const requestCounts = mockRequestCountsByPage.get(page)

  if (!requestCounts) {
    throw new Error('mockAuthenticatedTaskPage must run before reading request counts.')
  }

  return requestCounts
}

/**
 * Analytics E2E mock が記録する request です。
 */
type MockAnalyticsRequestState = {
  /** Live analytics query API へ送信された入力です。 */
  queryInputs: AnalyticsQueryInput[]
  /** Analytics export API へ送信された入力です。 */
  exportInputs: AnalyticsExportInput[]
}

/**
 * 現行 ReportsPage が利用するAnalytics APIを固定fixtureへ差し替えます。
 *
 * @param page - API routeを差し替えるPlaywright pageです。
 * @returns Queryとexportの送信内容を確認するstateです。
 */
async function mockAnalyticsReportsPage(
  page: Page,
): Promise<MockAnalyticsRequestState> {
  const state: MockAnalyticsRequestState = {
    exportInputs: [],
    queryInputs: [],
  }

  await page.route('**/api/workspace/calendar-settings', async (route) => {
    await route.fulfill({ json: { fiscalYearStartMonth: 4, weekStartDay: 1 } })
  })

  await page.route(
    /.*\/api\/analytics\/reports(?:\?.*)?$/,
    async (route) => {
      await route.fulfill({
        json: {
          reports: [structuredClone(analyticsReportFixtures[0])],
        },
      })
    },
  )

  await page.route(/.*\/api\/analytics\/deliveries(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { deliveries: [] } })
  })

  await page.route(
    /.*\/api\/analytics\/reports\/[^/]+\/snapshots(?:\?.*)?$/,
    async (route) => {
      await route.fulfill({
        json: {
          inspectedCount: 0,
          snapshots: [],
        },
      })
    },
  )

  await page.route('**/api/analytics/query', async (route) => {
    const input = route.request().postDataJSON() as AnalyticsQueryInput
    state.queryInputs.push(structuredClone(input))
    await route.fulfill({
      json: {
        snapshot: {
          ...structuredClone(analyticsSnapshotFixture),
          asOf: input.asOf,
          filter: input.filter,
          timeZone: input.timeZone,
        },
      },
    })
  })

  await page.route('**/api/analytics/export', async (route) => {
    state.exportInputs.push(
      structuredClone(route.request().postDataJSON() as AnalyticsExportInput),
    )
    await route.fulfill({
      body: 'metric,value\nwip,14\noverdue,5\n',
      headers: {
        'Content-Disposition': 'attachment; filename="mukuroji-analytics.csv"',
        'Content-Type': 'text/csv; charset=utf-8',
      },
    })
  })

  return state
}

/**
 * Opens the Team or Project registration panel from the sidebar's Projects heading.
 *
 * @param page - Playwright page containing the authenticated Workspace shell.
 * @param mode - Registration form to display.
 * @returns A promise that resolves once the selected name field is visible.
 */
async function openSidebarCreatePanel(
  page: Page,
  mode: 'team' | 'project' = 'team',
) {
  await page.getByRole('button', { name: '新規登録' }).click()
  await page.getByRole('button', {
    name: mode === 'team' ? 'チーム' : 'プロジェクト',
    exact: true,
  }).click()
  await expect(page.getByLabel(
    mode === 'team' ? 'チーム名' : 'プロジェクト名',
  )).toBeVisible()
}

/** Records a canonical Project Issue list request for the selected project. */
function recordProjectIssueRequest(requestCounts: MockRequestCounts, projectId: string) {
  requestCounts.projectIssues[projectId] = (requestCounts.projectIssues[projectId] ?? 0) + 1
}

async function expectDesktopAppShellScrollsInsideMain(page: Page) {
  await expect(page.getByLabel('メインサイドバー')).toBeVisible()
  await expect.poll(
    async () => (await readDesktopAppShellState(page)).hasScrollableMainContent,
  ).toBe(true)

  const initialState = await readDesktopAppShellState(page)

  expect(Math.abs(initialState.sidebarTop)).toBeLessThanOrEqual(1)
  expect(Math.abs(initialState.sidebarHeight - initialState.viewportHeight)).toBeLessThanOrEqual(1)
  expect(Math.abs(initialState.mainHeight - initialState.viewportHeight)).toBeLessThanOrEqual(1)

  await scrollDesktopMainContent(page)

  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
  await expect.poll(async () => (await readDesktopAppShellState(page)).mainScrollTop).toBeGreaterThan(0)

  const scrolledState = await readDesktopAppShellState(page)

  expect(Math.abs(scrolledState.sidebarTop)).toBeLessThanOrEqual(1)
  expect(Math.abs(scrolledState.sidebarHeight - scrolledState.viewportHeight)).toBeLessThanOrEqual(1)
}

async function scrollDesktopMainContent(page: Page) {
  await page.evaluate(() => {
    const scrollContainers = Array.from(
      document.querySelectorAll<HTMLElement>('main section, main div'),
    ).filter((element) => {
      const { overflowY } = window.getComputedStyle(element)

      return (
        (overflowY === 'auto' || overflowY === 'scroll') &&
        element.scrollHeight > element.clientHeight + 1
      )
    })
    const scrollTarget = scrollContainers.reduce<HTMLElement | undefined>((currentTarget, element) => {
      if (!currentTarget) {
        return element
      }

      const currentScrollableHeight = currentTarget.scrollHeight - currentTarget.clientHeight
      const nextScrollableHeight = element.scrollHeight - element.clientHeight

      return nextScrollableHeight > currentScrollableHeight ? element : currentTarget
    }, undefined)

    scrollTarget?.scrollTo({ top: 160 })
  })
}

async function readDesktopAppShellState(page: Page) {
  return page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('aside[aria-label="メインサイドバー"]')
    const main = document.querySelector<HTMLElement>('main')
    const scrollContainers = Array.from(
      document.querySelectorAll<HTMLElement>('main section, main div'),
    ).filter((element) => {
      const { overflowY } = window.getComputedStyle(element)

      return (
        (overflowY === 'auto' || overflowY === 'scroll') &&
        element.scrollHeight > element.clientHeight + 1
      )
    })
    const sidebarRect = sidebar?.getBoundingClientRect()
    const mainRect = main?.getBoundingClientRect()

    return {
      hasScrollableMainContent: scrollContainers.length > 0,
      mainHeight: mainRect?.height ?? 0,
      mainScrollTop: Math.max(0, ...scrollContainers.map((element) => element.scrollTop)),
      sidebarHeight: sidebarRect?.height ?? 0,
      sidebarTop: sidebarRect?.top ?? Number.NaN,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
    }
  })
}

function createStoredTeamIssue(
  overrides: Partial<TeamIssue> & Pick<TeamIssue, 'id' | 'title'>,
): TeamIssue {
  const workflowStatusId = overrides.workflowStatusId ?? 'todo'
  const statusCategory = overrides.statusCategory ?? (
    workflowStatusId === 'done'
      ? 'completed'
      : workflowStatusId === 'in-progress' || workflowStatusId === 'review'
        ? 'started'
        : 'unstarted'
  )

  return {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    teamId: 'core-team',
    assignedProjectId: 'refero',
    description: 'My Tasks の移動操作を検証する Issue です。',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'sato@example.com',
    assigneeEmail: 'sato@example.com',
    assigneeName: '佐藤 花子',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-22',
    schedule: {
      calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
      dueDate: '2026-06-22',
      mode: 'due-date',
    },
    priority: 'medium',
    createdAt: '2026-06-08T00:00:00.000Z',
    updatedAt: '2026-06-08T00:00:00.000Z',
    source: 'dynamodb',
    statusCategory,
    workflowSchemaVersion: WORK_ITEM_CONFIGURATION_SCHEMA_VERSION,
    workflowStatusId,
    ...overrides,
  }
}

function createIssueId(title: string) {
  return title
    .trim()
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '') || 'new-issue'
}

/**
 * 同じ issue ID を持つ別 team の collaboration state を分離します。
 */
function createIssueCollaborationKey(teamId: string, issueId: string) {
  return `${teamId}\u0000${issueId}`
}

function findTeamIssue(
  teamIssuesByTeam: Record<string, TeamIssue[]>,
  teamId: string,
  issueId: string,
) {
  return teamIssuesByTeam[teamId]?.find((candidate) => candidate.id === issueId)
}

/**
 * Finds one canonical Work Item across project and unassigned Team stores.
 *
 * @param taskResponsesByProject - Project-scoped canonical Work Item stores.
 * @param teamIssuesByTeam - Team-scoped canonical Work Item stores.
 * @param teamId - Owning Team identifier.
 * @param issueId - Team-local Work Item identifier.
 * @returns Matching canonical Work Item when the mock contains one.
 */
function findStoredWorkItem(
  taskResponsesByProject: Record<string, CanonicalWorkItem[]>,
  teamIssuesByTeam: Record<string, TeamIssue[]>,
  teamId: string,
  issueId: string,
): TeamIssue | CanonicalWorkItem | undefined {
  return findTeamIssue(teamIssuesByTeam, teamId, issueId)
    ?? Object.values(taskResponsesByProject)
      .flat()
      .find((candidate) => candidate.teamId === teamId && candidate.id === issueId)
}

/**
 * Lists each canonical Work Item once across the E2E mock's backing stores.
 *
 * @param taskResponsesByProject - Project-scoped canonical Work Item stores.
 * @param teamIssuesByTeam - Team-scoped canonical Work Item stores.
 * @returns Stable insertion-ordered canonical Work Items keyed by Team and ID.
 */
function listStoredWorkItems(
  taskResponsesByProject: Record<string, CanonicalWorkItem[]>,
  teamIssuesByTeam: Record<string, TeamIssue[]>,
): Array<TeamIssue | CanonicalWorkItem> {
  const workItemsByKey = new Map<string, TeamIssue | CanonicalWorkItem>()

  for (const workItem of [
    ...Object.values(taskResponsesByProject).flat(),
    ...Object.values(teamIssuesByTeam).flat(),
  ]) {
    workItemsByKey.set(createIssueCollaborationKey(workItem.teamId, workItem.id), workItem)
  }
  return [...workItemsByKey.values()]
}

/**
 * Creates the exact Planning snapshot consumed by task and Team Issue dependency surfaces.
 *
 * @param taskResponsesByProject - Project-scoped canonical Work Item stores.
 * @param teamIssuesByTeam - Team-scoped canonical Work Item stores.
 * @param dependencies - Canonical dependency graph configured for the test.
 * @param conflicts - Authoritative dependency conflicts configured for the test.
 * @param revision - Planning graph revision exposed to preview/confirm calls.
 * @returns Contract-valid Planning snapshot projected from current mock state.
 */
function createMockPlanningSnapshot(
  taskResponsesByProject: Record<string, CanonicalWorkItem[]>,
  teamIssuesByTeam: Record<string, TeamIssue[]>,
  dependencies: readonly WorkItemScheduleDependency[],
  conflicts: readonly WorkItemScheduleDependencyConflict[],
  revision: number,
): PlanningSnapshot {
  const storedWorkItems = listStoredWorkItems(taskResponsesByProject, teamIssuesByTeam)
  const workItemByKey = new Map(storedWorkItems.map((workItem) => [
    createIssueCollaborationKey(workItem.teamId, workItem.id),
    workItem,
  ]))
  const criticalWorkItems = dependencies.flatMap((dependency) => [
    dependency.predecessor,
    dependency.successor,
  ]).filter((endpoint, index, endpoints) =>
    endpoints.findIndex((candidate) =>
      candidate.teamId === endpoint.teamId && candidate.workItemId === endpoint.workItemId
    ) === index
  )
  const affectedProjects = criticalWorkItems.flatMap((endpoint) => {
    const workItem = workItemByKey.get(
      createIssueCollaborationKey(endpoint.teamId, endpoint.workItemId),
    )
    return workItem?.assignedProjectId
      ? [{ projectId: workItem.assignedProjectId, teamId: workItem.teamId }]
      : []
  }).filter((project, index, projects) => projects.findIndex((candidate) =>
    candidate.teamId === project.teamId && candidate.projectId === project.projectId
  ) === index)

  return {
    schemaVersion: PLANNING_SCHEMA_VERSION,
    revision,
    entities: [],
    dependencies: [],
    workItemDependencies: structuredClone([...dependencies]),
    workItemLinks: [],
    workItems: storedWorkItems.map((workItem) => ({
      dueDate: workItem.dueDate,
      id: workItem.id,
      projectId: workItem.assignedProjectId,
      revision: workItem.revision,
      schedule: structuredClone(workItem.schedule),
      statusCategory: workItem.statusCategory,
      teamId: workItem.teamId,
      title: workItem.title,
    })),
    updateTargets: [],
    criticalPath: {
      entityIds: [],
      slackByEntityId: {},
      totalDurationDays: 0,
    },
    capacity: {
      level: 'normal',
      liveRowCount: dependencies.length,
      liveRowCapacity: 20_000,
      warningRowCount: 16_000,
      liveByteCount: 12_000,
      liveByteCapacity: 24_000_000,
      warningByteCount: 19_200_000,
    },
    workItemDependencySummary: {
      affectedMilestoneIds: [],
      affectedProjects,
      conflicts: structuredClone([...conflicts]),
      criticalPath: {
        slackByWorkItemKey: Object.fromEntries(criticalWorkItems.map((endpoint) => [
          `${endpoint.teamId}/${endpoint.workItemId}`,
          0,
        ])),
        totalDurationDays: 0,
        workItems: structuredClone(criticalWorkItems),
      },
      unresolvedBlockerCount: dependencies.filter((dependency) => {
        const predecessor = workItemByKey.get(createIssueCollaborationKey(
          dependency.predecessor.teamId,
          dependency.predecessor.workItemId,
        ))
        return predecessor?.statusCategory !== 'completed'
      }).length,
    },
    updatedAt: '2026-07-12T12:00:00.000Z',
  }
}

/**
 * Creates one revision-bound direct plus dependency-cascade schedule preview.
 *
 * @param taskResponsesByProject - Project-scoped canonical Work Item stores.
 * @param teamIssuesByTeam - Team-scoped canonical Work Item stores.
 * @param dependencies - Canonical dependency graph used for propagation.
 * @param conflicts - Authoritative conflicts that block confirmation.
 * @param relationGraphRevision - Team relation graph revision observed by the preview.
 * @param planningRevision - Planning graph revision observed by the preview.
 * @param teamId - Team that owns the direct Work Item.
 * @param issueId - Direct Work Item identifier.
 * @param operation - Schedule operation being previewed.
 * @returns Contract-valid preview used by both preview and confirm E2E routes.
 */
function createMockScheduleChangePreview(
  taskResponsesByProject: Record<string, CanonicalWorkItem[]>,
  teamIssuesByTeam: Record<string, TeamIssue[]>,
  dependencies: readonly WorkItemScheduleDependency[],
  conflicts: readonly WorkItemScheduleDependencyConflict[],
  relationGraphRevision: number,
  planningRevision: number,
  teamId: string,
  issueId: string,
  operation: WorkItemScheduleOperation,
): WorkItemScheduleChangePreview {
  const directWorkItem = findStoredWorkItem(
    taskResponsesByProject,
    teamIssuesByTeam,
    teamId,
    issueId,
  )
  if (!directWorkItem) {
    throw new Error(`Missing mocked Work Item: ${teamId}/${issueId}`)
  }

  const directAfter = applyMockWorkItemScheduleOperation(directWorkItem.schedule, operation)
  const impacts: WorkItemScheduleImpact[] = [{
    after: directAfter,
    before: structuredClone(directWorkItem.schedule),
    dateDeltaDays: calculateMockScheduleDelta(directWorkItem.schedule, directAfter),
    expectedRevision: directWorkItem.revision,
    kind: 'direct',
    teamId,
    workItemId: issueId,
  }]
  const pendingImpacts = [...impacts]
  const impactedKeys = new Set([createIssueCollaborationKey(teamId, issueId)])

  while (pendingImpacts.length > 0) {
    const predecessorImpact = pendingImpacts.shift()
    if (!predecessorImpact) {
      continue
    }
    const outgoingDependencies = dependencies.filter((dependency) =>
      dependency.predecessor.teamId === predecessorImpact.teamId &&
      dependency.predecessor.workItemId === predecessorImpact.workItemId
    )

    for (const dependency of outgoingDependencies) {
      const successorKey = createIssueCollaborationKey(
        dependency.successor.teamId,
        dependency.successor.workItemId,
      )
      if (impactedKeys.has(successorKey)) {
        continue
      }
      const successor = findStoredWorkItem(
        taskResponsesByProject,
        teamIssuesByTeam,
        dependency.successor.teamId,
        dependency.successor.workItemId,
      )
      if (!successor) {
        continue
      }
      const successorAfter = applyMockDependencyCascade(
        predecessorImpact.after,
        successor.schedule,
        dependency,
      )
      if (!successorAfter || schedulesAreEqual(successor.schedule, successorAfter)) {
        continue
      }
      const successorImpact = {
        after: successorAfter,
        before: structuredClone(successor.schedule),
        dateDeltaDays: calculateMockScheduleDelta(successor.schedule, successorAfter),
        dependencyId: dependency.id,
        expectedRevision: successor.revision,
        kind: 'dependency' as const,
        teamId: successor.teamId,
        workItemId: successor.id,
      }
      impacts.push(successorImpact)
      pendingImpacts.push(successorImpact)
      impactedKeys.add(successorKey)
    }
  }

  const affectedProjects = impacts.flatMap((impact) => {
    const workItem = findStoredWorkItem(
      taskResponsesByProject,
      teamIssuesByTeam,
      impact.teamId,
      impact.workItemId,
    )
    return workItem?.assignedProjectId
      ? [{ projectId: workItem.assignedProjectId, teamId: impact.teamId }]
      : []
  }).filter((project, index, projects) => projects.findIndex((candidate) =>
    candidate.projectId === project.projectId && candidate.teamId === project.teamId
  ) === index)
  return {
    affectedMilestoneIds: [],
    affectedProjects,
    conflicts: structuredClone([...conflicts]),
    evaluatedRevisions: impacts.map((impact) => ({
      expectedRevision: impact.expectedRevision,
      teamId: impact.teamId,
      workItemId: impact.workItemId,
    })),
    expectedRevision: directWorkItem.revision,
    impacts,
    planningRevision,
    relationGraphRevision,
    requiresConfirmation: true,
    warnings: [],
  }
}

/**
 * Applies one dependency anchor rule to a successor schedule for deterministic E2E propagation.
 *
 * @param predecessorSchedule - Proposed predecessor schedule.
 * @param successorSchedule - Current successor schedule.
 * @param dependency - Dependency whose type and lead/lag select the anchors.
 * @returns Shifted successor schedule, or no value when either anchor is unscheduled.
 */
function applyMockDependencyCascade(
  predecessorSchedule: WorkItemSchedule,
  successorSchedule: WorkItemSchedule,
  dependency: WorkItemScheduleDependency,
): WorkItemSchedule | undefined {
  const predecessorAnchor = dependency.type === 'start-to-start' ||
      dependency.type === 'start-to-finish'
    ? 'start'
    : 'finish'
  const successorAnchor = dependency.type === 'finish-to-finish' ||
      dependency.type === 'start-to-finish'
    ? 'finish'
    : 'start'
  const predecessorDate = resolveMockScheduleAnchor(predecessorSchedule, predecessorAnchor)
  const successorDate = resolveMockScheduleAnchor(successorSchedule, successorAnchor)

  if (!predecessorDate || !successorDate) {
    return undefined
  }
  const dependencyDate = addMockScheduleDays(predecessorDate, dependency.lagDays)
  const targetDate = applyMockScheduleConstraint(
    dependencyDate,
    dependency.constraint?.anchor === successorAnchor ? dependency.constraint : undefined,
  )
  const offsetDays = differenceMockScheduleDays(successorDate, targetDate)

  switch (successorSchedule.mode) {
    case 'unscheduled':
      return undefined
    case 'due-date':
      return { ...structuredClone(successorSchedule), dueDate: targetDate }
    case 'milestone':
      return {
        ...structuredClone(successorSchedule),
        endDate: targetDate,
        startDate: targetDate,
      }
    case 'date-range':
      return {
        ...structuredClone(successorSchedule),
        endDate: addMockScheduleDays(successorSchedule.endDate, offsetDays),
        startDate: addMockScheduleDays(successorSchedule.startDate, offsetDays),
      }
  }
}

/**
 * Applies a matching explicit constraint to one dependency-derived date.
 *
 * @param dependencyDate - Date selected by dependency anchors and lead/lag.
 * @param constraint - Optional constraint for the same successor anchor.
 * @returns Date after enforcing the constraint kind.
 */
function applyMockScheduleConstraint(
  dependencyDate: string,
  constraint: WorkItemScheduleDependency['constraint'],
): string {
  if (!constraint || constraint.kind === 'on') {
    return constraint?.date ?? dependencyDate
  }
  if (constraint.kind === 'not-before') {
    return dependencyDate.localeCompare(constraint.date) < 0 ? constraint.date : dependencyDate
  }
  return dependencyDate.localeCompare(constraint.date) > 0 ? constraint.date : dependencyDate
}

/**
 * Resolves a scheduled Work Item's start or finish anchor.
 *
 * @param schedule - Canonical schedule to inspect.
 * @param anchor - Boundary required by a dependency type.
 * @returns ISO date-only boundary, or no value for an unscheduled Work Item.
 */
function resolveMockScheduleAnchor(
  schedule: WorkItemSchedule,
  anchor: 'start' | 'finish',
): string | undefined {
  switch (schedule.mode) {
    case 'unscheduled':
      return undefined
    case 'due-date':
      return schedule.dueDate
    case 'milestone':
      return schedule.startDate
    case 'date-range':
      return anchor === 'start' ? schedule.startDate : schedule.endDate
  }
}

/**
 * Calculates primary-date movement between two schedules for preview metadata.
 *
 * @param before - Schedule before the operation.
 * @param after - Schedule after the operation.
 * @returns Signed calendar-day delta, or zero when either schedule is unscheduled.
 */
function calculateMockScheduleDelta(
  before: WorkItemSchedule,
  after: WorkItemSchedule,
): number {
  const beforeDate = resolveMockScheduleAnchor(before, 'finish')
  const afterDate = resolveMockScheduleAnchor(after, 'finish')
  return beforeDate && afterDate ? differenceMockScheduleDays(beforeDate, afterDate) : 0
}

/**
 * Compares two detached schedule values in deterministic mock code.
 *
 * @param left - First canonical schedule.
 * @param right - Second canonical schedule.
 * @returns True when both serialized schedules are structurally equal.
 */
function schedulesAreEqual(left: WorkItemSchedule, right: WorkItemSchedule): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * E2E mock の Team Issue を同じ team/id の最新 revision へ置き換えます。
 *
 * @param teamIssuesByTeam - team ごとの保存済み Issue mock です。
 * @param teamId - 更新対象の team ID です。
 * @param issue - 保存する最新 Issue です。
 */
function replaceStoredTeamIssue(
  teamIssuesByTeam: Record<string, TeamIssue[]>,
  teamId: string,
  issue: TeamIssue,
) {
  const issues = teamIssuesByTeam[teamId] ?? []
  const issueIndex = issues.findIndex((candidate) => candidate.id === issue.id)

  if (issueIndex >= 0) {
    issues[issueIndex] = issue
    return
  }

  teamIssuesByTeam[teamId] = [...issues, issue]
}

/**
 * Applies one schedule operation in the browser API mock.
 *
 * The production calendar rules are covered by server domain tests; this mock only preserves the
 * operation semantics needed to verify that browser interactions preview and persist canonical data.
 *
 * @param schedule - Current canonical schedule held by the mock API.
 * @param operation - Preview operation posted by the browser.
 * @returns The deterministic schedule returned by the mock preview endpoint.
 */
function applyMockWorkItemScheduleOperation(
  schedule: WorkItemSchedule,
  operation: WorkItemScheduleOperation,
): WorkItemSchedule {
  if (operation.type === 'replace') {
    return structuredClone(operation.schedule)
  }
  if (operation.type === 'resize') {
    if (schedule.mode !== 'date-range') {
      return structuredClone(schedule)
    }
    return {
      ...structuredClone(schedule),
      durationDays: Math.max(
        1,
        differenceMockScheduleDays(schedule.startDate, operation.endDate) + 1,
      ),
      endDate: operation.endDate,
    }
  }

  switch (schedule.mode) {
    case 'unscheduled':
      return structuredClone(schedule)
    case 'due-date':
      return { ...structuredClone(schedule), dueDate: operation.targetDate }
    case 'milestone':
      return {
        ...structuredClone(schedule),
        endDate: operation.targetDate,
        startDate: operation.targetDate,
      }
    case 'date-range': {
      const offsetDays = differenceMockScheduleDays(schedule.startDate, operation.targetDate)
      return {
        ...structuredClone(schedule),
        endDate: addMockScheduleDays(schedule.endDate, offsetDays),
        startDate: operation.targetDate,
      }
    }
  }
}

/**
 * Adds UTC calendar days for deterministic browser mock responses.
 *
 * @param date - ISO date-only value.
 * @param days - Signed calendar-day offset.
 * @returns Shifted ISO date-only value.
 */
function addMockScheduleDays(date: string, days: number): string {
  const instant = new Date(`${date}T00:00:00.000Z`)
  instant.setUTCDate(instant.getUTCDate() + days)
  return instant.toISOString().slice(0, 10)
}

/**
 * Calculates a signed UTC calendar-day difference for the browser mock.
 *
 * @param startDate - Start ISO date-only value.
 * @param endDate - End ISO date-only value.
 * @returns Signed number of calendar days from start to end.
 */
function differenceMockScheduleDays(startDate: string, endDate: string): number {
  const start = new Date(`${startDate}T00:00:00.000Z`).getTime()
  const end = new Date(`${endDate}T00:00:00.000Z`).getTime()
  return Math.round((end - start) / 86_400_000)
}

/**
 * Projects a canonical schedule into the derived deadline stored by the browser mock.
 *
 * @param schedule - Canonical schedule persisted by the mocked Work Item API.
 * @returns Its final scheduled date, or an empty value for explicitly unscheduled work.
 */
function projectMockScheduleDueDate(schedule: WorkItemSchedule): string {
  switch (schedule.mode) {
    case 'unscheduled':
      return ''
    case 'due-date':
      return schedule.dueDate
    case 'date-range':
    case 'milestone':
      return schedule.endDate
  }
}

/**
 * Dispatches a native schedule-card drag with one render frame between drag start and drop.
 *
 * React must commit the dragged task identity before the destination handles the drop event. This
 * mirrors a real pointer drag while keeping the E2E independent from layout-sensitive mouse paths.
 *
 * @param page - Playwright page owning the native `DataTransfer` object.
 * @param source - Draggable Calendar task card.
 * @param target - Calendar date or unscheduled bucket receiving the card.
 */
async function dragScheduleCard(page: Page, source: Locator, target: Locator): Promise<void> {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())

  try {
    await source.dispatchEvent('dragstart', { dataTransfer })
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    }))
    await target.dispatchEvent('dragover', { dataTransfer })
    await target.dispatchEvent('drop', { dataTransfer })
    await source.dispatchEvent('dragend', { dataTransfer })
  } finally {
    await dataTransfer.dispose()
  }
}

/**
 * Fixes the browser clock inside the June 2026 schedule fixtures.
 *
 * The Project calendar opens on the current month and the Gantt on a period starting at it,
 * so tests that use the June fixtures open those periods by fixing today.
 *
 * @param page - Browser page whose clock is fixed.
 */
async function setScheduleFixtureClock(page: Page) {
  await page.clock.setFixedTime(new Date('2026-06-05T03:00:00.000Z'))
}

const ganttDropBottomOffset = 12

/**
 * Uses Playwright's real pointer drag sequence to drop a Gantt control on one visible date.
 *
 * @param page - Browser page containing the Gantt timeline.
 * @param source - Draggable bar or resize handle.
 * @param timeline - Complete row timeline receiving the bubbled native drop.
 * @param date - Exact daily column on which the pointer is released.
 */
async function dragGanttControlToDate(
  page: Page,
  source: Locator,
  timeline: Locator,
  date: string,
): Promise<void> {
  const column = page.getByRole('columnheader', { exact: true, name: date })
  await source.scrollIntoViewIfNeeded()
  const [columnBounds, sourceBounds, timelineBounds] = await Promise.all([
    column.boundingBox(),
    source.boundingBox(),
    timeline.boundingBox(),
  ])

  if (!columnBounds || !sourceBounds || !timelineBounds) {
    throw new Error(`Gantt drag target is not visible: ${date}`)
  }

  const sourceX = sourceBounds.x + sourceBounds.width / 2
  const sourceY = sourceBounds.y + sourceBounds.height / 2
  const targetX = columnBounds.x + columnBounds.width / 2
  const targetY = timelineBounds.y + timelineBounds.height - ganttDropBottomOffset
  const sourceReceivesPointer = await source.evaluate((element, point) => {
    const hitTarget = document.elementFromPoint(point.x, point.y)
    return element === hitTarget || (hitTarget !== null && element.contains(hitTarget))
  }, { x: sourceX, y: sourceY })
  if (!sourceReceivesPointer) {
    throw new Error(`Gantt drag source is covered: ${date}`)
  }

  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())

  try {
    await source.dispatchEvent('dragstart', {
      clientX: sourceX,
      clientY: sourceY,
      dataTransfer,
    })
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve())
    }))
    await timeline.dispatchEvent('dragover', {
      clientX: targetX,
      clientY: targetY,
      dataTransfer,
    })
    await timeline.dispatchEvent('drop', {
      clientX: targetX,
      clientY: targetY,
      dataTransfer,
    })
    await source.dispatchEvent('dragend', {
      clientX: targetX,
      clientY: targetY,
      dataTransfer,
    })
  } finally {
    await dataTransfer.dispose()
  }
}

/**
 * Verifies one persisted date-range schedule across every task planning surface.
 *
 * @param page - Playwright page showing the Refero task workspace.
 * @param startDate - Expected inclusive schedule start.
 * @param endDate - Expected inclusive schedule end.
 */
async function expectWireframeScheduleAcrossTaskViews(
  page: Page,
  startDate: string,
  endDate: string,
): Promise<void> {
  const dateRangeText = `${startDate} – ${endDate}`
  const scheduleText = `期間: ${dateRangeText}`

  await page.getByRole('tab', { name: 'テーブル', exact: true }).click()
  await expect(page.getByTestId('task-row-wireframe')).toContainText(scheduleText)

  await page.getByTestId('task-open-detail-wireframe').click()
  const detailPane = page.getByTestId('task-detail-pane')

  await expect(detailPane.locator('select[name="scheduleMode"]')).toHaveValue('date-range')
  await expect(detailPane.locator('input[name="scheduleStartDate"]')).toHaveValue(startDate)
  await expect(detailPane.locator('input[name="scheduleEndDate"]')).toHaveValue(endDate)
  await detailPane.getByTestId('task-detail-close').click()

  await page.getByRole('tab', { name: 'ボード', exact: true }).click()
  await expect(page.getByTestId('project-task-card-wireframe')).toContainText(scheduleText)

  await page.getByRole('tab', { name: '期限順', exact: true }).click()
  const ganttBar = page.getByTestId('task-gantt-bar-wireframe')
  const ganttRow = page.locator('article').filter({ has: ganttBar })

  await expect(ganttRow.locator('select[id^="gantt-mode-"]')).toHaveValue('date-range')
  await expect(ganttRow.locator('input[id^="gantt-start-"]')).toHaveValue(startDate)
  await expect(ganttRow.locator('input[id^="gantt-end-"]')).toHaveValue(endDate)

  await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
  const calendarCard = page.getByTestId('task-calendar-item-wireframe')

  await expect(calendarCard).toContainText('期間')
  await expect(calendarCard).toContainText(dateRangeText)
}

/**
 * E2E mock の canonical Work Item を保存元の project または Team store で更新します。
 *
 * @param taskResponsesByProject - project ごとの canonical Work Item mock です。
 * @param teamIssuesByTeam - Team ごとの canonical Work Item mock です。
 * @param teamId - 更新対象の Team ID です。
 * @param issue - 保存する最新 Work Item です。
 */
function replaceStoredWorkItem(
  taskResponsesByProject: Record<string, CanonicalWorkItem[]>,
  teamIssuesByTeam: Record<string, TeamIssue[]>,
  teamId: string,
  issue: TeamIssue,
) {
  for (const [projectId, projectIssues] of Object.entries(taskResponsesByProject)) {
    const issueIndex = projectIssues.findIndex(
      (candidate) => candidate.teamId === teamId && candidate.id === issue.id,
    )

    if (issueIndex < 0) {
      continue
    }

    if (issue.assignedProjectId === projectId) {
      projectIssues[issueIndex] = issue
      return
    }

    projectIssues.splice(issueIndex, 1)
    if (issue.assignedProjectId) {
      taskResponsesByProject[issue.assignedProjectId] = [
        ...(taskResponsesByProject[issue.assignedProjectId] ?? []),
        issue,
      ]
    } else {
      replaceStoredTeamIssue(teamIssuesByTeam, teamId, issue)
    }
    return
  }

  replaceStoredTeamIssue(teamIssuesByTeam, teamId, issue)
}

/**
 * Checks that the Team Issue create form fits the list column, which fills the page while no
 * Work Item is open.
 *
 * @param page - Playwright page to inspect.
 */
async function expectTeamIssueCreateFormInsideViewport(page: Page) {
  await page.waitForSelector('[data-testid="create-issue-form"]', { state: 'visible' })

  const result = await page.evaluate(() => {
    const createForm = document.querySelector('[data-testid="create-issue-form"]')
    if (!createForm) return { formOverflows: ['missing create form'], pageOverflows: false }
    const viewportWidth = document.documentElement.clientWidth
    const formOverflows = Array.from(createForm.querySelectorAll<HTMLElement>('input, select, textarea, button'))
      .filter((element) => element.getClientRects().length > 0)
      .flatMap((element) => {
        const rect = element.getBoundingClientRect()
        return rect.left < -1 || rect.right > viewportWidth + 1
          ? [`${element.tagName.toLowerCase()} ${Math.round(rect.left)}-${Math.round(rect.right)} outside 0-${viewportWidth}`]
          : []
      })
    return { formOverflows, pageOverflows: document.documentElement.scrollWidth > viewportWidth + 1 }
  })

  expect(result.formOverflows).toEqual([])
  expect(result.pageOverflows).toBe(false)
}

/**
 * タスク作成パネルと詳細ペインが split-pane の範囲内に収まっていることを検証します。
 *
 * @param page - レイアウト検証対象の Playwright page です。
 */
async function expectTaskSplitPaneLayoutToStayInsideColumns(page: Page) {
  await page.waitForSelector('[data-testid="create-task-form"]', { state: 'visible' })
  await page.waitForSelector('[data-testid="task-detail-pane"]', { state: 'visible' })

  const result = await page.evaluate(() => {
    const createForm = document.querySelector('[data-testid="create-task-form"]')
    const detailPane = document.querySelector('[data-testid="task-detail-pane"]')

    if (!createForm || !detailPane) {
      return {
        detailOverflows: ['missing detail pane or create form'],
        formOverflows: ['missing detail pane or create form'],
      }
    }

    const detailRect = detailPane.getBoundingClientRect()
    const formControls = Array.from(createForm.querySelectorAll('input, select, textarea, button'))
    const detailControls = Array.from(
      detailPane.querySelectorAll<HTMLElement>('input, select, textarea, button'),
    ).filter((element) => element.getClientRects().length > 0)
    const formOverflows = formControls.flatMap((element) => {
      const rect = element.getBoundingClientRect()

      return rect.right > detailRect.left + 1 && detailRect.top < rect.bottom && rect.top < detailRect.bottom
        ? [`${element.tagName.toLowerCase()} ${Math.round(rect.right)} > ${Math.round(detailRect.left)}`]
        : []
    })
    const detailOverflows = detailControls.flatMap((element) => {
      const rect = element.getBoundingClientRect()

      return rect.left < detailRect.left - 1 || rect.right > detailRect.right + 1
        ? [`${element.tagName.toLowerCase()} "${element.getAttribute('aria-label') ?? element.textContent?.trim() ?? ''}" ${Math.round(rect.left)}-${Math.round(rect.right)} outside ${Math.round(detailRect.left)}-${Math.round(detailRect.right)}`]
        : []
    })

    return { detailOverflows, formOverflows }
  })

  expect(result.formOverflows).toEqual([])
  expect(result.detailOverflows).toEqual([])
}

/**
 * Verifies the shared authenticated shell rendered by a direct Workspace route.
 *
 * @param page - Playwright page opened on a Workspace route.
 * @param title - Localized route title shown in the shell header.
 * @returns The visible desktop sidebar for route-specific navigation assertions.
 */
async function expectWorkspaceRouteShell(page: Page, title: string): Promise<Locator> {
  const shell = page.locator('main.workbench-shell')
  const sidebar = shell.locator('aside[aria-label="メインサイドバー"]:visible')

  await expect(shell).toBeVisible()
  await expect(sidebar).toBeVisible()
  await expect(
    shell.getByRole('heading', { level: 1, name: title, exact: true }),
  ).toBeVisible()
  await expect(shell.getByRole('button', { name: 'ログアウト', exact: true })).toBeVisible()
  await expect(page).toHaveTitle(`${title} | mukuroji`)

  return sidebar
}

/**
 * Stops the editor's interval reads of the notes, which SWR skips while the page is hidden, so
 * each read a test answers comes from the flow under test.
 *
 * @param page - Page showing the editor.
 */
async function stopDocumentPolling(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  })
}

/**
 * Answers the reads of the Project's meeting notes from the documents tab and from the Document
 * editor, always with the notes as they are now.
 *
 * @param page - Page under test.
 * @param notes - Returns the stored notes.
 */
async function routeNotesForEditor(page: Page, notes: () => unknown) {
  await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
    await route.fulfill({ json: { nodes: [notes()] } })
  })
  await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
    await route.fulfill({ json: { document: notes() } })
  })
  // The editor's own reads of the notes.
  const documentPath = '/api/documents/refero-weekly'
  await page.route((url) => url.pathname === `${documentPath}/versions`, (route) => route.fulfill({ json: { versions: [] } }))
  await page.route((url) => url.pathname === `${documentPath}/comments`, (route) => route.fulfill({ json: { comments: [] } }))
  await page.route((url) => url.pathname === `${documentPath}/shares`, (route) =>
    route.fulfill({ json: { memberShares: [], publicShares: [] } }))
  await page.route((url) => url.pathname.startsWith(`${documentPath}/presence`), (route) =>
    route.fulfill({ json: { presences: [] } }))
  await page.route((url) => url.pathname === `${documentPath}/recent`, (route) => route.fulfill({ status: 204 }))
  await page.route((url) => url.pathname === `${documentPath}/realtime/tickets`, (route) =>
    route.fulfill({ status: 503, json: { code: 'RealtimeUnavailable', message: 'Unavailable.' } }))
  await page.route((url) => url.pathname === '/api/documents/recent', (route) => route.fulfill({ json: { documents: [] } }))
  await page.route(
    (url) => url.pathname === '/api/documents' && !url.searchParams.has('projectId'),
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({ json: { nodes: [notes()] } })
    },
  )
}

test.describe('authenticated task page', () => {
  test.beforeEach(async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
  })

  test('ホームは対応待ちを先頭に並べ、行の操作でその場で片付ける', async ({ page }) => {
    const requestCounts = getMockRequestCounts(page)
    await page.goto('/home')

    const attention = page.getByTestId('home-group-attention')
    const blockedItem = attention.getByTestId('home-item-core-team-WI-194')
    const mentionItem = attention.getByTestId('home-item-core-team-WI-202')
    await expect(attention.locator('[data-testid^="home-item-"]').first()).toHaveAttribute(
      'data-testid',
      'home-item-core-team-WI-194',
    )
    await expect(blockedItem).toContainText('ブロッカー')
    await expect(blockedItem).toContainText('期限超過')
    await expect(page.getByTestId('home-group-mine')).toBeVisible()
    await expect(page.getByTestId('home-group-waiting')).toBeVisible()
    await expect(attention.locator('select')).toHaveCount(0)

    await blockedItem.getByRole('button', { name: 'あとで', exact: true }).click()
    await expect.poll(() => requestCounts.focusSnoozeUpdates).toBe(1)
    await expect(attention.getByTestId('home-item-core-team-WI-194')).toHaveCount(0)
    const snoozed = page.getByTestId('home-group-snoozed')
    await snoozed.locator('summary').click()
    await expect(snoozed.getByTestId('home-item-core-team-WI-194')).toBeVisible()
    await snoozed.getByTestId('home-item-core-team-WI-194').getByRole('button', { name: '戻す', exact: true }).click()
    await expect.poll(() => requestCounts.focusSnoozeUpdates).toBe(2)
    await expect(attention.getByTestId('home-item-core-team-WI-194')).toBeVisible()

    await mentionItem.getByRole('button', { name: '返信する', exact: true }).click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&issueId=WI-202')
  })

  test('ホームは自分のタスクで動いているエージェントを判断待ちから並べ、押すとタスクを開く', async ({ page }) => {
    const [processing, decision] = [factoryBoardFixture.items[0], factoryBoardFixture.items[3]]
    if (!processing?.run || !decision?.run) throw new Error('Expected active fixture runs.')
    await page.route(/.*\/api\/teams\/[^/]+\/agent-runs$/, async (route) => {
      const mine = { assigneeUserId: 'demo@example.com', assigneeEmail: 'demo@example.com' }
      await route.fulfill({
        status: 200,
        json: {
          ...factoryBoardFixture,
          // The run started an hour before the board was read.
          items: [
            { ...processing, workItem: { ...processing.workItem, ...mine } },
            { ...decision, workItem: { ...decision.workItem, ...mine } },
            factoryBoardFixture.items[1],
          ],
        },
      })
    })
    await page.goto('/home')

    const agents = page.getByTestId('home-group-agents')
    await expect(agents.locator('[data-testid^="home-agent-"]')).toHaveCount(2)
    const first = agents.locator('[data-testid^="home-agent-"]').first()
    await expect(first).toContainText('判断待ち')
    await expect(first).toContainText('Kiro · 60 分')
    await first.getByRole('button').click()
    await expect(page).toHaveURL(new RegExp(`/teams/[^/]+/issues\\?issueId=${decision.workItem.id}$`))
  })

  test('ホームの通知は未読だけを出し、開くと既読にして対象へ移る', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      notifications: [
        {
          eventId: 'event-home-assigned',
          eventType: 'work-item.assigned',
          id: 'notification-home-assigned',
          issueId: 'wireframe',
          occurredAt: '2026-08-09T04:21:00.000Z',
          projectId: 'refero',
          reasons: ['assignee'],
          state: 'unread',
          summary: 'この Work Item の担当者に設定されました。',
          teamId: 'core-team',
          title: 'ワイヤーフレーム',
        },
        {
          eventId: 'event-home-read',
          eventType: 'work-item.status-changed',
          id: 'notification-home-read',
          occurredAt: '2026-08-08T04:21:00.000Z',
          readAt: '2026-08-08T05:00:00.000Z',
          reasons: ['watcher'],
          state: 'read',
          title: '既読の通知',
        },
      ],
    })
    const requestCounts = getMockRequestCounts(page)
    await page.goto('/home')

    const group = page.getByTestId('home-group-notifications')
    await expect(group.getByTestId('home-notification-notification-home-assigned')).toContainText('ワイヤーフレーム')
    await expect(group).not.toContainText('既読の通知')
    await group.getByTestId('home-notification-notification-home-assigned').getByRole('button').click()
    await expect.poll(() => requestCounts.notificationUpdates).toBe(1)
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&issueId=wireframe&mode=list')
  })

  test('Issue #869: チームの分析でスコアカードと保存したレポートを確認できる', async ({ page }) => {
    const analytics = await mockAnalyticsReportsPage(page)
    await page.route('**/api/analytics/query', async (route) => {
      const input = route.request().postDataJSON() as AnalyticsQueryInput
      analytics.queryInputs.push(structuredClone(input))
      await route.fulfill({
        json: {
          snapshot: {
            ...structuredClone(analyticsSnapshotFixture),
            asOf: input.asOf,
            filter: input.filter,
            timeZone: input.timeZone,
            widgets: input.widgets.map((widget) => ({
              widgetId: widget.id,
              metric: widget.metric,
              definition: { key: widget.metric, version: 1, label: widget.title, unit: 'hours', description: '' },
              value: widget.id === 'lead-time' ? 52.5 : null,
              sampleSize: widget.id === 'lead-time' ? 18 : 0,
              series: [],
              groups: [],
              rows: [],
              warnings: [],
            })),
          },
        },
      })
    })

    await page.goto('/home')
    const sidebar = page.getByTestId('sidebar-team-core-team')
    await sidebar.getByRole('button', { name: '分析', exact: true }).click()
    await expect(page).toHaveURL(/\/teams\/core-team\/analytics$/)
    await expect(sidebar.getByRole('button', { name: '分析', exact: true })).toHaveAttribute('aria-current', 'page')

    const flow = page.getByTestId('team-scorecard-flow')
    await expect(flow).toContainText('依頼から完了までどれくらいかかったか')
    await expect(page.getByTestId('team-scorecard-answer-lead-time')).toContainText('18 件')
    await expect(page.getByTestId('team-scorecard').getByRole('alert')).toHaveCount(0)
    await expect(page.getByTestId('team-scorecard-economics')).toContainText('Work Item 1 件にいくらかかったか（中央値）')
    await expect.poll(() => analytics.queryInputs.at(-1)?.filter.teamIds).toEqual(['core-team'])

    await page.getByText('直近 90 日').click()
    await expect(page).toHaveURL(/days=90/)
    await expect.poll(() => analytics.queryInputs.length).toBeGreaterThanOrEqual(2)

    await page.getByTestId('team-analytics-tab-reports').click()
    await expect(page).toHaveURL(/view=reports/)
    const report = page.getByTestId('team-saved-report').first()
    await expect(report).toContainText('指標:')
    await report.getByRole('link', { name: '開いてスナップショットを見る' }).click()
    await expect(page).toHaveURL(/\/reports\?.*report=/)

    await page.goto('/teams/core-team/analytics?view=reports')
    await page.getByRole('link', { name: 'レポートを作成' }).click()
    await expect(page.getByTestId('analytics-builder')).toBeVisible()
    await expect(page).toHaveURL(/edit=1/)
    await expect(page).not.toHaveURL(/report=/)

    await page.goto('/teams/core-team/analytics?view=reports')
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByTestId('team-saved-report').first()).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })

  test('Issue #344: ホームに担当の見直し期限切れと判断待ちの変更要求を出し、登録簿を開ける', async ({ page }) => {
    const focusQueue: FocusQueueResponse = {
      ...structuredClone(focusQueueResponseFixture),
      projectLogEntries: [
        {
          id: 'project-log:core-team:refero:cr-export',
          teamId: 'core-team',
          projectId: 'refero',
          projectTitle: 'Refero',
          entryId: 'cr-export',
          kind: 'change-request',
          title: 'CSV 出力を範囲に追加',
          severity: 'medium',
          reason: 'decision-pending',
          deepLink: '/projects/refero/records?teamId=core-team',
        },
        {
          id: 'project-log:core-team:refero:risk-vendor',
          teamId: 'core-team',
          projectId: 'refero',
          projectTitle: 'Refero',
          entryId: 'risk-vendor',
          kind: 'risk',
          title: '主要部品のベンダー納期遅延',
          severity: 'high',
          reason: 'review-overdue',
          reviewDueDate: '2026-06-01',
          deepLink: '/projects/refero/records?teamId=core-team',
        },
      ],
    }
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, { focusQueue })
    await page.goto('/home')

    const projectLog = page.getByTestId('focus-project-log')
    await expect(projectLog.getByTestId('focus-project-log-entry')).toHaveCount(2)
    await expect(projectLog).toContainText('判断待ち')
    await expect(projectLog).toContainText('見直して期限を今日以降に更新するか、クローズすると消えます')
    await projectLog.getByRole('link', { name: '主要部品のベンダー納期遅延' }).click()
    await expect(page.getByTestId('project-raid-log')).toBeVisible()
    await expect(page).toHaveURL('/projects/refero/records?teamId=core-team')

    // A link opened before the current user loads still opens the log once that user is known.
    await page.route('**/api/auth/me', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      await route.fallback()
    })
    await page.goto('/projects/refero/records?teamId=core-team')
    await expect(page.getByTestId('project-raid-log')).toBeVisible()
  })

  test('Issue #871: スマホ幅で記録タブに決定の候補を出し、ドキュメントタブで止まっている項目を Work Item にできる', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [], viewer: { canEdit: true } } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [], viewer: { canEdit: true } } })
    })
    // Like the server, a dismissal is kept under the ID in its URL, and a dismissed candidate is
    // not read again; a dismissal of any other ID is refused.
    const dismissedIds: string[] = []
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-candidates(\/[^/]+\/dismiss)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const dismissedId = /decision-candidates\/([^/]+)\/dismiss$/u.exec(new URL(route.request().url()).pathname)?.[1]
        if (dismissedId !== 'cand-slack-1') {
          await route.fulfill({ status: 404, json: { code: 'DecisionCandidateNotFound' } })
          return
        }
        dismissedIds.push(dismissedId)
        await route.fulfill({ status: 204 })
        return
      }
      await route.fulfill({
        json: {
          teamId: 'core-team',
          projectId: 'refero',
          canEdit: true,
          truncated: false,
          candidates: dismissedIds.includes('cand-slack-1') ? [] : [{
            id: 'cand-slack-1',
            kind: 'slack-message',
            title: 'リリースは 7 月 1 日に決定しました',
            text: 'リリースは 7 月 1 日に決定しました',
            url: 'https://acme.slack.com/archives/C1/p1',
            place: '#refero',
            occurredAt: '2026-06-09T00:00:00.000Z',
          }],
        },
      })
    })

    await page.goto('/projects/refero/records?teamId=core-team')
    const candidates = page.getByTestId('project-decision-candidates')
    await expect(candidates.getByTestId('project-decision-candidate')).toContainText('リリースは 7 月 1 日に決定しました')
    await expect(page.getByTestId('project-raid-log')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await candidates.getByRole('button', { name: '見送る' }).click()
    await expect.poll(() => dismissedIds).toEqual(['cand-slack-1'])
    await expect(candidates).toHaveCount(0)
    // Read again, the server returns no candidate and none is shown.
    const reread = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname.endsWith('/projects/refero/decision-candidates'))
    await page.reload()
    const rereadBody: { candidates?: unknown[] } = await (await reread).json()
    expect(rereadBody.candidates).toEqual([])
    await expect(page.getByTestId('project-raid-log')).toBeVisible()
    await expect(candidates).toHaveCount(0)

    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    // The Document as stored now; a saved link adds its relation.
    let storedNotes = meetingNotes
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [storedNotes] } })
    })
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      await route.fulfill({ json: { document: storedNotes } })
    })
    await page.getByTestId('project-tab-documents').click()
    await expect(page).toHaveURL('/projects/refero/documents?teamId=core-team')
    const pending = page.getByTestId('project-documents-pending')
    await expect(pending.getByTestId('project-documents-action-item')).toContainText('Confirm rollout owner')
    await expect(page.getByTestId('project-documents-row')).toContainText('Refero 定例')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    // Like the server, the first create commits the Work Item under its key and body, and its
    // response is lost on the way back. A send with that key and body gets the same Work Item back;
    // any other send would be a second Work Item, which the mock refuses. The notes change just
    // before the retry returns, so every link must read their revision again.
    const creates = await mockLostWorkItemCreate(page, 'lost', () => {
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1 }
    })
    let linkAttempts = 0
    const linkBaseRevisions: number[] = []
    const linkedWorkItemIds: (string | undefined)[] = []
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      linkAttempts += 1
      const sent: ApplyDocumentOperationsInput = route.request().postDataJSON()
      linkBaseRevisions.push(sent.baseRevision)
      if (linkAttempts === 1) {
        // Another editor changes the notes after the failed link, so the retry must read them again.
        storedNotes = { ...storedNotes, revision: storedNotes.revision + 1 }
        await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
        return
      }
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation') {
        await route.fulfill({ status: 400, json: { code: 'InvalidDocumentOperation' } })
        return
      }
      // Like the server, a link based on any other revision than the stored one is refused.
      if (input.baseRevision !== storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = {
        ...storedNotes,
        revision: storedNotes.revision + 1,
        relations: [...storedNotes.relations, operation.relation],
      }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })
    await pending.getByTestId('project-documents-make-work-item').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText('Work Item を作成できませんでした')

    // After leaving the tab, the next create resends the same request and idempotency key without
    // building it again, so even an unreadable or changed Team configuration does not alter it.
    await page.route(/.*\/api\/teams\/core-team\/work-item-configuration$/, async (route) => {
      await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
    })
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await page.getByTestId('project-tab-records').click()
    await page.getByTestId('project-tab-documents').click()
    await pending.getByTestId('project-documents-make-work-item').click()
    // The first create may have gone through, so its details are locked and sent again unchanged.
    await expect(dialog.getByRole('status')).toContainText('同じ内容で送ります')
    await expect(dialog.getByLabel('タイトル', { exact: true })).toBeDisabled()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText('リンクに失敗しました')
    expect(creates.keys).toHaveLength(2)
    expect(creates.keys[0]).toEqual(expect.stringMatching(/\S/))
    expect(creates.keys[1]).toBe(creates.keys[0])
    expect(creates.bodies[1]).toBe(creates.bodies[0])
    expect(creates.stored).toBe(1)
    expect(creates.projectIds).toEqual(['refero'])

    // Leaving the tab and coming back only links the Work Item made before.
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await page.getByTestId('project-tab-records').click()
    await page.getByTestId('project-tab-documents').click()
    await pending.getByTestId('project-documents-make-work-item').click()
    await expect(dialog).toContainText('項目へのリンクだけをやり直します')
    await dialog.getByRole('button', { name: 'リンクをやり直す' }).click()
    await expect.poll(() => linkAttempts).toBe(2)
    // The failed link names the revision the notes reached after the create, and the retry the
    // one after the other editor's change.
    expect(linkBaseRevisions).toEqual([meetingNotes.revision + 1, meetingNotes.revision + 2])
    expect(creates.keys).toHaveLength(2)
    expect(creates.stored).toBe(1)
    // The retried link names the Work Item the first create stored, and the item now opens it.
    expect(linkedWorkItemIds).toEqual([`team/core-team/issue/${creates.storedId}`])
    const openWorkItem = pending.getByRole('link', { name: 'Work Item を開く' })
    await expect(openWorkItem).toBeVisible()
    expect(await openWorkItem.getAttribute('href')).toContain(encodeURIComponent(creates.storedId))
  })

  test('Issue #871: teamId のない記録タブを開け、メンバーを読めないと知らせ、決定ログに記録した候補を消す', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [], viewer: { canEdit: true } } })
    })
    // Like the server, a candidate drops out only once a saved decision names its URL as a source.
    // Saves go to `/decision-log/entries` only; the log itself is read from `/decision-log`.
    const savedSourceUrls: string[] = []
    const savedEntries: Record<string, unknown>[] = []
    let saves = 0
    let candidateReads = 0
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-log\/entries$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ status: 405, json: { code: 'MethodNotAllowed' } })
        return
      }
      const body: { entry: Record<string, unknown> & { sources?: { url: string }[] } } = route.request().postDataJSON()
      savedSourceUrls.push(...(body.entry.sources ?? []).map((source) => source.url))
      saves += 1
      const entry = {
        ...body.entry,
        id: `decision-${saves}`,
        recordedByMemberId: 'demo@example.com',
        revision: 1,
        createdAt: '2026-06-10T00:00:00.000Z',
        updatedAt: '2026-06-10T00:00:00.000Z',
      }
      savedEntries.push(entry)
      await route.fulfill({ status: 201, json: { teamId: 'core-team', projectId: 'refero', entry } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-log$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fulfill({ status: 405, json: { code: 'MethodNotAllowed' } })
        return
      }
      await route.fulfill({
        json: { teamId: 'core-team', projectId: 'refero', entries: savedEntries, viewer: { canEdit: true } },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-candidates$/, async (route) => {
      candidateReads += 1
      const candidateUrl = 'https://acme.slack.com/archives/C1/p1'
      await route.fulfill({
        json: {
          teamId: 'core-team',
          projectId: 'refero',
          canEdit: true,
          truncated: false,
          candidates: savedSourceUrls.some((url) => url === candidateUrl) ? [] : [{
            id: 'cand-slack-1',
            kind: 'slack-message',
            title: 'リリースは 7 月 1 日に決定しました',
            text: 'リリースは 7 月 1 日に決定しました',
            url: 'https://acme.slack.com/archives/C1/p1',
            place: '#refero',
            occurredAt: '2026-06-09T00:00:00.000Z',
          }],
        },
      })
    })
    let memberReads = 0
    await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
      memberReads += 1
      if (memberReads === 1) {
        await route.fulfill({ status: 500, json: { code: 'Unavailable' } })
        return
      }
      await route.fallback()
    })

    await page.goto('/projects/refero/records')
    const candidates = page.getByTestId('project-decision-candidates')
    await expect(candidates.getByTestId('project-decision-candidate')).toHaveCount(1)
    const membersError = page.getByTestId('project-records-members-error')
    await expect(membersError).toBeVisible()
    await membersError.getByRole('button', { name: '再読み込み' }).click()
    await expect(membersError).toHaveCount(0)

    const log = page.getByTestId('project-decision-log')
    // Saved without the candidate's URL, the candidate is read again and stays.
    await log.getByTestId('project-decision-log-add').click()
    await log.getByLabel('決定の要約').fill('別の決定')
    await log.getByLabel('決めた内容').fill('出典なし')
    const readsBeforeUnrelated = candidateReads
    await log.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(() => saves).toBe(1)
    await expect.poll(() => candidateReads).toBeGreaterThan(readsBeforeUnrelated)
    await expect(candidates.getByTestId('project-decision-candidate')).toHaveCount(1)
    await expect(log).toContainText('別の決定')

    // Recorded from the candidate, the decision carries its URL as a source, and the candidate
    // drops out.
    await candidates.getByRole('button', { name: '確かめて記録' }).click()
    const recordDialog = page.getByRole('dialog')
    await expect(recordDialog.getByLabel('URL', { exact: true })).toHaveValue('https://acme.slack.com/archives/C1/p1')
    await expect(recordDialog.getByLabel('決定の要約')).toHaveValue('リリースは 7 月 1 日に決定しました')
    await recordDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(() => saves).toBe(2)
    expect(savedSourceUrls).toEqual(['https://acme.slack.com/archives/C1/p1'])
    await expect(candidates.getByTestId('project-decision-candidate')).toHaveCount(0)
    await expect(log).toContainText('リリースは 7 月 1 日に決定しました')
    // Read again, the saved decision is still in the log.
    await page.reload()
    await expect(page.getByTestId('project-decision-log')).toContainText('リリースは 7 月 1 日に決定しました')
  })

  test('Issue #871: ページ作成の応答が失われても、タブを離れて戻ったとき同じ key で送り直し、作られたページを開く', async ({ page }) => {
    const creates = await mockLostDocumentCreate(page, 'lost')

    await page.goto('/projects/refero/documents?teamId=core-team')
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await expect(page.getByText('ページを作成できませんでした。')).toBeVisible()
    await page.getByTestId('project-tab-records').click()
    await page.getByTestId('project-tab-documents').click()
    const opened = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith('/api/documents/doc-created-1') && response.status() === 200)
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await expect(page).toHaveURL(/\/documents\/doc-created-1/)
    // The stored page is read and shown, not an error.
    const openedBody: { document?: { id?: unknown } } = await (await opened).json()
    expect(openedBody.document?.id).toBe('doc-created-1')
    await expect(page.getByTestId('document-editor')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'ドキュメントを開けませんでした' })).toHaveCount(0)
    expect(creates.keys).toHaveLength(2)
    expect(creates.keys[0]).toEqual(expect.stringMatching(/\S/))
    expect(creates.keys[1]).toBe(creates.keys[0])
    expect(creates.bodies[1]).toBe(creates.bodies[0])
    expect(creates.stored).toBe(1)
  })

  test('Issue #871: ページ作成が読めない 201 応答を返しても、同じ内容と key で送り直し、作られたページを開く', async ({ page }) => {
    const creates = await mockLostDocumentCreate(page, 'unreadable')

    await page.goto('/projects/refero/documents?teamId=core-team')
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await expect(page.getByText('ページを作成できませんでした。')).toBeVisible()
    await page.getByTestId('project-tab-records').click()
    await page.getByTestId('project-tab-documents').click()
    const opened = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith('/api/documents/doc-created-1') && response.status() === 200)
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await expect(page).toHaveURL(/\/documents\/doc-created-1/)
    // The stored page is read and shown, not an error.
    const openedBody: { document?: { id?: unknown } } = await (await opened).json()
    expect(openedBody.document?.id).toBe('doc-created-1')
    await expect(page.getByTestId('document-editor')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'ドキュメントを開けませんでした' })).toHaveCount(0)
    expect(creates.keys).toHaveLength(2)
    expect(creates.keys[0]).toEqual(expect.stringMatching(/\S/))
    expect(creates.keys[1]).toBe(creates.keys[0])
    expect(creates.bodies[1]).toBe(creates.bodies[0])
    expect(creates.stored).toBe(1)
  })

  test('Issue #871: ページ作成の応答が失われたあと言語を変えたり断られたりしても、最初の内容と同じ key で送り直す', async ({ page }) => {
    const creates: { key: string | null, title: unknown }[] = []
    await page.route(/.*\/api\/documents$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      const body: unknown = route.request().postDataJSON()
      creates.push({
        key: await route.request().headerValue('idempotency-key'),
        title: typeof body === 'object' && body !== null && 'title' in body ? body.title : undefined,
      })
      // The first response is lost; the retry is refused, which does not settle the first.
      if (creates.length === 1) await route.abort('connectionreset')
      else await route.fulfill({ status: 409, json: { code: 'Conflict', message: 'Conflict' } })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await expect(page.getByText('ページを作成できませんでした。')).toBeVisible()
    await page.getByRole('button', { name: '設定' }).click()
    await page.locator('select').filter({ has: page.locator('option[value="en"]') }).first().selectOption('en')
    await page.goBack()
    await expect(page).toHaveURL(/\/projects\/refero\/documents/)
    await page.getByRole('button', { name: 'Create page' }).click()
    await expect.poll(() => creates.length).toBe(2)
    await expect(page.getByText('The page could not be created.')).toBeVisible()
    await page.getByRole('button', { name: 'Create page' }).click()
    await expect.poll(() => creates.length).toBe(3)
    expect(creates[0]?.key).toEqual(expect.stringMatching(/\S/))
    expect(creates[1]).toEqual(creates[0])
    expect(creates[2]).toEqual(creates[0])
    expect(creates[0]?.title).toBe('無題のページ')
  })

  test('Issue #871: ページ作成の応答を待つ間に言語を変えて送り直しても、最初の内容と同じ key のまま', async ({ page }) => {
    const creates: { key: string | null, title: unknown }[] = []
    let releaseFirst: (() => void) | undefined
    await page.route(/.*\/api\/documents$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      const body: unknown = route.request().postDataJSON()
      creates.push({
        key: await route.request().headerValue('idempotency-key'),
        title: typeof body === 'object' && body !== null && 'title' in body ? body.title : undefined,
      })
      // The first response is held until the language was changed and the create started again.
      if (creates.length === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
      await route.fulfill({ status: 503, json: { code: 'Unavailable', message: 'Unavailable.' } })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await expect.poll(() => creates.length).toBe(1)
    await page.getByRole('button', { name: '設定' }).click()
    await page.locator('select').filter({ has: page.locator('option[value="en"]') }).first().selectOption('en')
    await page.goBack()
    await expect(page).toHaveURL(/\/projects\/refero\/documents/)
    // Pressed again while the first create is unanswered, it waits for that create instead of
    // sending another.
    const createPage = page.getByRole('button', { name: 'Create page' })
    await createPage.click()
    await expect(createPage).toBeDisabled()
    await page.waitForTimeout(300)
    expect(creates).toHaveLength(1)
    releaseFirst?.()
    await expect(page.getByText('The page could not be created.')).toBeVisible()
    await createPage.click()
    await expect.poll(() => creates.length).toBe(2)
    await expect(page.getByText('The page could not be created.')).toBeVisible()
    expect(creates).toHaveLength(2)
    expect(creates[0]?.key).toEqual(expect.stringMatching(/\S/))
    expect(creates[0]?.title).toBe('無題のページ')
    expect(creates[1]).toEqual(creates[0])
  })

  test('Issue #871: ページを作ってタブに戻ると、作ったページが一覧に出る', async ({ page }) => {
    // Like the server, each page keeps the scope its create named, and a Project's list holds only
    // the pages of that Project.
    const created: { id: string; title: string; scope: unknown }[] = []
    // Once set, the Project's list is answered only after the test lets it go.
    let listHeld: Promise<void> | undefined
    let releaseList = () => {}
    await page.route(/.*\/api\/documents(?:\?.*)?$/, async (route) => {
      const request = route.request()
      if (request.method() === 'POST') {
        const body: { title?: unknown; scope?: unknown } = request.postDataJSON()
        const title = typeof body.title === 'string' ? body.title : ''
        const document = { ...documentRecordFixture, id: `doc-created-${created.length + 1}`, title, scope: body.scope }
        created.push({ id: document.id, title: document.title, scope: body.scope })
        await route.fulfill({ status: 201, json: { document } })
        return
      }
      const projectId = new URL(request.url()).searchParams.get('projectId')
      if (projectId) {
        if (listHeld) await listHeld
        await route.fulfill({
          json: {
            nodes: created
              .filter(({ scope }) =>
                typeof scope === 'object' && scope !== null &&
                'type' in scope && scope.type === 'project' &&
                'projectId' in scope && scope.projectId === projectId)
              .map((node) => ({ ...documentRecordFixture, ...node })),
            canCreate: true,
          },
        })
        return
      }
      await route.fallback()
    })
    const servedDetails: string[] = []
    await page.route(/.*\/api\/documents\/doc-created-\d+$/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-1) ?? ''
      const node = created.find((entry) => entry.id === id)
      if (!node) {
        await route.fulfill({ status: 404, json: { code: 'DocumentNotFound' } })
        return
      }
      if (!servedDetails.includes(id)) servedDetails.push(id)
      await route.fulfill({ json: { document: { ...documentRecordFixture, ...node } } })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    const rows = page.getByTestId('project-documents-row')
    await expect(page.getByText('このプロジェクトのドキュメントはまだありません。')).toBeVisible()
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await expect(page).toHaveURL(/\/documents\/doc-created-1/)
    expect(created.map(({ scope }) => scope)).toEqual([{ type: 'project', projectId: 'refero' }])
    // The new page itself is read; this suite does not mock the rest of the editor's requests.
    await expect.poll(() => servedDetails).toEqual(['doc-created-1'])
    // Going straight back shows the new page while the list is still being read again.
    listHeld = new Promise((resolve) => {
      releaseList = resolve
    })
    await page.goBack()
    await expect(page).toHaveURL(/\/projects\/refero\/documents/)
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText(created[0]?.title ?? 'missing')
    // Any list read made on the way back is still held, so the row came from the created page.
    releaseList()
    listHeld = undefined
    await expect(rows).toHaveCount(1)
  })

  test('Issue #871: 届かなかった作成の送り直しが入力の誤りで断られたら、内容を変えて作り直せる', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [meetingNotes] } })
    })
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      await route.fulfill({ json: { document: meetingNotes } })
    })
    // The first send never arrives, and its retry is refused as invalid, such as for a Work Item
    // Type archived meanwhile; the server answers a retry only after looking for a stored create.
    const keys: (string | null)[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      if (keys.length === 1) {
        await route.abort('connectionreset')
        return
      }
      await route.fulfill({ status: 400, json: { code: 'ArchivedWorkItemType', message: 'The Work Item Type is archived.' } })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    const pending = page.getByTestId('project-documents-pending')
    const dialog = page.getByRole('dialog')
    await pending.getByTestId('project-documents-make-work-item').click()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await pending.getByTestId('project-documents-make-work-item').click()
    await expect(dialog.getByLabel('タイトル', { exact: true })).toBeDisabled()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])

    // Nothing was made, so the dialog lets the details be changed again.
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await pending.getByTestId('project-documents-make-work-item').click()
    await expect(dialog.getByLabel('タイトル', { exact: true })).toBeEditable()
  })

  test('Issue #871: ページを作れない閲覧者にはページ作成を出さない', async ({ page }) => {
    await page.route(
      (url) => url.pathname === '/api/documents' && url.searchParams.get('projectId') === 'refero',
      async (route) => {
        await route.fulfill({ json: { nodes: [], canCreate: false } })
      },
    )

    const listed = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === '/api/documents' && url.searchParams.get('projectId') === 'refero'
    })
    await page.goto('/projects/refero/documents?teamId=core-team')
    await listed
    // The list is read and shown before the button's absence is checked.
    await expect(page.getByTestId('project-documents')).toContainText('このプロジェクトのドキュメントはまだありません。')
    await expect(page.getByRole('button', { name: 'ページを作成' })).toHaveCount(0)
  })

  test('Issue #871: ページ作成の途中でタブを離れると、作成が終わっても作ったページへ移らない', async ({ page }) => {
    let releaseCreate = () => {}
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    let answered = false
    await page.route(/.*\/api\/documents$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await createReleased
      await route.fulfill({
        status: 201,
        json: { document: { ...documentRecordFixture, id: 'doc-created-1', title: '離れた間に作ったページ', scope: { type: 'project', projectId: 'refero' } } },
      })
      answered = true
    })
    // Once the create has answered, the list is not read again, so the created page can only be
    // listed from what the finished create added.
    await page.route(/.*\/api\/documents\?.*$/, async (route) => {
      if (!answered) {
        await route.fallback()
        return
      }
      await new Promise<void>(() => {})
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await page.getByTestId('project-tab-records').click()
    await expect(page).toHaveURL(/\/projects\/refero\/records/)
    await expect(page.getByTestId('project-records')).toBeVisible()
    releaseCreate()
    await expect.poll(() => answered).toBe(true)

    // The documents tab lists the page the create added, so the create has finished, and it
    // did not open that page.
    await page.getByTestId('project-tab-documents').click()
    await expect(page.getByTestId('project-documents')).toContainText('離れた間に作ったページ')
    await expect(page).toHaveURL(/\/projects\/refero\/documents/)
  })

  test('Issue #871: ページ作成の途中で選んだタブを読み込んでいる間に作成が終わっても、作ったページへ移らない', async ({ page }) => {
    let releaseCreate = () => {}
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    await page.route(/.*\/api\/documents$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await createReleased
      await route.fulfill({
        status: 201,
        json: { document: { ...documentRecordFixture, id: 'doc-created-1', title: '読み込み中に作ったページ', scope: { type: 'project', projectId: 'refero' } } },
      })
    })
    // The records tab's code is held, so the documents tab stays shown while the move to it is
    // still pending.
    let recordsCodeRequested = false
    let releaseRecordsCode = () => {}
    const recordsCodeReleased = new Promise<void>((resolve) => {
      releaseRecordsCode = resolve
    })
    await page.route(/ProjectRecordsPage\.tsx/, async (route) => {
      recordsCodeRequested = true
      await recordsCodeReleased
      await route.fallback()
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await page.getByTestId('project-tab-records').click()
    await expect.poll(() => recordsCodeRequested).toBe(true)
    releaseCreate()
    // The finished create lists the page on the documents tab, still shown, without opening it.
    await expect(page.getByTestId('project-documents')).toContainText('読み込み中に作ったページ')
    await expect(page).toHaveURL(/\/projects\/refero\/documents/)
    releaseRecordsCode()
    await expect(page.getByTestId('project-records')).toBeVisible()
    await expect(page).toHaveURL(/\/projects\/refero\/records/)
  })

  test('Issue #871: ページ作成の途中でタブを開き直し、一覧を読んだあとに作成が終わっても、作ったページが一覧に出る', async ({ page }) => {
    let releaseCreate = () => {}
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    await page.route(/.*\/api\/documents$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await createReleased
      await route.fulfill({
        status: 201,
        json: { document: { ...documentRecordFixture, id: 'doc-created-1', title: '後から届いたページ', scope: { type: 'project', projectId: 'refero' } } },
      })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    await page.getByRole('button', { name: 'ページを作成' }).click()
    await page.getByTestId('project-tab-records').click()
    await expect(page).toHaveURL(/\/projects\/refero\/records/)
    // The list is read again, before the create answers, when the tab opens again.
    const listRead = page.waitForResponse((response) =>
      response.url().includes('/api/documents?') && response.url().includes('scope=project'))
    await page.getByTestId('project-tab-documents').click()
    await listRead
    releaseCreate()
    await expect(page.getByText('後から届いたページ')).toBeVisible()
    await expect(page).toHaveURL(/\/projects\/refero\/documents/)
  })

  test('Issue #871: 候補を続けて見送ると、送り終わるまでどちらのボタンも押せない', async ({ page }) => {
    const releases = new Map<string, () => void>()
    /**
     * Builds one Slack decision candidate of the Project.
     *
     * @param id - Candidate ID.
     * @param title - Candidate title, also used as its text.
     * @returns The candidate as the API returns it.
     */
    const candidate = (id: string, title: string) => ({
      id,
      kind: 'slack-message',
      title,
      text: title,
      url: `https://acme.slack.com/archives/C1/${id}`,
      place: '#refero',
      occurredAt: '2026-06-09T00:00:00.000Z',
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-candidates(\/[^/]+\/dismiss)?$/, async (route) => {
      const dismissed = /decision-candidates\/([^/]+)\/dismiss$/u.exec(new URL(route.request().url()).pathname)?.[1]
      if (route.request().method() === 'POST' && dismissed) {
        await new Promise<void>((resolve) => releases.set(dismissed, resolve))
        await route.fulfill({ status: 204 })
        return
      }
      await route.fulfill({
        json: {
          teamId: 'core-team',
          projectId: 'refero',
          canEdit: true,
          truncated: false,
          candidates: [candidate('cand-a', '候補 A'), candidate('cand-b', '候補 B')],
        },
      })
    })

    await page.goto('/projects/refero/records?teamId=core-team')
    const rows = page.getByTestId('project-decision-candidate')
    const dismissA = rows.filter({ hasText: '候補 A' }).getByRole('button', { name: '見送る' })
    const dismissB = rows.filter({ hasText: '候補 B' }).getByRole('button', { name: '見送る' })
    await dismissA.click()
    await dismissB.click()
    await expect.poll(() => releases.size).toBe(2)
    // While both are being sent, neither can be pressed again.
    await expect(dismissA).toBeDisabled()
    await expect(dismissB).toBeDisabled()
    releases.get('cand-b')?.()
    await expect(rows.filter({ hasText: '候補 B' })).toHaveCount(0)
    await expect(dismissA).toBeDisabled()
    releases.get('cand-a')?.()
    await expect(rows).toHaveCount(0)
  })

  test('Issue #871: 続きを読み込んで古いページだけ増えても、読まなかったページの数を出し直す', async ({ page }) => {
    /**
     * Builds one Project page of the documents list.
     *
     * @param index - Number that names the page.
     * @param updatedAt - Last update time; the tab reads pages newest first by it.
     * @returns The page as the list API returns it.
     */
    const pageNode = (index: number, updatedAt: string) => ({
      ...documentRecordFixture,
      id: `refero-page-${index}`,
      title: `Refero ページ ${index}`,
      kind: 'page',
      scope: { type: 'project', projectId: 'refero' },
      updatedAt,
    })
    const recent = Array.from({ length: 21 }, (_, index) =>
      pageNode(index, `2026-06-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`))
    const older = pageNode(99, '2026-01-01T00:00:00.000Z')
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      const cursor = new URL(route.request().url()).searchParams.get('cursor')
      // The first read ends with a cursor; loading more returns one older page.
      if (!cursor) await route.fulfill({ json: { nodes: recent, nextCursor: 'tree-1' } })
      else if (cursor.startsWith('tree-') && cursor !== 'tree-5') {
        await route.fulfill({ json: { nodes: [], nextCursor: `tree-${Number(cursor.slice(5)) + 1}` } })
      } else await route.fulfill({ json: { nodes: [older] } })
    })
    await page.route(/.*\/api\/documents\/refero-page-\d+$/, async (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-1) ?? ''
      await route.fulfill({ json: { document: { ...documentRecordFixture, id, scope: { type: 'project', projectId: 'refero' } } } })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    const partial = page.getByTestId('project-documents-action-items-partial')
    await expect(partial.locator('p')).toHaveText('読めなかった・読まなかったページが 1 件あり、その宿題は出ていません。')
    await expect(page.getByTestId('project-documents-action-items-unscanned')).toBeVisible()
    await page.getByRole('button', { name: 'さらに読み込む' }).click()
    await expect(page.getByTestId('project-documents-action-items-unscanned')).toHaveCount(0)
    await expect(partial.locator('p')).toHaveText('読めなかった・読まなかったページが 2 件あり、その宿題は出ていません。')
  })

  test('Issue #871: Work Item 作成が読めない応答を返しても、同じ内容と key で送り直す', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [storedNotes] } })
    })
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      await route.fulfill({ json: { document: storedNotes } })
    })
    // The server stored the Work Item under the first key and body, but its success body cannot be
    // read. A send with that key and body gets the same Work Item back; any other send is refused.
    // The notes change just before the retry returns, so the link must read their revision again.
    const creates = await mockLostWorkItemCreate(page, 'unreadable', () => {
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1 }
    })
    const linkedWorkItemIds: (string | undefined)[] = []
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation') {
        await route.fulfill({ status: 400, json: { code: 'InvalidDocumentOperation' } })
        return
      }
      // Like the server, a link based on any other revision than the stored one is refused.
      if (input.baseRevision !== storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = {
        ...storedNotes,
        revision: storedNotes.revision + 1,
        relations: [...storedNotes.relations, operation.relation],
      }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    const pending = page.getByTestId('project-documents-pending')
    await expect(pending.getByTestId('project-documents-make-work-item')).toBeVisible()
    await pending.getByTestId('project-documents-make-work-item').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText('Work Item を作成できませんでした')
    // The Team configuration changing before the retry must not change the request either.
    await page.route(/.*\/api\/teams\/core-team\/work-item-configuration$/, async (route) => {
      await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
    })
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await pending.getByTestId('project-documents-make-work-item').click()
    await expect(dialog.getByRole('status')).toContainText('同じ内容で送ります')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect.poll(() => creates.keys.length).toBe(2)
    await expect(dialog.getByText('Work Item を作成できませんでした')).toHaveCount(0)
    expect(creates.keys[0]).toEqual(expect.stringMatching(/\S/))
    expect(creates.keys[1]).toBe(creates.keys[0])
    expect(creates.bodies[1]).toBe(creates.bodies[0])
    // The create names the item, so the server returns a Work Item another member made from it.
    expect(JSON.parse(creates.bodies[0] ?? '{}')).toMatchObject({
      documentSource: { kind: 'checklist-item', documentId: 'refero-weekly' },
    })
    expect(creates.stored).toBe(1)
    expect(creates.projectIds).toEqual(['refero'])
    // The item is linked to the Work Item the first create stored, and opens it.
    await expect.poll(() => linkedWorkItemIds.length).toBe(1)
    expect(linkedWorkItemIds).toEqual([`team/core-team/issue/${creates.storedId}`])
    const openWorkItem = pending.getByRole('link', { name: 'Work Item を開く' })
    await expect(openWorkItem).toBeVisible()
    expect(await openWorkItem.getAttribute('href')).toContain(encodeURIComponent(creates.storedId))
  })

  test('Issue #871: Work Item 作成の応答を待つ間にタブを離れて戻っても、変えたタイトルのまま同じ作成を待つ', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [storedNotes] } })
    })
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      await route.fulfill({ json: { document: storedNotes } })
    })
    // The first create is held unanswered; like the server, a send with its key and body gets the
    // Work Item it stores, and any other send would be a second Work Item.
    const keys: (string | null)[] = []
    const bodies: (string | null)[] = []
    let releaseFirst = () => {}
    const firstReleased = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let storedIssue: TeamIssue | undefined
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      bodies.push(route.request().postData())
      if (keys.length === 1) {
        const input: { title?: string } = route.request().postDataJSON()
        storedIssue = createStoredTeamIssue({ id: 'web-stored-item-1', title: input.title ?? '', priority: 'medium' })
        await firstReleased
        await route.fulfill({ status: 201, json: { issue: storedIssue } })
        return
      }
      if (keys.at(-1) !== keys[0] || bodies.at(-1) !== bodies[0] || !storedIssue) {
        await route.fulfill({ status: 409, json: { code: 'IdempotentWorkItemCreateConflict' } })
        return
      }
      await route.fulfill({ status: 201, json: { issue: storedIssue } })
    })
    const linkedWorkItemIds: (string | undefined)[] = []
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation' || input.baseRevision !== storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    await page.goto('/projects/refero/records?teamId=core-team')
    await page.getByTestId('project-tab-documents').click()
    const pending = page.getByTestId('project-documents-pending')
    await pending.getByTestId('project-documents-make-work-item').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('タイトル', { exact: true }).fill('ロールアウトの担当を決める')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect.poll(() => keys.length).toBe(1)
    // Its own pending create is not shown as a retry.
    await expect(dialog.getByRole('status')).toHaveCount(0)

    // Going back to the records tab while the create is unanswered and returning shows the sent
    // title locked.
    await page.goBack()
    await expect(page).toHaveURL('/projects/refero/records?teamId=core-team')
    await page.goForward()
    await pending.getByTestId('project-documents-make-work-item').click()
    await expect(dialog.getByRole('status')).toContainText('同じ内容で送ります')
    await expect(dialog.getByLabel('タイトル', { exact: true })).toHaveValue('ロールアウトの担当を決める')
    await expect(dialog.getByLabel('タイトル', { exact: true })).toBeDisabled()
    // Creating again sends the same request under the same key, so it cannot make a second one.
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('button', { name: '作成中…' })).toBeDisabled()
    releaseFirst()

    await expect.poll(() => linkedWorkItemIds).toEqual(['team/core-team/issue/web-stored-item-1'])
    await expect(pending.getByRole('link', { name: 'Work Item を開く' })).toBeVisible()
    expect(keys[0]).toEqual(expect.stringMatching(/\S/))
    expect(new Set(keys)).toEqual(new Set([keys[0]]))
    expect(new Set(bodies)).toEqual(new Set([bodies[0]]))
    expect(JSON.parse(bodies[0] ?? '{}')).toMatchObject({ title: 'ロールアウトの担当を決める' })
  })

  test('Issue #871: 作成中に開き直した宿題は、最初の作成が終わってリンクだけ失敗しても2件目を作らない', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [storedNotes] } })
    })
    // Once the create is answered, the first attempt reads the notes first, since it waited on the
    // create first; the reopened dialog's read comes second and is answered only after the first
    // link has failed.
    let releaseLateRead = () => {}
    const lateReadReleased = new Promise<void>((resolve) => {
      releaseLateRead = resolve
    })
    let markLateReadHeld = () => {}
    const lateReadArrived = new Promise<void>((resolve) => {
      markLateReadHeld = resolve
    })
    let readsAfterCreate: number | undefined
    let lateReadHeld = false
    let lateReadHeldBeforeLink = false
    let lateReadTimedOut = false
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      if (readsAfterCreate !== undefined) {
        readsAfterCreate += 1
        if (readsAfterCreate === 2) {
          lateReadHeld = true
          markLateReadHeld()
          lateReadTimedOut = await Promise.race([
            lateReadReleased.then(() => false),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 5000)),
          ])
        }
      }
      await route.fulfill({ json: { document: storedNotes } })
    })
    const keys: (string | null)[] = []
    let releaseCreate = () => {}
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    let storedIssue: TeamIssue | undefined
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      if (keys.length > 1 && keys.at(-1) !== keys[0]) {
        await route.fulfill({ status: 201, json: { issue: createStoredTeamIssue({ id: 'web-second-item', title: 'second', priority: 'medium' }) } })
        return
      }
      const input: { title?: string } = route.request().postDataJSON()
      storedIssue ??= createStoredTeamIssue({ id: 'web-stored-item-1', title: input.title ?? '', priority: 'medium' })
      await createReleased
      await route.fulfill({ status: 201, json: { issue: storedIssue } })
    })
    let linkAttempts = 0
    const linkedWorkItemIds: (string | undefined)[] = []
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      linkAttempts += 1
      if (linkAttempts === 1) {
        // The reopened dialog's read must already be held when the first link fails.
        lateReadHeldBeforeLink = await Promise.race([
          lateReadArrived.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
        ])
        await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
        releaseLateRead()
        return
      }
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation' || input.baseRevision !== storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    await page.goto('/projects/refero/records?teamId=core-team')
    await page.getByTestId('project-tab-documents').click()
    const pending = page.getByTestId('project-documents-pending')
    await pending.getByTestId('project-documents-make-work-item').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect.poll(() => keys.length).toBe(1)
    await page.goBack()
    await page.goForward()
    await pending.getByTestId('project-documents-make-work-item').click()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    // The first create finishes and its link fails while the reopened dialog's read is held.
    readsAfterCreate = 0
    releaseCreate()
    await expect.poll(() => linkAttempts).toBeGreaterThanOrEqual(2)
    await expect.poll(() => linkedWorkItemIds).toEqual(['team/core-team/issue/web-stored-item-1'])
    expect(lateReadHeld).toBe(true)
    expect(lateReadHeldBeforeLink).toBe(true)
    expect(lateReadTimedOut).toBe(false)
    expect(keys).toHaveLength(1)
  })

  test('Issue #871: ドキュメントタブで作ってリンクだけ失敗した宿題は、エディターでもリンクだけをやり直す', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await routeNotesForEditor(page, () => storedNotes)
    // Every create is answered and stored; a second one would be a second Work Item.
    const keys: (string | null)[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      const input: { title?: string } = route.request().postDataJSON()
      await route.fulfill({
        status: 201,
        json: { issue: createStoredTeamIssue({ id: `web-item-${keys.length}`, title: input.title ?? '', priority: 'medium' }) },
      })
    })
    let linkFails = true
    const linkedWorkItemIds: (string | undefined)[] = []
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      if (linkFails) {
        await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
        return
      }
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation' || input.baseRevision !== storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    const pending = page.getByTestId('project-documents-pending')
    await pending.getByTestId('project-documents-make-work-item').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText('リンクに失敗しました')
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    expect(keys).toHaveLength(1)

    // The editor offers only the link for the Work Item the documents tab made.
    linkFails = false
    await pending.getByRole('link', { name: 'Refero 定例' }).click()
    await expect(page).toHaveURL(/\/documents\/refero-weekly/)
    // The second item of the checklist is the one the documents tab made the Work Item for.
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    await expect(dialog).toContainText('項目へのリンクだけをやり直します')
    await dialog.getByRole('button', { name: 'リンクをやり直す' }).click()
    await expect.poll(() => linkedWorkItemIds).toEqual(['team/core-team/issue/web-item-1'])
    // The retry finished: the dialog closed and the item now opens the Work Item made earlier.
    await expect(dialog).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Work Item を開く' })).toHaveCount(1)
    expect(keys).toHaveLength(1)
  })

  test('Issue #871: ドキュメントタブの作成中にエディターで同じ宿題を作ると、その作成に加わる', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await routeNotesForEditor(page, () => storedNotes)
    // The documents tab's create is held at its read of the Team's configuration, after it checked
    // the notes and before it sends anything.
    let holdNextRead = false
    let releaseRead = () => {}
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    await page.route(/.*\/api\/teams\/core-team\/work-item-configuration$/, async (route) => {
      if (holdNextRead) {
        holdNextRead = false
        await readHeld
      }
      await route.fallback()
    })
    // Every create is answered and stored; a second one would be a second Work Item.
    const keys: (string | null)[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      const id = `web-item-${keys.length}`
      const input: { title?: string } = route.request().postDataJSON()
      await route.fulfill({
        status: 201,
        json: { issue: createStoredTeamIssue({ id, title: input.title ?? '', priority: 'medium' }) },
      })
    })
    const linkedWorkItemIds: (string | undefined)[] = []
    // The editor's requests carry the client ID it announces its presence with.
    const editorClientIds = new Set<string>()
    page.on('request', (request) => {
      if (request.method() !== 'PUT' || !new URL(request.url()).pathname.endsWith('/api/documents/refero-weekly/presence')) return
      const body: { clientId?: unknown } = request.postDataJSON()
      if (typeof body.clientId === 'string') editorClientIds.add(body.clientId)
    })
    // Once the shared create is answered, the documents tab and the editor each read the notes
    // before linking. The tab's link is held until the editor's link is sent, which it sends only
    // after its own read, so the editor reads the notes before that link is saved and its own link
    // names the older revision.
    let editorLinkSent = () => {}
    const editorLinkArrived = new Promise<void>((resolve) => {
      editorLinkSent = resolve
    })
    // The editor's link is held until the documents tab's own link is saved, so it is refused.
    let tabLinkSaved = () => {}
    const tabLinkHeld = new Promise<void>((resolve) => {
      tabLinkSaved = resolve
    })
    let editorConflicts = 0
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const fromEditor = editorClientIds.has(input.clientId)
      if (fromEditor) {
        editorLinkSent()
        await tabLinkHeld
      } else {
        await editorLinkArrived
      }
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation') {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      // As on the server, a link sent on a revision older than the saved one is refused.
      if (input.baseRevision !== storedNotes.revision) {
        if (fromEditor) editorConflicts += 1
        await route.fulfill({ status: 409, json: { code: 'DocumentOperationConflict', message: 'Changed.' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      if (!fromEditor) tabLinkSaved()
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    // Open the editor once so the documents tab can be left for it by going forward.
    await page.goto('/projects/refero/documents?teamId=core-team')
    const pending = page.getByTestId('project-documents-pending')
    await pending.getByRole('link', { name: 'Refero 定例' }).click()
    await expect(page).toHaveURL(/\/documents\/refero-weekly/)
    await page.goBack()
    await pending.getByTestId('project-documents-make-work-item').click()
    const dialog = page.getByRole('dialog')
    holdNextRead = true
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect.poll(() => holdNextRead).toBe(false)

    // The editor shows the running create's input locked, and its create waits for that one.
    await page.goForward()
    await expect(page).toHaveURL(/\/documents\/refero-weekly/)
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    await expect(dialog.getByRole('status')).toContainText('同じ内容で送ります')
    await expect(dialog.getByLabel('タイトル', { exact: true })).toBeDisabled()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    releaseRead()

    // The documents tab links the one Work Item; the editor's own link is refused, and it finds
    // that link saved and closes without a link error.
    await expect.poll(() => linkedWorkItemIds).toEqual(['team/core-team/issue/web-item-1'])
    await expect.poll(() => editorConflicts).toBe(1)
    await expect(dialog).toHaveCount(0)
    expect(linkedWorkItemIds).toHaveLength(1)
    expect(keys).toHaveLength(1)
  })

  test('Issue #871: ドキュメントタブでリンクした宿題は、エディターの表示が古くても作り直さない', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await routeNotesForEditor(page, () => storedNotes)
    // The editor's first read is answered with the notes as they were before the link.
    let staleReads = 0
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      if (staleReads > 0) {
        staleReads -= 1
        await route.fulfill({ json: { document: meetingNotes } })
        return
      }
      await route.fallback()
    })
    const keys: (string | null)[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      const input: { title?: string } = route.request().postDataJSON()
      await route.fulfill({
        status: 201,
        json: { issue: createStoredTeamIssue({ id: `web-item-${keys.length}`, title: input.title ?? '', priority: 'medium' }) },
      })
    })
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation' || input.baseRevision !== storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentOperationConflict', message: 'Changed.' } })
        return
      }
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    const pending = page.getByTestId('project-documents-pending')
    await pending.getByTestId('project-documents-make-work-item').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(keys).toHaveLength(1)

    // The editor still shows the item unlinked; creating reads the notes again and keeps the link.
    staleReads = 1
    await page.goto('/documents/refero-weekly')
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText('リンク済みです')
    expect(keys).toHaveLength(1)
    expect(storedNotes.relations).toHaveLength(meetingNotes.relations.length + 1)
  })

  test('Issue #871: エディターが作成前の確認で待つあいだにドキュメントタブで作っても、作成は1つにまとまる', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await routeNotesForEditor(page, () => storedNotes)
    // The editor's read before its create is held, and then answered with the notes as they were
    // when it was sent, as a slow response would be.
    let holdNextRead = false
    let readHeld = false
    let readReleasedFlag = false
    let releaseRead = () => {}
    const readReleased = new Promise<void>((resolve) => {
      releaseRead = () => {
        readReleasedFlag = true
        resolve()
      }
    })
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      if (!holdNextRead) {
        await route.fallback()
        return
      }
      holdNextRead = false
      const sent = storedNotes
      readHeld = true
      await readReleased
      await route.fulfill({ json: { document: sent } })
    })
    const keys: (string | null)[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      const input: { title?: string } = route.request().postDataJSON()
      await route.fulfill({
        status: 201,
        json: { issue: createStoredTeamIssue({ id: `web-item-${keys.length}`, title: input.title ?? '', priority: 'medium' }) },
      })
    })
    const linkedWorkItemIds: (string | undefined)[] = []
    // The editor always sends its link once its create settles, so its link request shows it has
    // finished creating. Its requests carry the client ID it announces its presence with.
    const editorClientIds = new Set<string>()
    page.on('request', (request) => {
      if (request.method() !== 'PUT' || !new URL(request.url()).pathname.endsWith('/api/documents/refero-weekly/presence')) return
      const body: { clientId?: unknown } = request.postDataJSON()
      if (typeof body.clientId === 'string') editorClientIds.add(body.clientId)
    })
    let editorLinkRequests = 0
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const sent: ApplyDocumentOperationsInput = route.request().postDataJSON()
      if (readReleasedFlag && editorClientIds.has(sent.clientId)) editorLinkRequests += 1
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation' || input.baseRevision !== storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentOperationConflict', message: 'Changed.' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    // The browser would otherwise hold the documents tab's read of the same notes until the
    // editor's held read is answered.
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await page.goto('/projects/refero/documents?teamId=core-team')
    const pending = page.getByTestId('project-documents-pending')
    await pending.getByRole('link', { name: 'Refero 定例' }).click()
    await expect(page).toHaveURL(/\/documents\/refero-weekly/)
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    const dialog = page.getByRole('dialog')
    // An interval read of the same notes would otherwise take the hold meant for the read before
    // the create.
    await stopDocumentPolling(page)
    holdNextRead = true
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect.poll(() => readHeld).toBe(true)
    expect(keys).toEqual([])

    // The documents tab shows the editor's create locked while that create still reads the
    // notes, and its create for the same item joins it instead of making another.
    await page.goBack()
    await pending.getByTestId('project-documents-make-work-item').click()
    await expect(dialog.getByRole('status')).toContainText('同じ内容で送ります')
    await expect(dialog.getByLabel('タイトル', { exact: true })).toBeDisabled()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    // A tab create of its own would be linked meanwhile; the editor's read is answered after it,
    // still without that link.
    await expect.poll(() => linkedWorkItemIds.length, { timeout: 1500 }).toBe(1).catch(() => {})
    releaseRead()

    await expect.poll(() => linkedWorkItemIds).toEqual(['team/core-team/issue/web-item-1'])
    await expect(dialog).toHaveCount(0)
    expect(editorClientIds.size).toBeGreaterThan(0)
    await expect.poll(() => editorLinkRequests).toBeGreaterThanOrEqual(1)
    expect(keys).toHaveLength(1)
    expect(linkedWorkItemIds).toHaveLength(1)
  })

  for (const change of [
    {
      label: '宿題が消えていた',
      message: 'この項目はドキュメントから消えていたため',
      /**
       * Removes every checklist item from the notes.
       *
       * @param notes - Notes as stored.
       * @returns The notes with empty checklists.
       */
      apply: (notes: typeof documentRecordFixture) => ({
        ...notes,
        blocks: notes.blocks.map((block) => block.type === 'checklist' ? { ...block, items: [] } : block),
      }),
    },
    {
      label: '編集できなくなっていた',
      message: 'このドキュメントはもう編集できないため',
      /**
       * Takes edit access to the notes away.
       *
       * @param notes - Notes as stored.
       * @returns The notes the viewer can no longer edit.
       */
      apply: (notes: typeof documentRecordFixture) => ({
        ...notes,
        capabilities: { ...notes.capabilities, canEdit: false },
      }),
    },
  ]) {
    test(`Issue #871: エディターで作成前に${change.label}ときは、Work Item を作らずに知らせる`, async ({ page }) => {
      const meetingNotes = {
        ...documentRecordFixture,
        id: 'refero-weekly',
        title: 'Refero 定例',
        scope: { type: 'project', projectId: 'refero' },
        capabilities: editableDocumentCapabilities,
        updatedAt: '2026-06-09T00:00:00.000Z',
      }
      let storedNotes = meetingNotes
      await routeNotesForEditor(page, () => storedNotes)
      const keys: (string | null)[] = []
      await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
        if (route.request().method() !== 'POST') {
          await route.fallback()
          return
        }
        keys.push(await route.request().headerValue('idempotency-key'))
        await route.fulfill({ status: 201, json: { issue: createStoredTeamIssue({ id: 'web-item-1', title: 'item', priority: 'medium' }) } })
      })

      await page.goto('/documents/refero-weekly')
      await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
      const dialog = page.getByRole('dialog')
      // Changed elsewhere after the dialog opened.
      storedNotes = change.apply(meetingNotes)
      await dialog.getByRole('button', { name: '作成', exact: true }).click()
      await expect(dialog.getByRole('alert')).toContainText(change.message)
      expect(keys).toHaveLength(0)
    })
  }

  test('Issue #871: エディターでリンクが編集権限なしで断られ、読み直しも失敗したときは、編集できなくなったと知らせる', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    await routeNotesForEditor(page, () => meetingNotes)
    let linkDenied = false
    // After the refused link the notes can no longer be read either.
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      if (linkDenied) {
        await route.fulfill({ status: 503, json: { code: 'Unavailable', message: 'Unavailable.' } })
        return
      }
      await route.fallback()
    })
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 201, json: { issue: createStoredTeamIssue({ id: 'web-item-1', title: 'item', priority: 'medium' }) } })
    })
    let linkAttempts = 0
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      linkAttempts += 1
      linkDenied = true
      await route.fulfill({ status: 403, json: { code: 'DocumentEditDenied', message: 'Denied.' } })
    })

    await page.goto('/documents/refero-weekly')
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toContainText('ドキュメントを編集できなくなったため')
    expect(linkAttempts).toBe(1)
  })

  for (const refusal of [
    { status: 400, code: 'InvalidDocumentRelationTarget', when: 'リンク先の確認' },
    { status: 409, code: 'DocumentRelationTargetDeleted', when: 'backlink の書き込み' },
  ]) {
    test(`Issue #920: エディターでリンク前に Work Item が消えていたら(${refusal.when}で検出)、作り直しで今の Work Item にリンクする`, async ({ page }) => {
      const meetingNotes = {
        ...documentRecordFixture,
        id: 'refero-weekly',
        title: 'Refero 定例',
        scope: { type: 'project', projectId: 'refero' },
        capabilities: editableDocumentCapabilities,
        updatedAt: '2026-06-09T00:00:00.000Z',
      }
      let storedNotes = meetingNotes
      await routeNotesForEditor(page, () => storedNotes)
      // The first Work Item is deleted before its link is saved; the server then holds a new one.
      const createdIds = ['web-item-1', 'web-item-2']
      let creates = 0
      await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
        if (route.request().method() !== 'POST') {
          await route.fallback()
          return
        }
        const id = createdIds[Math.min(creates, createdIds.length - 1)] ?? 'web-item-2'
        creates += 1
        await route.fulfill({ status: 201, json: { issue: createStoredTeamIssue({ id, title: 'item', priority: 'medium' }) } })
      })
      const linkedIds: string[] = []
      await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
        const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
        const operation = input.operations[0]
        if (operation?.type !== 'upsert-relation' || operation.relation.target.kind !== 'work-item') {
          await route.fallback()
          return
        }
        linkedIds.push(operation.relation.target.workItemId)
        if (operation.relation.target.workItemId.endsWith('web-item-1')) {
          await route.fulfill({
            status: refusal.status,
            json: { code: refusal.code, message: 'The related Work Item was not found.' },
          })
          return
        }
        storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
        await route.fulfill({
          json: {
            documentId: storedNotes.id,
            revision: storedNotes.revision,
            appliedOperationIds: [operation.operationId],
            updatedAt: '2026-06-10T00:00:00.000Z',
          },
        })
      })

      await page.goto('/documents/refero-weekly')
      await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('button', { name: '作成', exact: true }).click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      // The lost Work Item is not sent again; the element is converted again instead.
      await dialog.getByRole('button', { name: '作成', exact: true }).click()
      await expect(dialog).toBeHidden()
      expect(creates).toBe(2)
      expect(linkedIds).toHaveLength(2)
      expect(linkedIds[1]).toContain('web-item-2')
    })
  }

  test('Issue #920: エディターで作成の応答が届かず Work Item が消されていたら、新しいキーで作り直す', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await routeNotesForEditor(page, () => storedNotes)
    // The first create's response is lost, and its Work Item is deleted before the resend.
    const keys: string[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push((await route.request().headerValue('idempotency-key')) ?? '')
      if (keys.length === 1) {
        await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
        return
      }
      if (keys.length === 2) {
        await route.fulfill({
          status: 404,
          json: { code: 'DocumentWorkItemDeleted', message: 'The Work Item this request created was deleted.' },
        })
        return
      }
      await route.fulfill({ status: 201, json: { issue: createStoredTeamIssue({ id: 'web-item-2', title: 'item', priority: 'medium' }) } })
    })
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation') {
        await route.fallback()
        return
      }
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    await page.goto('/documents/refero-weekly')
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    const dialog = page.getByRole('dialog')
    const create = dialog.getByRole('button', { name: '作成', exact: true })
    await create.click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await create.click()
    await expect.poll(() => keys.length).toBe(2)
    await expect(dialog.getByRole('alert')).toBeVisible()
    await create.click()
    await expect(dialog).toBeHidden()
    // The resend keeps the lost create's key; after the deletion is reported, a new key is used.
    expect(keys).toHaveLength(3)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })

  test('Issue #871: エディターでリンクの応答が届かなくても、保存済みのリンクを確かめたらすぐ表示する', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await routeNotesForEditor(page, () => storedNotes)
    // After the lost link response, the editor's own refresh of the notes fails once; the reads
    // after the link are recorded with whether they held it.
    let failNextReads = 0
    let linkSent = false
    const readsAfterLink: string[] = []
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      if (failNextReads > 0) {
        failNextReads -= 1
        readsAfterLink.push('failed')
        await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
        return
      }
      if (linkSent) readsAfterLink.push(storedNotes.relations.length > 0 ? 'linked' : 'unlinked')
      await route.fallback()
    })
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 201, json: { issue: createStoredTeamIssue({ id: 'web-item-1', title: 'item', priority: 'medium' }) } })
    })
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation') {
        await route.fallback()
        return
      }
      // Saved, but the response is lost.
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      failNextReads = 1
      linkSent = true
      await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
    })

    await page.goto('/documents/refero-weekly')
    const createButtons = page.getByRole('button', { name: 'Work Item にする' })
    await expect(createButtons.nth(1)).toBeVisible()
    const before = await createButtons.count()
    await stopDocumentPolling(page)
    await createButtons.nth(1).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(createButtons).toHaveCount(before - 1, { timeout: 1000 })
    // The refresh after the failed save is the one refused; the check after it finds the link.
    expect(readsAfterLink.slice(0, 2)).toEqual(['failed', 'linked'])
  })

  test('Issue #871: エディターで作成前の確認に失敗すると、Work Item を作らずに知らせる', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    await routeNotesForEditor(page, () => meetingNotes)
    let failNextRead = false
    await page.route(/.*\/api\/documents\/refero-weekly$/, async (route) => {
      if (!failNextRead) {
        await route.fallback()
        return
      }
      failNextRead = false
      await route.fulfill({ status: 503, json: { code: 'Unavailable' } })
    })
    const keys: (string | null)[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      keys.push(await route.request().headerValue('idempotency-key'))
      await route.fulfill({ status: 201, json: { issue: createStoredTeamIssue({ id: 'web-item-1', title: 'item', priority: 'medium' }) } })
    })

    await page.goto('/documents/refero-weekly')
    await expect(page.getByRole('button', { name: 'Work Item にする' }).nth(1)).toBeVisible()
    // Only the check before the create can take the failing read.
    await stopDocumentPolling(page)
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    const dialog = page.getByRole('dialog')
    failNextRead = true
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    expect(failNextRead).toBe(false)
    expect(keys).toHaveLength(0)
  })

  test('Issue #871: 本文で選んだ文は一度だけ決定のフォームに入り、選び直さずに開き直すとタイトルから始まる', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
      blocks: [
        { id: 'paragraph-decision', type: 'paragraph' as const, text: '保存は 7 日にする\n理由は監査の求めに合わせるため' },
        ...documentRecordFixture.blocks,
      ],
    }
    await routeNotesForEditor(page, () => meetingNotes)

    await page.goto('/documents/refero-weekly')
    const field = page.getByTestId('document-editor').locator('textarea').first()
    await expect(field).toHaveValue('保存は 7 日にする\n理由は監査の求めに合わせるため')
    await field.selectText()
    await page.getByTestId('record-decision-open').click()
    const dialog = page.getByRole('dialog')
    // The first line becomes the summary, and the whole selection becomes the content.
    await expect(dialog.getByLabel('決定の要約')).toHaveValue('保存は 7 日にする')
    await expect(dialog.getByLabel('決めた内容')).toHaveValue('保存は 7 日にする\n理由は監査の求めに合わせるため')
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await expect(dialog).toHaveCount(0)

    await page.getByTestId('record-decision-open').click()
    await expect(dialog.getByLabel('決定の要約')).toHaveValue('Refero 定例')
    await expect(dialog.getByLabel('決めた内容')).toHaveValue('')
  })

  test('Issue #871: エディターで結果の分からない作成は、入力を固定して同じ内容で送り直す', async ({ page }) => {
    const meetingNotes = {
      ...documentRecordFixture,
      id: 'refero-weekly',
      title: 'Refero 定例',
      scope: { type: 'project', projectId: 'refero' },
      capabilities: editableDocumentCapabilities,
      updatedAt: '2026-06-09T00:00:00.000Z',
    }
    let storedNotes = meetingNotes
    await routeNotesForEditor(page, () => storedNotes)
    // Like the server, the first create stores the Work Item and its response is lost; only a
    // send with the same key and body gets that Work Item back. Someone else saves the notes just
    // before the resend is answered, so the link must name that newer revision.
    const creates = await mockLostWorkItemCreate(page, 'lost', () => {
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1 }
    })
    const linkRevisions: number[] = []
    const linkedWorkItemIds: (string | undefined)[] = []
    await page.route(/.*\/api\/documents\/refero-weekly\/operations$/, async (route) => {
      const input: ApplyDocumentOperationsInput = route.request().postDataJSON()
      const operation = input.operations[0]
      if (operation?.type !== 'upsert-relation') {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      linkRevisions.push(input.baseRevision)
      // As on the server, a link sent on another revision than the saved one is refused.
      if (input.baseRevision > storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentRevisionAhead' } })
        return
      }
      if (input.baseRevision < storedNotes.revision) {
        await route.fulfill({ status: 409, json: { code: 'DocumentOperationConflict', message: 'Changed.' } })
        return
      }
      linkedWorkItemIds.push(operation.relation.target.kind === 'work-item' ? operation.relation.target.workItemId : undefined)
      storedNotes = { ...storedNotes, revision: storedNotes.revision + 1, relations: [...storedNotes.relations, operation.relation] }
      await route.fulfill({
        json: {
          documentId: storedNotes.id,
          revision: storedNotes.revision,
          appliedOperationIds: [operation.operationId],
          updatedAt: '2026-06-10T00:00:00.000Z',
        },
      })
    })

    await page.goto('/documents/refero-weekly')
    await page.getByRole('button', { name: 'Work Item にする' }).nth(1).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('タイトル', { exact: true }).fill('ロールアウトの担当を決める')
    await dialog.getByRole('button', { name: '作成', exact: true }).click()
    await expect(dialog.getByRole('alert')).toBeVisible()

    // The create may have made the Work Item, so the dialog shows what was sent, locked.
    await expect(dialog.getByRole('status')).toContainText('同じ内容で送ります')
    await expect(dialog.getByLabel('タイトル', { exact: true })).toHaveValue('ロールアウトの担当を決める')
    await expect(dialog.getByLabel('タイトル', { exact: true })).toBeDisabled()
    await dialog.getByRole('button', { name: '作成', exact: true }).click()

    // The Work Item the first send stored is the one linked.
    await expect.poll(() => linkedWorkItemIds).toEqual(['team/core-team/issue/web-stored-item-1'])
    await expect(dialog).toHaveCount(0)
    expect(linkRevisions).toEqual([meetingNotes.revision + 1])
    expect(creates.keys).toHaveLength(2)
    expect(creates.keys[0]).toEqual(expect.stringMatching(/\S/))
    expect(creates.keys[1]).toBe(creates.keys[0])
    expect(creates.bodies[1]).toBe(creates.bodies[0])
    expect(creates.stored).toBe(1)
    // The notes belong to Refero, so the editor's create names that Project.
    expect(creates.projectIds).toEqual(['refero'])
  })

  test('Issue #871: ドキュメントタブでメンバーを読めないと知らせ、再読み込みできる', async ({ page }) => {
    let memberReads = 0
    await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
      memberReads += 1
      if (memberReads === 1) {
        await route.fulfill({ status: 500, json: { code: 'Unavailable' } })
        return
      }
      await route.fallback()
    })

    await page.goto('/projects/refero/documents?teamId=core-team')
    const membersError = page.getByTestId('project-documents-members-error')
    await expect(membersError).toBeVisible()
    await membersError.getByRole('button', { name: '再読み込み' }).click()
    await expect(membersError).toHaveCount(0)
    expect(memberReads).toBeGreaterThanOrEqual(2)
  })

  test('Issue #341: サイドバーで Project を開くと概要を既定表示し、Agent Run のレーン件数を表示する', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({
        json: {
          teamId: 'core-team',
          projectId: 'refero',
          entries: [
            {
              id: 'risk-vendor',
              kind: 'risk',
              title: '主要部品のベンダー納期遅延',
              probability: 4,
              impact: 5,
              status: 'open',
              revision: 1,
              createdAt: '2026-06-01T00:00:00.000Z',
              updatedAt: '2026-06-01T00:00:00.000Z',
            },
            {
              id: 'cr-export',
              kind: 'change-request',
              title: 'CSV 出力を範囲に追加',
              impact: 3,
              status: 'open',
              revision: 1,
              createdAt: '2026-06-02T00:00:00.000Z',
              updatedAt: '2026-06-02T00:00:00.000Z',
            },
          ],
          viewer: { canEdit: true },
        },
      })
    })
    await page.route(/.*\/api\/document-backlinks\?.*targetType=project.*$/, async (route) => {
      await route.fulfill({
        json: {
          backlinks: [
            {
              documentId: 'refero-brief',
              documentTitle: 'Refero プロジェクト概要書',
              relation: {
                id: 'relation-refero-brief',
                source: { kind: 'document' },
                target: { kind: 'project', projectId: 'refero' },
                createdByUserId: 'demo@example.com',
                createdAt: '2026-06-01T00:00:00.000Z',
              },
            },
          ],
        },
      })
    })
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [] } })
    })
    await page.goto('/home')

    await page.getByLabel('メインサイドバー').getByRole('button', { name: 'Refero', exact: true }).click()
    await expect(page).toHaveURL('/projects/refero/overview?teamId=core-team')
    await expect(page.getByTestId('project-tabs-name')).toHaveText('Refero')

    const agentRuns = page.getByTestId('project-overview-agent-runs')
    await expect(agentRuns.getByTestId('project-overview-agent-lane-processing')).toContainText('1')
    await expect(agentRuns.getByTestId('project-overview-agent-lane-decision')).toContainText('2')
    await expect(agentRuns.getByTestId('project-overview-agent-lane-failed')).toContainText('1')
    await expect(agentRuns.getByRole('link', { name: 'エージェントを開く' }))
      .toHaveAttribute('href', '/teams/core-team/factory')

    const problems = page.getByTestId('project-overview-problems')
    await expect(problems.getByTestId('project-overview-problem-risk')).toContainText('重大度が高以上のリスク・課題が 1 件（最も高い重大度：重大）')
    await expect(problems.getByTestId('project-overview-problem-risk'))
      .toHaveAttribute('href', '/projects/refero/records?teamId=core-team')
    await expect(problems.getByTestId('project-overview-problem-decision')).toContainText('判断待ちの変更要求が 1 件')
    await expect(page.getByTestId('project-overview-draft')).toBeVisible()

    await page.getByTestId('project-tab-plan').click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team')
    await expect(page.getByTestId('project-tab-overview')).toBeVisible()

    await page.getByTestId('project-tab-overview').click()
    await expect(page).toHaveURL('/projects/refero/overview?teamId=core-team')
  })

  test('Issue #349: 概要から進捗レポートを開き、Markdown を保存して社外共有リンクを発行する', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [] } })
    })
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [] } })
    })
    const shares: unknown[] = []
    let createdBody: unknown
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/status-shares$/, async (route) => {
      if (route.request().method() === 'POST') {
        createdBody = route.request().postDataJSON()
        const share = {
          id: 'share-1',
          teamId: 'core-team',
          projectId: 'refero',
          label: '顧客A 定例',
          sections: ['health', 'schedule'],
          showPeopleNames: false,
          expiresAt: '2026-12-01T00:00:00.000Z',
          createdAt: '2026-11-23T00:00:00.000Z',
          createdByMemberKey: 'member-demo',
          reportAsOf: '2026-11-23T00:00:00.000Z',
          viewCount: 0,
        }
        shares.unshift(share)
        await route.fulfill({ status: 201, json: { share, url: '/share/project-status/token-value' } })
        return
      }
      await route.fulfill({ json: { shares } })
    })
    await page.goto('/projects/refero/overview?teamId=core-team')
    await expect(page.getByTestId('project-tabs-name')).toHaveText('Refero')

    await page.getByTestId('project-overview-status-report').click()
    const dialog = page.getByTestId('project-status-report-dialog')
    await expect(dialog.getByTestId('project-status-report').getByRole('heading', { level: 1 })).toContainText('Refero')

    const download = page.waitForEvent('download')
    await dialog.getByTestId('project-status-report-export-markdown').click()
    expect((await download).suggestedFilename()).toMatch(/\.md$/)

    const share = dialog.getByTestId('project-status-share')
    await share.getByTestId('project-status-share-label').fill('顧客A 定例')
    await share.getByRole('checkbox', { name: '進捗' }).uncheck()
    await share.getByTestId('project-status-share-create').click()
    await expect(share.getByTestId('project-status-share-url')).toHaveValue(/\/share\/project-status\/token-value$/)
    await expect(share.getByTestId('project-status-share-list')).toContainText('顧客A 定例')
    expect(createdBody).toMatchObject({
      label: '顧客A 定例',
      showPeopleNames: false,
      sections: expect.not.arrayContaining(['progress']),
    })
  })

  test('Issue #349: レポートに使う情報を読み込めなかったら書き出させず、読み込み直すと出す', async ({ page }) => {
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [] } })
    })
    let raidReads = 0
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      raidReads += 1
      if (raidReads === 1) {
        await route.fulfill({ status: 503, json: { error: 'ProjectRaidLogUnavailable', message: 'unavailable' } })
        return
      }
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [] } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/status-shares$/, async (route) => {
      await route.fulfill({ json: { shares: [] } })
    })
    await page.goto('/projects/refero/overview?teamId=core-team')
    await expect(page.getByTestId('project-tabs-name')).toHaveText('Refero')

    await page.getByTestId('project-overview-status-report').click()
    const dialog = page.getByTestId('project-status-report-dialog')
    await expect(dialog.getByTestId('project-status-report-load-error')).toBeVisible()
    await expect(dialog.getByTestId('project-status-report-export-markdown')).toBeDisabled()
    await expect(dialog.getByTestId('project-status-share-create')).toBeDisabled()

    await dialog.getByTestId('project-status-report-retry').click()
    await expect(dialog.getByTestId('project-status-report').getByRole('heading', { level: 1 })).toContainText('Refero')
    await expect(dialog.getByTestId('project-status-report-export-markdown')).toBeEnabled()
  })

  test('Issue #349: 予定を読む権限がなくなったら、読み込み済みの予定もレポートから外す', async ({ page }) => {
    await page.clock.install()
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [] } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [] } })
    })
    let sharedReport: unknown
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/status-shares$/, async (route) => {
      if (route.request().method() === 'POST') {
        const body: unknown = route.request().postDataJSON()
        sharedReport = typeof body === 'object' && body !== null && 'report' in body ? body.report : undefined
        await route.fulfill({ status: 503, json: { code: 'Unavailable', message: 'Unavailable.' } })
        return
      }
      await route.fulfill({ json: { shares: [] } })
    })
    await page.goto('/projects/refero/overview?teamId=core-team')
    await expect(page.getByTestId('project-tabs-name')).toHaveText('Refero')
    await page.getByTestId('project-overview-status-report').click()
    const dialog = page.getByTestId('project-status-report-dialog')
    await expect(dialog.getByTestId('project-status-report-schedule')).toBeVisible()

    // The permission is removed after the first read; SWR keeps the earlier data with the error.
    let deniedReads = 0
    await page.route(/.*\/api\/planning(?:\?.*)?$/, async (route) => {
      deniedReads += 1
      await route.fulfill({ status: 403, json: { code: 'Forbidden', message: 'Forbidden.' } })
    })
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => deniedReads).toBeGreaterThan(0)
    await expect(dialog.getByTestId('project-status-report-schedule')).toHaveCount(0)
    await expect(dialog.getByTestId('project-status-report').getByRole('heading', { level: 1 })).toContainText('Refero')
    await expect(dialog.getByTestId('project-status-report-export-markdown')).toBeEnabled()

    // The snapshot sent for a share link leaves out the stale schedule too.
    const share = dialog.getByTestId('project-status-share')
    await share.getByTestId('project-status-share-label').fill('顧客A')
    await share.getByTestId('project-status-share-create').click()
    await expect.poll(() => sharedReport).toBeDefined()
    expect(sharedReport).toMatchObject({ projectName: 'Refero' })
    expect(sharedReport).not.toHaveProperty('schedule')
    expect(sharedReport).not.toHaveProperty('health')
  })

  test('Issue #349: 読む権限のない Work Item は進捗欄を外してレポートを出す', async ({ page }) => {
    await page.route(/.*\/api\/documents\?.*projectId=refero.*$/, async (route) => {
      await route.fulfill({ json: { nodes: [] } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [] } })
    })
    await page.route(/.*\/api\/projects\/refero\/issues(\?.*)?$/, async (route) => {
      await route.fulfill({ status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/status-shares$/, async (route) => {
      await route.fulfill({ json: { shares: [] } })
    })
    await page.goto('/projects/refero/overview?teamId=core-team')
    await expect(page.getByTestId('project-tabs-name')).toHaveText('Refero')

    await page.getByTestId('project-overview-status-report').click()
    const dialog = page.getByTestId('project-status-report-dialog')
    await expect(dialog.getByTestId('project-status-report').getByRole('heading', { level: 1 })).toContainText('Refero')
    await expect(dialog.getByTestId('project-status-report-progress')).toHaveCount(0)
    await expect(dialog.getByTestId('project-status-report-export-markdown')).toBeEnabled()
  })

  test('Issue #632: Software factory のない deploy では Factory board と Agent Run の入口を出さない', async ({ page }) => {
    const agentRunRequests: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname.startsWith('/api/') && /\/agent-(runs?|settings)/.test(pathname)) {
        agentRunRequests.push(request.url())
      }
    })
    await page.unroute('**/api/auth/me')
    await page.route('**/api/auth/me', async (route) => {
      await route.fulfill({
        json: {
          username: 'demo@example.com',
          attributes: { 'custom:workspace_id': 'workspace-demo', email: 'demo@example.com', name: 'Demo' },
          groups: ['mukuroji-system-admins'],
          isSystemAdmin: true,
          softwareFactoryEnabled: false,
          workspaceMemberStatus: 'active',
          workspaceRole: 'owner',
        },
      })
    })

    await page.goto('/projects/refero/overview?teamId=core-team')
    await expect(page.getByTestId('project-tabs-name')).toHaveText('Refero')
    await expect(page.getByTestId('project-overview-problems')).toBeVisible()
    await expect(page.getByTestId('project-overview-agent-runs')).toHaveCount(0)
    await expect(page.getByLabel('メインサイドバー').getByRole('button', { name: 'エージェント', exact: true }))
      .toHaveCount(0)

    await page.goto('/teams/core-team/factory')
    await expect(page).toHaveURL('/teams/core-team/issues')
    // Personal tokens stay available for the Workspace MCP profile.
    await page.route('**/api/developer/me/agent-connection', async (route) => {
      await route.fulfill({
        json: {
          memberId: 'demo@example.com',
          canIssue: true,
          policy: { selfIssuanceEnabled: true },
          scopes: ['work-items:read', 'work-items:write'],
          maxLifetimeDays: 90,
          apiKeys: [],
        },
      })
    })
    await page.goto('/settings/agent-connection')
    await expect(page).toHaveURL('/settings/agent-connection')
    await expect(page.getByTestId('agent-connection-workspace-profile')).toBeVisible()
    expect(agentRunRequests).toEqual([])
  })

  test('主要タスクビューの読み上げ構造とキーボードタブ操作を維持する', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')

    const tablist = page.getByRole('tablist', { name: 'タスクビュー' })
    await expect(tablist).toMatchAriaSnapshot(`
      - tablist "タスクビュー":
        - tab "テーブル" [selected]
        - tab "ボード"
        - tab "期限順"
        - tab "期限カレンダー"
    `)

    const tableSnapshot = await page
      .getByRole('region', { name: 'Refero のタスク一覧' })
      .ariaSnapshot()
    expect(tableSnapshot).toContain('- columnheader "タスク名"')
    expect(tableSnapshot).toContain('- columnheader "担当者"')
    expect(tableSnapshot).toContain('- columnheader "ステータス"')
    expect(tableSnapshot).toContain(
      '- checkbox "新しいランディングページのワイヤーフレーム作成"',
    )
    expect(tableSnapshot).toContain(
      '- \'button "タスク詳細: 新しいランディングページのワイヤーフレーム作成"\'',
    )

    const tableTab = tablist.getByRole('tab', { name: 'テーブル' })
    const boardTab = tablist.getByRole('tab', { name: 'ボード' })
    await tableTab.focus()
    await page.keyboard.press('ArrowRight')

    await expect(boardTab).toBeFocused()
    await expect(boardTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tabpanel', { name: 'ボード' })).toContainText('ボードビュー')
  })

  test('Issue #190: Planning 障害でも Task を表示し dependency だけ再試行する', async ({ page }) => {
    const dependency = {
      id: 'dependency-planning-retry',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      planningFailureCount: 1,
      workItemScheduleDependencies: [dependency],
    })
    await page.goto('/projects/refero/plan?mode=list')

    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    const planningError = page.getByTestId('project-planning-error')
    await expect(planningError).toContainText('計画を取得できませんでした。')
    await planningError.getByRole('button', { name: '再試行' }).click()

    await expect(planningError).toHaveCount(0)
    await expect(page.getByTestId('task-row-wireframe')).toContainText('1 件をブロック')
  })

  test('Issue #190: Planning の Project 導線は Team-qualified scope を直接開く', async ({ page }) => {
    const snapshot: PlanningSnapshot = {
      ...structuredClone(planningSnapshotFixture),
      workItemDependencySummary: {
        ...structuredClone(planningSnapshotFixture.workItemDependencySummary),
        affectedProjects: [
          { projectId: 'refero', teamId: 'core-team' },
          { projectId: 'shared-launch', teamId: 'design-team' },
        ],
      },
    }
    await page.unroute('**/api/planning')
    await page.route('**/api/planning', async (route) => {
      await route.fulfill({ json: snapshot })
    })
    await page.goto('/planning/timeline')

    const dependencyPanel = page.getByTestId('planning-work-item-dependencies')
    await dependencyPanel.getByRole('button', {
      name: '影響する Project 2 件: design-team / shared-launch',
    }).click()
    await expect(page).toHaveURL('/projects/shared-launch/plan?teamId=design-team')

    await page.goto('/planning/timeline')
    await dependencyPanel.getByRole('button', {
      name: '影響する Project 2 件: core-team / refero',
    }).click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team')
  })

  test('Issue #190: filter で隠れた同一 Project endpoint を外部扱いしない', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const dependency = {
      id: 'dependency-filtered-local',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    await page.goto('/projects/refero/plan?mode=list')

    await page.getByRole('searchbox', { name: '検索...' }).fill('ワイヤーフレーム')
    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const dependencySummary = page.getByTestId(`task-gantt-dependency-${dependency.id}`)

    await expect(dependencySummary).toBeVisible()
    await expect(dependencySummary).not.toContainText('外部 Project')
    await expect(page.getByTestId('task-gantt-external-lane')).toHaveCount(0)
    await expect(dependencySummary).toContainText('先行 Work Item')
    await expect(dependencySummary).toContainText('後続 Work Item')
  })

  test('Issue #374: 予定と実績の日付を Table・詳細・Gantt で並べ、完了遅れで絞り込み補正できる', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const fixtures = referoTaskFixtures.map((task) => {
      if (task.id === 'wireframe') {
        return {
          ...task,
          actualStartDate: '2026-06-01',
          actualEndDate: '2026-06-05',
          workflowStatusId: 'done',
          statusCategory: 'completed',
        } satisfies CanonicalWorkItem
      }
      if (task.id === 'brand-guideline') return { ...task, actualStartDate: '2026-06-02' }
      return task
    })
    await mockAuthenticatedTaskPage(page, fixtures)
    const requestCounts = getMockRequestCounts(page)
    await page.goto('/projects/refero/plan?mode=list')

    await expect(page.getByRole('columnheader', { name: '実績開始' })).toBeVisible()
    await expect(page.getByRole('columnheader', { name: '実績終了' })).toBeVisible()
    await expect(page.getByTestId('task-actualEndDate-wireframe')).toHaveText('2026-06-05')
    await expect(page.getByTestId('task-actualEndDate-seo-research')).toHaveText('—')

    await page.getByRole('button', { name: '期限', exact: true }).click()
    await page.getByRole('menuitemradio', { name: '完了遅れ' }).click()
    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('task-row-seo-research')).toBeHidden()
    await expect(page.getByTestId('tasks-count')).toContainText('1')

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const actualDates = page.getByTestId('task-detail-pane').getByTestId('task-detail-actual-dates')
    await expect(actualDates.getByTestId('task-detail-completion-delay')).toHaveText('2 日遅れ')
    await actualDates.getByLabel('実績開始').fill('2026-05-29')
    await actualDates.getByRole('button', { name: '実績日を補正' }).click()
    await expect.poll(() => requestCounts.issueUpdates).toBe(1)
    await expect(actualDates.getByTestId('task-detail-actual-start')).toHaveText('2026-05-29')

    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    await expect(page.getByTestId('task-gantt-actual-bar-wireframe'))
      .toHaveAccessibleName('実績: 2026-05-29 – 2026-06-05')
    await expect(page.getByTestId('task-gantt-actual-bar-brand-guideline'))
      .toHaveAccessibleName('実績: 2026-06-02 – 進行中')
  })

  test('Issue #190: 依存先への日程波及を preview 後の confirm で一括保存する', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const dependency = {
      id: 'dependency-wireframe-brand',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 2,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const dependencySummary = page.getByTestId(`task-gantt-dependency-${dependency.id}`)

    await expect(dependencySummary).toContainText('終了から開始')
    await expect(dependencySummary).toContainText('+2日')
    await expect(page.getByTestId(`task-gantt-connector-${dependency.id}`)).toBeVisible()

    const wireframeBar = page.getByTestId('task-gantt-bar-wireframe')
    await wireframeBar.focus()
    await page.keyboard.press('ArrowRight')

    const preview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(preview).toContainText('wireframe')
    await expect(preview).toContainText('brand-guideline')
    await expect(preview).toContainText('依存関係')
    await expect(preview).toContainText(`依存関係 ${dependency.id} による変更`)
    await expect(preview).toContainText('2026-06-06')
    expect(requestCounts.issueUpdates).toBe(0)
    expect(requestCounts.scheduleConfirms).toBe(0)

    await preview.getByRole('button', { name: '適用', exact: true }).click()

    const wireframeRow = page.locator('article').filter({
      has: page.getByTestId('task-gantt-bar-wireframe'),
    })
    const brandRow = page.locator('article').filter({
      has: page.getByTestId('task-gantt-bar-brand-guideline'),
    })
    await expect(wireframeRow.locator('input[id^="gantt-start-"]')).toHaveValue('2026-06-02')
    await expect(brandRow.locator('input[id^="gantt-date-"]')).toHaveValue('2026-06-06')
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)
    expect(requestCounts.issueUpdates).toBe(0)

  })

  test('Issue #190: confirm 後の GET 失敗でも全日程を成功状態へ反映する', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const dependency = {
      id: 'dependency-wireframe-brand-refresh-failure',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 2,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      postConfirmProjectIssueFailureCount: 1,
      workItemScheduleDependencies: [dependency],
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const wireframeBar = page.getByTestId('task-gantt-bar-wireframe')
    await expect(wireframeBar).toBeVisible()
    const projectIssueReadsBeforeConfirm = requestCounts.projectIssues.refero ?? 0

    await wireframeBar.focus()
    await page.keyboard.press('ArrowRight')

    const preview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await preview.getByRole('button', { name: '適用', exact: true }).click()
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)
    // The Gantt period is read as the window and the unscheduled Work Items. The first refresh
    // of the two fails once and is retried.
    await expect.poll(() => requestCounts.projectIssues.refero ?? 0).toBe(
      projectIssueReadsBeforeConfirm + 4,
    )

    const wireframeRow = page.locator('article').filter({
      has: page.getByTestId('task-gantt-bar-wireframe'),
    })
    const brandRow = page.locator('article').filter({
      has: page.getByTestId('task-gantt-bar-brand-guideline'),
    })

    await expect(page.getByTestId('task-action-feedback')).toContainText('変更を保存しました。')
    await expect(page.getByTestId('task-action-feedback')).not.toHaveAttribute('role', 'status')
    await expect(page.getByTestId('live-announcer-polite')).toHaveText('変更を保存しました。')
    await expect(page.getByTestId('live-announcer-polite')).toHaveAttribute('aria-live', 'polite')
    await expect(wireframeRow.locator('input[id^="gantt-start-"]')).toHaveValue('2026-06-02')
    await expect(wireframeRow.locator('input[id^="gantt-end-"]')).toHaveValue('2026-06-04')
    await expect(brandRow.locator('input[id^="gantt-date-"]')).toHaveValue('2026-06-06')
    await expect(page.getByTestId('tasks-error')).toHaveCount(0)
    expect(requestCounts.scheduleConfirms).toBe(1)

    // A repeated action with the same confirmation text is announced again while the banner stays mounted.
    const firstAnnouncement = page.getByTestId('live-announcer-polite').locator('p')
    const firstAnnouncementId = await firstAnnouncement.getAttribute('data-announcement-id')
    // Without an ID the "changed" assertion below would compare against nothing and always pass.
    if (!firstAnnouncementId) {
      throw new Error('The first announcement has no data-announcement-id.')
    }
    await wireframeBar.focus()
    await page.keyboard.press('ArrowRight')
    await preview.getByRole('button', { name: '適用', exact: true }).click()
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(2)
    await expect(page.getByTestId('task-action-feedback')).toContainText('変更を保存しました。')
    await expect(page.getByTestId('live-announcer-polite')).toHaveText('変更を保存しました。')
    await expect(firstAnnouncement).not.toHaveAttribute('data-announcement-id', firstAnnouncementId)
  })

  test('Issue #190: dependency conflict preview は Gantt と Calendar で Cancel に focus する', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const dependency = {
      id: 'dependency-wireframe-brand-conflict',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 2,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    const conflict = {
      code: 'dependency-violation',
      dependencyId: dependency.id,
      workItem: dependency.successor,
      requiredDate: '2026-06-06',
      actualDate: '2026-06-05',
    } satisfies WorkItemScheduleDependencyConflict
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
      workItemScheduleDependencyConflicts: [conflict],
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const wireframeBar = page.getByTestId('task-gantt-bar-wireframe')
    await wireframeBar.focus()
    await page.keyboard.press('ArrowRight')

    const preview = page.getByRole('dialog', { name: '一括操作の事前確認' })
    await expect(preview.getByRole('alert')).toContainText('依存関係のルールを満たせません。')
    await expect(preview).toContainText('日程変更を確定する前に競合を解消してください。')
    await expect(preview.getByRole('button', { name: '適用', exact: true })).toBeDisabled()
    const ganttCancel = preview.getByRole('button', { name: 'キャンセル', exact: true })
    await expect(ganttCancel).toBeFocused()
    await ganttCancel.click()

    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await dragScheduleCard(
      page,
      page.getByTestId('task-calendar-item-wireframe'),
      page.getByTestId('task-calendar-day-2026-06-07'),
    )

    const calendarPreview = page.getByRole('dialog', { name: '一括操作の事前確認' })
    await expect(calendarPreview.getByRole('alert')).toContainText(
      '依存関係のルールを満たせません。',
    )
    await expect(
      calendarPreview.getByRole('button', { name: '適用', exact: true }),
    ).toBeDisabled()
    await expect(
      calendarPreview.getByRole('button', { name: 'キャンセル', exact: true }),
    ).toBeFocused()
    expect(requestCounts.scheduleConfirms).toBe(0)
    expect(requestCounts.issueUpdates).toBe(0)
  })

  test('Issue #190: 外部 Project 依存の connector と lead/lag を示し両端管理者以外は参照専用にする', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const externalIssue = createStoredTeamIssue({
      assignedProjectId: 'product-roadmap',
      dueDate: '2026-06-08',
      id: 'external-launch',
      schedule: {
        calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
        dueDate: '2026-06-08',
        mode: 'due-date',
      },
      title: '外部ローンチ準備',
    })
    const dependency = {
      id: 'dependency-wireframe-external',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: externalIssue.id },
      type: 'start-to-finish',
      lagDays: -2,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      currentUser: {
        username: 'demo@example.com',
        name: 'Demo User',
        isSystemAdmin: false,
        workspaceRole: 'member',
      },
      projectMembersByProject: {
        'product-roadmap': [{
          id: 'demo@example.com',
          email: 'demo@example.com',
          name: 'Demo User',
          role: 'viewer',
          updatedAt: '2026-06-08T00:00:00.000Z',
          workspaceStatus: 'active',
        }],
      },
      teamIssuesByTeam: { 'core-team': [externalIssue] },
      workItemScheduleDependencies: [dependency],
    })
    await page.goto('/projects/refero/plan?mode=list')

    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const dependencySummary = page.getByTestId(`task-gantt-dependency-${dependency.id}`)

    await expect(dependencySummary).toContainText('外部 Project')
    await expect(dependencySummary).toContainText('開始から終了')
    await expect(dependencySummary).toContainText('-2日')
    await expect(page.getByTestId('task-gantt-external-lane')).toBeVisible()
    await expect(page.getByTestId(`task-gantt-external-${dependency.id}`)).toContainText(
      '外部: 外部ローンチ準備',
    )
    await expect(page.getByTestId(`task-gantt-connector-${dependency.id}`)).toBeVisible()

    const dependencyDetails = page.locator('details').filter({
      hasText: 'スケジュール依存関係',
    }).first()
    await dependencyDetails.locator('summary').click()
    const dependencyRow = dependencyDetails.getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(dependencyRow).toContainText('外部ローンチ準備')
    await expect(dependencyRow).toContainText('スケジュール依存関係は参照専用です。')
    await expect(dependencyRow.getByRole('button', { name: /^更新/u })).toHaveCount(0)
    await expect(dependencyRow.getByRole('button', { name: /^削除/u })).toHaveCount(0)
  })

  test('Issue #866: 計画画面は依存を矢印・印・一覧で示し、一覧から依存を追加・削除できる', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const dependency = {
      id: 'dependency-plan-arrow',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    // The viewer is a system administrator, who may change the dependencies without a Project
    // role, so an unreadable roster does not raise the roles warning.
    await page.route(/.*\/api\/projects\/[^/]+\/members(?:\?.*)?$/u, async (route) => {
      await route.fulfill({ status: 500, json: { message: 'Project members are unavailable.' } })
    })
    // A change answers with the whole snapshot, built here from the last one the page read.
    let lastSnapshot: PlanningSnapshot | undefined
    page.on('response', async (response) => {
      if (response.request().method() !== 'GET' || !/\/api\/planning(?:\?.*)?$/u.test(response.url()) || !response.ok()) return
      lastSnapshot = await response.json()
    })
    /**
     * Builds the snapshot a change answers with.
     *
     * @param dependencies - Dependencies the snapshot holds after the change.
     * @returns The last snapshot read, with those dependencies and the next revision.
     */
    const changedSnapshot = (dependencies: WorkItemScheduleDependency[]) => {
      if (!lastSnapshot) throw new Error('The plan has not read the planning snapshot yet.')
      lastSnapshot = { ...lastSnapshot, revision: lastSnapshot.revision + 1, workItemDependencies: dependencies }
      return lastSnapshot
    }
    const created: unknown[] = []
    const deleted: string[] = []
    const addedDependency = {
      id: 'dependency-plan-added',
      predecessor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      successor: { teamId: 'core-team', workItemId: 'seo-research' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-06-05T00:00:00.000Z',
      updatedAt: '2026-06-05T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await page.route(/.*\/api\/planning\/work-item-dependencies(?:\/[^/?]+)?(?:\?.*)?$/u, async (route) => {
      const request = route.request()
      if (request.method() === 'POST') {
        created.push(request.postDataJSON())
        // The first change is refused, and the list keeps the graph it read.
        if (created.length === 1) {
          await route.fulfill({ status: 503, json: { code: 'PlanningUnavailable', message: 'unavailable' } })
          return
        }
        await route.fulfill({ status: 201, json: changedSnapshot([dependency, addedDependency]) })
        return
      }
      if (request.method() === 'DELETE') {
        const id = new URL(request.url()).pathname.split('/').at(-1) ?? ''
        deleted.push(id)
        await route.fulfill({ json: changedSnapshot([dependency, addedDependency].filter((candidate) => candidate.id !== id)) })
        return
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const plan = page.getByTestId('plan')
    await expect(plan.getByTestId(`plan-dependency-arrow-${dependency.id}`)).toBeVisible()
    const predecessorLine = plan.getByTestId('plan-row').filter({ hasText: '新しいランディングページのワイヤーフレーム作成' })
    await expect(predecessorLine.getByTestId('work-item-dependency-chips')).toContainText('1 件をブロック')

    const list = page.getByTestId('plan-dependencies')
    await expect(list.getByTestId('plan-dependencies-roles-error')).toHaveCount(0)
    const listRow = list.getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(listRow).toContainText('新しいランディングページのワイヤーフレーム作成')
    await expect(listRow).toContainText('ブランドガイドラインの更新')

    const form = list.getByTestId('work-item-dependency-create')
    await form.getByLabel('先行 Work Item').selectOption({ label: 'ブランドガイドラインの更新 · core-team' })
    await form.getByLabel('後続 Work Item').selectOption({ label: 'SEO キーワードリサーチ · core-team' })
    await form.getByRole('button', { name: 'スケジュール依存関係を追加' }).click()
    await expect.poll(() => created.length).toBe(1)
    expect(created[0]).toMatchObject({
      predecessor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      successor: { teamId: 'core-team', workItemId: 'seo-research' },
    })
    await expect(list.getByTestId(`work-item-dependency-${addedDependency.id}`)).toHaveCount(0)

    // Once a change goes through, the list and the chart show the new graph.
    await form.getByLabel('先行 Work Item').selectOption({ label: 'ブランドガイドラインの更新 · core-team' })
    await form.getByLabel('後続 Work Item').selectOption({ label: 'SEO キーワードリサーチ · core-team' })
    await form.getByRole('button', { name: 'スケジュール依存関係を追加' }).click()
    await expect.poll(() => created.length).toBe(2)
    await expect(list.getByTestId(`work-item-dependency-${addedDependency.id}`)).toBeVisible()
    await expect(plan.getByTestId(`plan-dependency-arrow-${addedDependency.id}`)).toBeVisible()

    await listRow.getByRole('button', { name: /^削除:/u }).click()
    await listRow.getByRole('button', { name: /^削除を確定:/u }).click()
    await expect.poll(() => deleted).toEqual([dependency.id])
    await expect(listRow).toHaveCount(0)
    await expect(plan.getByTestId(`plan-dependency-arrow-${dependency.id}`)).toHaveCount(0)
    await expect(predecessorLine).not.toContainText('1 件をブロック')
    await expect(plan.getByTestId(`plan-dependency-arrow-${addedDependency.id}`)).toBeVisible()
  })

  test('Issue #866: 計画画面の依存は両端を変えられない人には参照専用にする', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const dependency = {
      id: 'dependency-plan-read-only',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'start-to-start',
      lagDays: -2,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      currentUser: {
        username: 'demo@example.com',
        name: 'Demo User',
        isSystemAdmin: false,
        workspaceRole: 'member',
      },
      projectMembersByProject: {
        refero: [{
          id: 'demo@example.com',
          email: 'demo@example.com',
          name: 'Demo User',
          role: 'viewer',
          updatedAt: '2026-06-08T00:00:00.000Z',
          workspaceStatus: 'active',
        }],
      },
      workItemScheduleDependencies: [dependency],
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const listRow = page.getByTestId('plan-dependencies').getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(listRow.getByLabel('依存種別')).toHaveValue('start-to-start')
    await expect(listRow.getByLabel('依存種別')).toBeDisabled()
    await expect(listRow.getByLabel(/^リード／ラグ/u)).toHaveValue('-2')
    await expect(listRow.getByLabel(/^リード／ラグ/u)).toBeDisabled()
    await expect(listRow).toContainText('スケジュール依存関係は参照専用です。')
    await expect(listRow.getByRole('button', { name: /^削除/u })).toHaveCount(0)
    await expect(page.getByTestId(`plan-dependency-arrow-${dependency.id}`)).toBeVisible()
  })

  test('Issue #866: 計画画面の依存の変更が通ると、その前に失敗した読み直しの知らせを消す', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-06-05T03:00:00.000Z') })
    const dependency = {
      id: 'dependency-plan-change-after-failure',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    let lastSnapshot: PlanningSnapshot | undefined
    page.on('response', async (response) => {
      if (response.request().method() !== 'GET' || !/\/api\/planning(?:\?.*)?$/u.test(response.url()) || !response.ok()) return
      lastSnapshot = await response.json()
    })
    let failPlanning = false
    await page.route(/.*\/api\/planning(?:\?.*)?$/u, async (route) => {
      if (failPlanning && route.request().method() === 'GET') {
        await route.fulfill({ status: 500, json: { message: 'Planning is unavailable.' } })
        return
      }
      await route.fallback()
    })
    // The change is held until the read on focus has failed.
    const heldChanges: Route[] = []
    await page.route(/.*\/api\/planning\/work-item-dependencies\/[^/?]+(?:\?.*)?$/u, (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      heldChanges.push(route)
      return undefined
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const list = page.getByTestId('plan-dependencies')
    const listRow = list.getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(listRow).toBeVisible()
    await listRow.getByRole('button', { name: /^削除:/u }).click()
    await listRow.getByRole('button', { name: /^削除を確定:/u }).click()
    await expect.poll(() => heldChanges.length).toBe(1)

    failPlanning = true
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.getByTestId('plan-dependencies-error')).toBeVisible()

    // The change goes through, and its graph is newer than the failed read.
    const [change] = heldChanges
    if (!change || !lastSnapshot) throw new Error('The change or the snapshot was not seen.')
    await change.fulfill({ json: { ...lastSnapshot, revision: lastSnapshot.revision + 1, workItemDependencies: [] } })
    await expect(page.getByTestId('plan-dependencies-error')).toHaveCount(0)
    await expect(list.getByTestId(`work-item-dependency-${dependency.id}`)).toHaveCount(0)
    await expect(list.getByTestId('work-item-dependency-create')).toBeVisible()
  })

  test('Issue #866: 計画画面の依存の変更が通っても、送っている間に始めた読み直しの失敗は残す', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-06-05T03:00:00.000Z') })
    const dependency = {
      id: 'dependency-plan-change-keeps-later-failure',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    let lastSnapshot: PlanningSnapshot | undefined
    page.on('response', async (response) => {
      if (response.request().method() !== 'GET' || !/\/api\/planning(?:\?.*)?$/u.test(response.url()) || !response.ok()) return
      lastSnapshot = await response.json()
    })
    let failPlanning = false
    await page.route(/.*\/api\/planning(?:\?.*)?$/u, async (route) => {
      if (failPlanning && route.request().method() === 'GET') {
        await route.fulfill({ status: 500, json: { message: 'Planning is unavailable.' } })
        return
      }
      await route.fallback()
    })
    // The change is held until the read on focus has failed.
    const heldChanges: Route[] = []
    await page.route(/.*\/api\/planning\/work-item-dependencies\/[^/?]+(?:\?.*)?$/u, (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      heldChanges.push(route)
      return undefined
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const list = page.getByTestId('plan-dependencies')
    const listRow = list.getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(listRow).toBeVisible()
    await listRow.getByRole('button', { name: /^削除:/u }).click()
    await listRow.getByRole('button', { name: /^削除を確定:/u }).click()
    await expect.poll(() => heldChanges.length).toBe(1)

    failPlanning = true
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.getByTestId('plan-dependencies-error')).toBeVisible()

    // The graph is read again for the plan while the change is still on its way, and fails too.
    const planningReads: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'GET' && /\/api\/planning(?:\?.*)?$/u.test(request.url())) planningReads.push(request.url())
    })
    await page.getByTestId('plan-dependencies-error').getByRole('button', { name: '再読み込み', exact: true }).click()
    await expect.poll(() => planningReads.length).toBeGreaterThan(0)

    // That read came after the change began, so the change's answer does not hide its failure.
    const [change] = heldChanges
    if (!change || !lastSnapshot) throw new Error('The change or the snapshot was not seen.')
    await change.fulfill({ json: { ...lastSnapshot, revision: lastSnapshot.revision + 1, workItemDependencies: [] } })
    await expect(list.getByTestId(`work-item-dependency-${dependency.id}`)).toHaveCount(0)
    await expect(page.getByTestId('plan-dependencies-error')).toBeVisible()
  })

  test('Issue #866: 計画画面の依存の変更の答えが遅れても、その後に読んだ依存を上書きしない', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-06-05T03:00:00.000Z') })
    const dependency = {
      id: 'dependency-plan-late-answer',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    const laterDependency = {
      ...dependency,
      id: 'dependency-plan-read-after-change',
      type: 'start-to-start',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    let lastSnapshot: PlanningSnapshot | undefined
    page.on('response', async (response) => {
      if (response.request().method() !== 'GET' || !/\/api\/planning(?:\?.*)?$/u.test(response.url()) || !response.ok()) return
      lastSnapshot = await response.json()
    })
    // After the change is saved, reads give the graph saved after it.
    const later: { snapshot?: PlanningSnapshot } = {}
    await page.route(/.*\/api\/planning(?:\?.*)?$/u, async (route) => {
      if (later.snapshot && route.request().method() === 'GET') {
        await route.fulfill({ json: later.snapshot })
        return
      }
      await route.fallback()
    })
    const heldChanges: Route[] = []
    await page.route(/.*\/api\/planning\/work-item-dependencies\/[^/?]+(?:\?.*)?$/u, (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      heldChanges.push(route)
      return undefined
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const list = page.getByTestId('plan-dependencies')
    const listRow = list.getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(listRow).toBeVisible()
    await listRow.getByRole('button', { name: /^削除:/u }).click()
    await listRow.getByRole('button', { name: /^削除を確定:/u }).click()
    await expect.poll(() => heldChanges.length).toBe(1)
    if (!lastSnapshot) throw new Error('The snapshot was not seen.')
    const savedRevision = lastSnapshot.revision + 1

    // The change is saved, and a read on focus brings the graph saved after it before its answer:
    // by then the dependency was added again, next to another one.
    later.snapshot = { ...lastSnapshot, revision: savedRevision, workItemDependencies: [dependency, laterDependency] }
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(list.getByTestId(`work-item-dependency-${laterDependency.id}`)).toBeVisible()
    // The row stays busy while its change is on its way.
    const confirmDelete = listRow.getByRole('button', { name: /^削除を確定:/u })
    await expect(confirmDelete).toBeDisabled()

    // The late answer of the change does not bring back the graph from before that read.
    const [change] = heldChanges
    if (!change) throw new Error('The change was not sent.')
    await change.fulfill({ json: { ...lastSnapshot, revision: savedRevision, workItemDependencies: [] } })
    // The row is no longer busy once the page has taken the answer in, and the graph read after the
    // change still shows.
    await expect(confirmDelete).toBeEnabled()
    await expect(list.getByTestId(`work-item-dependency-${laterDependency.id}`)).toBeVisible()
  })

  test('Issue #866: 依存の変更を送っている間に計画の行を読めなくなっても、一覧は送信の結果を残す', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-06-05T03:00:00.000Z') })
    const dependency = {
      id: 'dependency-plan-lines-fail',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    const heldChanges: Route[] = []
    await page.route(/.*\/api\/planning\/work-item-dependencies\/[^/?]+(?:\?.*)?$/u, (route) => {
      if (route.request().method() !== 'DELETE') return route.fallback()
      heldChanges.push(route)
      return undefined
    })
    let failLines = false
    await page.route('**/api/work-items**', async (route) => {
      if (failLines && new URL(route.request().url()).pathname === '/api/work-items') {
        await route.fulfill({ status: 500, json: { message: 'Work Items are unavailable.' } })
        return
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const list = page.getByTestId('plan-dependencies')
    const listRow = list.getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(listRow).toBeVisible()
    await listRow.getByRole('button', { name: /^削除:/u }).click()
    await listRow.getByRole('button', { name: /^削除を確定:/u }).click()
    await expect.poll(() => heldChanges.length).toBe(1)

    // The lines fail to read while the change is out, so the list hides but stays.
    failLines = true
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(list).toBeHidden()
    await expect(list).toBeAttached()

    const [change] = heldChanges
    if (!change) throw new Error('The change was not held.')
    await change.fulfill({ status: 503, json: { code: 'PlanningUnavailable', message: 'Dependency change failed.' } })
    failLines = false
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    // Once the lines show again, the list still says why the change failed.
    await expect(listRow).toBeVisible()
    await expect(list).toContainText('スケジュール依存関係を更新できませんでした。')
  })

  test('Issue #866: 計画画面の依存を読み直せないときは、古い依存を矢印からも一覧からも外す', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-06-05T03:00:00.000Z') })
    const dependency = {
      id: 'dependency-plan-stale',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    let failPlanning = false
    await page.route(/.*\/api\/planning(?:\?.*)?$/u, async (route) => {
      if (failPlanning && route.request().method() === 'GET') {
        await route.fulfill({ status: 500, json: { message: 'Planning is unavailable.' } })
        return
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const list = page.getByTestId('plan-dependencies')
    const listRow = list.getByTestId(`work-item-dependency-${dependency.id}`)
    const arrow = page.getByTestId(`plan-dependency-arrow-${dependency.id}`)
    await expect(listRow).toBeVisible()
    await expect(arrow).toBeVisible()

    // Past the ten seconds a read is reused, regaining focus reads the graph again, and that read fails.
    failPlanning = true
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    const loadError = page.getByTestId('plan-dependencies-error')
    await expect(loadError).toBeVisible()
    // The list stays mounted, hidden, so a change sent from it keeps its result.
    await expect(listRow).toBeHidden()
    await expect(listRow).toBeAttached()
    await expect(arrow).toHaveCount(0)

    failPlanning = false
    await loadError.getByRole('button', { name: '再読み込み' }).click()
    await expect(loadError).toHaveCount(0)
    await expect(listRow).toBeVisible()
    await expect(arrow).toBeVisible()
  })

  test('Issue #866: 計画画面の依存の一覧から計画にない Work Item も開け、役割を読めないときは再読み込みを出す', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const externalIssue = createStoredTeamIssue({
      assignedProjectId: 'product-roadmap',
      dueDate: '2026-06-08',
      id: 'external-launch',
      schedule: {
        calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
        dueDate: '2026-06-08',
        mode: 'due-date',
      },
      title: '外部ローンチ準備',
    })
    const dependency = {
      id: 'dependency-plan-external',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: externalIssue.id },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    const manager = {
      email: 'demo@example.com',
      id: 'demo@example.com',
      name: 'Demo User',
      role: 'manager',
      updatedAt: '2026-06-08T00:00:00.000Z',
      workspaceStatus: 'active',
    } satisfies ProjectMember
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      // A Workspace member changes dependencies through Project roles, so without them changes are held.
      currentUser: { username: 'demo@example.com', name: 'Demo User', isSystemAdmin: false, workspaceRole: 'member' },
      projectMembersByProject: { refero: [manager], 'product-roadmap': [manager] },
      teamIssuesByTeam: { 'core-team': [externalIssue] },
      workItemScheduleDependencies: [dependency],
    })
    let failMembers = true
    await page.route(/.*\/api\/projects\/[^/]+\/members(?:\?.*)?$/u, async (route) => {
      if (!failMembers) {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 500, json: { message: 'Project members are unavailable.' } })
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    const list = page.getByTestId('plan-dependencies')
    const rolesError = list.getByTestId('plan-dependencies-roles-error')
    await expect(rolesError).toBeVisible()
    failMembers = false
    await rolesError.getByRole('button', { name: '再読み込み' }).click()
    await expect(rolesError).toHaveCount(0)

    // The filter leaves only one end of the dependency in the plan, so it has no arrow, yet the list
    // still opens the other end.
    await page.getByTestId('plan-filter-keyword').fill('ワイヤーフレーム')
    await expect(page.getByTestId('plan-row').filter({ hasText: externalIssue.title })).toHaveCount(0)
    await expect(page.getByTestId(`plan-dependency-arrow-${dependency.id}`)).toHaveCount(0)
    await list.getByTestId(`work-item-dependency-${dependency.id}`)
      .getByRole('button', { name: /^後続 Work Item: 外部ローンチ準備/u })
      .click()
    await expect(page).toHaveURL(/\/projects\/product-roadmap\/plan\?.*issueId=external-launch/u)
  })

  test('Issue #190: Team Issue の Table・Board・詳細で同じ依存関係を示す', async ({ page }) => {
    const dependency = {
      id: 'dependency-team-surface',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    await page.goto('/teams/core-team/issues')

    const tableRow = page.locator('tr').filter({ has: page.getByTestId('issue-row-wireframe') })
    await expect(tableRow).toContainText('1 件をブロック')
    await page.getByRole('button', { name: 'ボード', exact: true }).click()
    await expect(page.getByTestId('team-issue-card-wireframe')).toContainText('1 件をブロック')

    await page.getByRole('button', { name: 'テーブル', exact: true }).click()
    await page.getByTestId('issue-row-wireframe').click()
    const detailPanel = page.locator('aside').getByTestId('work-item-dependency-panel')

    await expect(detailPanel.getByTestId(`work-item-dependency-${dependency.id}`)).toContainText(
      '新しいランディングページのワイヤーフレーム作成',
    )
    await expect(detailPanel.getByTestId(`work-item-dependency-${dependency.id}`)).toContainText(
      'ブランドガイドラインの更新',
    )
  })

  test('Issue #334: 階層移動後の再取得に失敗しても移動前の WBS 番号を表示しない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    const coreTeamIds = referoTaskFixtures
      .filter((task) => task.teamId === 'core-team')
      .map((task) => task.id)
    const [parentId, movedId] = coreTeamIds
    if (!parentId || !movedId) throw new Error('Expected two core-team fixtures.')
    /** Builds the hierarchy before or after `movedId` is indented under `parentId`. */
    const createHierarchy = (moved: boolean, graphRevision: number) => ({
      schemaVersion: 1,
      teamId: 'core-team',
      graphRevision,
      nodes: coreTeamIds.flatMap((workItemId, index) => {
        if (moved && workItemId === movedId) return []
        const node = {
          workItemId,
          parentWorkItemId: null,
          depth: 0,
          wbsNumber: String(moved && index > 1 ? index : index + 1),
          hierarchyRank: (index + 1).toString(36),
          childWorkItemIds: moved && workItemId === parentId ? [movedId] : [],
        }
        if (!moved || workItemId !== parentId) return [node]
        return [node, {
          workItemId: movedId,
          parentWorkItemId: parentId,
          depth: 1,
          wbsNumber: '1.1',
          hierarchyRank: '1',
          childWorkItemIds: [],
        }]
      }),
    })
    let hierarchyMode: 'before' | 'failing' | 'after' = 'before'
    let failedHierarchyReads = 0
    await page.route(/.*\/api\/teams\/core-team\/work-item-hierarchy$/, async (route) => {
      if (hierarchyMode === 'failing') {
        failedHierarchyReads += 1
        await route.fulfill({
          status: 503,
          json: { code: 'ServiceUnavailable', message: 'Hierarchy is unavailable.' },
        })
        return
      }
      await route.fulfill({ json: createHierarchy(hierarchyMode === 'after', hierarchyMode === 'after' ? 2 : 1) })
    })
    const parentRequests: unknown[] = []
    const unexpectedParentRequests: string[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues\/[^/]+\/parent$/, async (route) => {
      const request = route.request()
      // Only the moved Work Item's parent PUT counts; any other request is recorded and fails.
      if (request.method() !== 'PUT' || !new URL(request.url()).pathname.endsWith(`/issues/${movedId}/parent`)) {
        unexpectedParentRequests.push(`${request.method()} ${request.url()}`)
        await route.fulfill({ status: 500, json: { code: 'UnexpectedRequest', message: request.url() } })
        return
      }
      parentRequests.push(request.postDataJSON())
      // Every hierarchy read after the move fails, including the one the move itself makes.
      hierarchyMode = 'failing'
      await route.fulfill({
        json: { previousParentWorkItemId: null, parentWorkItemId: parentId, graphRevision: 2 },
      })
    })

    await page.goto('/teams/core-team/issues')
    await page.getByRole('button', { name: '表示オプション' }).click()
    const outlineOption = page.getByRole('checkbox', { name: '階層（WBS）で表示する' })
    // The option applies after the view settings update, so it is clicked and then awaited.
    await outlineOption.click()
    await expect(outlineOption).toBeChecked()
    const movedWbs = page.getByTestId(`issue-row-wbs-${movedId}`)
    await expect(movedWbs).toHaveText('WBS 番号 2')

    await page.getByTestId(`issue-row-${movedId}`).focus()
    await page.keyboard.press('Alt+Shift+ArrowRight')
    await expect.poll(() => parentRequests).toEqual([
      expect.objectContaining({ parentWorkItemId: parentId, expectedGraphRevision: 1 }),
    ])
    expect(unexpectedParentRequests).toEqual([])

    // The open outline drops the pre-move numbers and reports the failed read.
    await expect(page.getByTestId('team-issue-outline-unavailable')).toBeVisible()
    await expect(movedWbs).toHaveCount(0)
    await expect(page.getByTestId(`issue-row-wbs-${parentId}`)).toHaveCount(0)
    expect(failedHierarchyReads).toBeGreaterThan(0)

    // Closing and reopening the outline reads again; the old placement still does not come back.
    const readsBeforeReopen = failedHierarchyReads
    await outlineOption.click()
    await expect(outlineOption).not.toBeChecked()
    await expect(page.getByTestId('team-issue-outline-unavailable')).toHaveCount(0)
    await outlineOption.click()
    await expect(outlineOption).toBeChecked()
    await expect.poll(() => failedHierarchyReads).toBeGreaterThan(readsBeforeReopen)
    await expect(page.getByTestId('team-issue-outline-unavailable')).toBeVisible()
    await expect(movedWbs).toHaveCount(0)

    // Once the hierarchy can be read, the moved row shows its new number.
    hierarchyMode = 'after'
    await page.getByRole('button', { name: '階層を再読み込み' }).click()
    await expect(movedWbs).toHaveText('WBS 番号 1.1')
    expect(unexpectedParentRequests).toEqual([])
  })

  test('Issue #188: Table の期限編集も共通 preview を確認してから保存する', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    const dueDateField = page.getByTestId('task-inline-due-date-seo-research')

    await dueDateField.click()
    const dueDateInput = page.getByTestId('task-inline-due-date-seo-research-input')

    await dueDateInput.fill('2026-06-10')
    await dueDateInput.press('Enter')

    const preview = page.getByTestId('task-schedule-update-preview')

    await expect(preview).toHaveAccessibleName('一括操作の事前確認')
    await expect(preview).toContainText('core-team / seo-research')
    await expect(preview).toContainText('変更前: 期限のみ: 2026-06-09')
    await expect(preview).toContainText('変更後: 期限のみ: 2026-06-10')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(1)
    expect(requestCounts.issueUpdates).toBe(0)
    expect(requestCounts.scheduleConfirms).toBe(0)

    await preview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(page.getByTestId('task-inline-due-date-seo-research')).toContainText(
      '期限のみ: 2026-06-10',
    )
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)
    expect(requestCounts.issueUpdates).toBe(0)
  })

  test('Issue #188: Gantt はキーボード移動を事前確認し undo・redo・resize できる', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    const bar = page.getByTestId('task-gantt-bar-wireframe')
    const row = page.locator('article').filter({ has: bar })
    const startDate = row.locator('input[id^="gantt-start-"]')
    const endDate = row.locator('input[id^="gantt-end-"]')

    await expect(startDate).toHaveValue('2026-06-01')
    await expect(endDate).toHaveValue('2026-06-03')
    await bar.focus()
    await page.keyboard.press('ArrowRight')

    const movePreview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(movePreview).toContainText('2026-06-01 – 2026-06-03')
    await expect(movePreview).toContainText('2026-06-02 – 2026-06-04')
    await movePreview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(startDate).toHaveValue('2026-06-02')
    await expect(endDate).toHaveValue('2026-06-04')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(1)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)

    const feedback = page.getByTestId('task-action-feedback')

    await feedback.getByRole('button', { name: '元に戻す', exact: true }).click()
    const undoPreview = page.getByTestId('task-schedule-update-preview')
    await expect(undoPreview).toContainText('2026-06-02 – 2026-06-04')
    await expect(undoPreview).toContainText('2026-06-01 – 2026-06-03')
    await undoPreview.getByRole('button', { name: '適用', exact: true }).click()
    await expect(startDate).toHaveValue('2026-06-01')
    await expect(endDate).toHaveValue('2026-06-03')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(2)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(2)

    await feedback.getByRole('button', { name: 'やり直す', exact: true }).click()
    const redoPreview = page.getByTestId('task-schedule-update-preview')
    await expect(redoPreview).toContainText('2026-06-01 – 2026-06-03')
    await expect(redoPreview).toContainText('2026-06-02 – 2026-06-04')
    await redoPreview.getByRole('button', { name: '適用', exact: true }).click()
    await expect(startDate).toHaveValue('2026-06-02')
    await expect(endDate).toHaveValue('2026-06-04')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(3)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(3)

    const resizeHandle = page.getByTestId('task-gantt-resize-wireframe')

    await resizeHandle.focus()
    await page.keyboard.press('ArrowRight')

    const resizePreview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(resizePreview).toContainText('2026-06-02 – 2026-06-04')
    await expect(resizePreview).toContainText('2026-06-02 – 2026-06-05')
    await resizePreview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(endDate).toHaveValue('2026-06-05')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(4)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(4)
    await expect(resizePreview).toHaveCount(0)

    await expectWireframeScheduleAcrossTaskViews(page, '2026-06-02', '2026-06-05')
    await page.reload()
    await expectWireframeScheduleAcrossTaskViews(page, '2026-06-02', '2026-06-05')
    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    await row.locator('select[id^="gantt-mode-"]').selectOption('due-date')

    const modePreview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(modePreview).toContainText('2026-06-02 – 2026-06-05')
    await expect(modePreview).toContainText('期限: 2026-06-05')
    await modePreview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(row.locator('input[id^="gantt-date-"]')).toHaveValue('2026-06-05')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(5)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(5)
  })

  test('Issue #188: Gantt は既存 bar と重なる日へ pointer drag で移動・短縮できる', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    const bar = page.getByTestId('task-gantt-bar-wireframe')
    const timeline = page.getByTestId('task-gantt-timeline-wireframe')

    await dragGanttControlToDate(page, bar, timeline, '2026-06-02')

    const movePreview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(movePreview).toContainText('2026-06-01 – 2026-06-03')
    await expect(movePreview).toContainText('2026-06-02 – 2026-06-04')
    await movePreview.getByRole('button', { name: '適用', exact: true }).click()

    const movedRow = page.locator('article').filter({
      has: page.getByTestId('task-gantt-bar-wireframe'),
    })
    await expect(movedRow.locator('input[id^="gantt-start-"]')).toHaveValue('2026-06-02')
    await expect(movedRow.locator('input[id^="gantt-end-"]')).toHaveValue('2026-06-04')

    await dragGanttControlToDate(
      page,
      page.getByTestId('task-gantt-resize-wireframe'),
      page.getByTestId('task-gantt-timeline-wireframe'),
      '2026-06-03',
    )

    const resizePreview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(resizePreview).toContainText('2026-06-02 – 2026-06-04')
    await expect(resizePreview).toContainText('2026-06-02 – 2026-06-03')
    await resizePreview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(movedRow.locator('input[id^="gantt-start-"]')).toHaveValue('2026-06-02')
    await expect(movedRow.locator('input[id^="gantt-end-"]')).toHaveValue('2026-06-03')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(2)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(2)
  })

  test('Issue #188: Gantt は未計画 row の明示日付から bar を作成し再読込後も保持する', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const unscheduledRow = page.locator('article').filter({
      hasText: '競合サイトの分析レポート作成',
    })

    await unscheduledRow.locator('input[id^="gantt-create-"]').fill('2026-06-08')

    const preview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(preview).toContainText('予定なし')
    await expect(preview).toContainText('2026-06-08')
    await preview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(page.getByTestId('task-gantt-bar-competitor-report')).toBeVisible()
    await expect(unscheduledRow.locator('select[id^="gantt-mode-"]')).toHaveValue('date-range')
    await expect(unscheduledRow.locator('input[id^="gantt-start-"]')).toHaveValue('2026-06-08')
    await expect(unscheduledRow.locator('input[id^="gantt-end-"]')).toHaveValue('2026-06-08')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(1)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)

    await page.reload()
    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    const reloadedBar = page.getByTestId('task-gantt-bar-competitor-report')
    const reloadedRow = page.locator('article').filter({ has: reloadedBar })

    await expect(reloadedBar).toBeVisible()
    await expect(reloadedRow.locator('select[id^="gantt-mode-"]')).toHaveValue('date-range')
    await expect(reloadedRow.locator('input[id^="gantt-start-"]')).toHaveValue('2026-06-08')
    await expect(reloadedRow.locator('input[id^="gantt-end-"]')).toHaveValue('2026-06-08')
  })

  test('Issue #188: Calendar は日付と未計画 bucket の間を drag and drop できる', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()

    const unscheduledBucket = page.getByTestId('task-calendar-unscheduled')
    const calendarCard = page.getByTestId('task-calendar-item-wireframe')

    await dragScheduleCard(page, calendarCard, unscheduledBucket)

    const unschedulePreview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(unschedulePreview).toContainText('2026-06-01 – 2026-06-03')
    await expect(unschedulePreview).toContainText('予定なし')
    await unschedulePreview.getByRole('button', { name: '適用', exact: true }).click()

    const unscheduledCard = unscheduledBucket.getByTestId('task-calendar-item-wireframe')

    await expect(unscheduledCard).toBeVisible()
    await expect(unscheduledCard).toBeFocused()
    await expect.poll(() => requestCounts.schedulePreviews).toBe(1)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)

    const targetDay = page.getByTestId('task-calendar-day-2026-06-07')

    await dragScheduleCard(
      page,
      unscheduledBucket.getByTestId('task-calendar-item-wireframe'),
      targetDay,
    )

    const reschedulePreview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(reschedulePreview).toContainText('予定なし')
    await expect(reschedulePreview).toContainText('2026-06-07')
    await reschedulePreview.getByRole('button', { name: '適用', exact: true }).click()

    const rescheduledCard = targetDay.getByTestId('task-calendar-item-wireframe')

    await expect(rescheduledCard).toBeVisible()
    await expect(rescheduledCard).toBeFocused()
    await expect(unscheduledBucket.getByTestId('task-calendar-item-wireframe')).toHaveCount(0)
    await expect.poll(() => requestCounts.schedulePreviews).toBe(2)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(2)

    await page.reload()
    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await expect(
      page.getByTestId('task-calendar-day-2026-06-07')
        .getByTestId('task-calendar-item-wireframe'),
    ).toBeVisible()
  })

  test('Issue #866: 計画画面の倍率・今日の列・1 行表示・進捗線・休日の網掛けを切り替え、再読み込み後も残る', async ({ page }) => {
    await setScheduleFixtureClock(page)
    // A dependency puts a note under the titles of its two lines, which the one-line lines hide.
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [{
        id: 'dependency-plan-display',
        predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
        successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
        type: 'finish-to-start',
        lagDays: 0,
        createdAt: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-06-01T00:00:00.000Z',
      }],
    })
    await page.route((url) => url.pathname.endsWith('/work-calendar'), fulfillWeekdayWorkCalendar)
    await page.goto('/projects/refero/plan?teamId=core-team')

    const display = page.getByTestId('plan-display')
    const timeline = page.getByTestId('plan-timeline')
    await expect(page.getByTestId('plan-row').first()).toBeVisible()
    const fittedWidth = await timeline.evaluate((element) => element.scrollWidth)

    // The day scale widens the timeline past the panel and shades the days off.
    const scale = display.getByLabel('表示倍率')
    await scale.selectOption('day')
    await expect(scale).toHaveValue('day')
    await expect(page.getByTestId('plan-today-column')).toHaveAttribute('title', '2026-06-05')
    await expect.poll(() => timeline.evaluate((element) => element.scrollWidth)).toBeGreaterThan(fittedWidth)
    await expect(page.getByTestId('plan-non-working-day').first()).toBeAttached()

    await scale.selectOption('week')
    await expect(scale).toHaveValue('week')
    await expect(page.getByTestId('plan-today-column')).toHaveAttribute('title', /^2026-06-0\d – 2026-06-\d\d$/u)
    await expect(page.getByTestId('plan-non-working-day')).toHaveCount(0)

    const firstRow = page.getByTestId('plan-row').first()
    const standardHeight = (await firstRow.boundingBox())?.height ?? 0
    // The notes under a title, such as the dependency marks, show until the lines are made one line.
    const notes = page.getByTestId('plan-rows').getByTestId('work-item-dependency-chips')
    await expect(notes.first()).toBeVisible()
    const compact = display.getByRole('button', { name: '1 行表示', exact: true })
    await compact.click()
    await expect(compact).toHaveAttribute('aria-pressed', 'true')
    await expect(firstRow).toHaveAttribute('data-compact', 'true')
    await expect(notes).toHaveCount(0)
    await expect.poll(async () => (await firstRow.boundingBox())?.height ?? 0).toBeLessThanOrEqual(standardHeight)

    const progressLine = display.getByRole('button', { name: '進捗線', exact: true })
    await progressLine.click()
    await expect(progressLine).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('plan-progress-line')).toBeVisible()
    // The drawn line is hidden from screen readers, so its standing is also told in words.
    const summary = page.getByRole('region', { name: '進捗線の状況', exact: true })
    // On 2026-06-05 the fixtures' rates put the wireframe behind, the brand guideline ahead, and
    // the keyword research on schedule.
    await expect(summary).toContainText('今日時点で遅れ 1 件、先行 1 件、予定どおり 1 件')
    await expect(summary.getByRole('listitem')).toHaveText([
      '新しいランディングページのワイヤーフレーム作成: 2 日遅れ',
      'ブランドガイドラインの更新: 1 日先行',
      'SEO キーワードリサーチ: 予定どおり',
    ])

    await page.reload()
    const reloaded = page.getByTestId('plan-display')
    await expect(reloaded.getByLabel('表示倍率')).toHaveValue('week')
    await expect(reloaded.getByRole('button', { name: '1 行表示', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(reloaded.getByRole('button', { name: '進捗線', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('plan-progress-line')).toBeVisible()
  })

  test('Issue #866: 計画画面の稼働日カレンダーを読めないときは休日を網掛けせず、再読み込みを出す', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    await page.route('**/api/workspace/calendar-settings', async (route) => {
      await route.fulfill({ json: { fiscalYearStartMonth: 4, weekStartDay: 1, workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], holidays: [] } })
    })
    let failCalendar = true
    await page.route((url) => url.pathname.endsWith('/work-calendar'), async (route) => {
      if (!failCalendar) {
        await fulfillWeekdayWorkCalendar(route)
        return
      }
      await route.fulfill({ status: 500, json: { message: 'Work calendar is unavailable.' } })
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    await page.getByTestId('plan-display').getByLabel('表示倍率').selectOption('day')
    const notice = page.getByTestId('plan-timeline-calendar-error')
    await expect(notice).toBeVisible()
    await expect(page.getByTestId('plan-non-working-day')).toHaveCount(0)

    failCalendar = false
    await notice.getByRole('button', { name: '再読み込み' }).click()
    await expect(notice).toHaveCount(0)
    await expect(page.getByTestId('plan-non-working-day').first()).toBeAttached()
  })

  test('Issue #866: 計画画面の作成は Project を初期値にした Team の作成フォームを開き、カレンダーで選んだ 2 日を期間にする', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    await page.route('**/api/workspace/calendar-settings', async (route) => {
      await route.fulfill({ json: { fiscalYearStartMonth: 4, weekStartDay: 1, workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], holidays: [] } })
    })
    await page.route((url) => url.pathname.endsWith('/work-calendar'), fulfillWeekdayWorkCalendar)
    const createdSchedules: unknown[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const body: unknown = route.request().postDataJSON()
        createdSchedules.push(typeof body === 'object' && body !== null && 'schedule' in body ? body.schedule : undefined)
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?teamId=core-team')

    // The plan opens the Team's create form, starting in the Project the plan shows.
    await page.getByTestId('plan-create').click()
    await expect(page).toHaveURL('/teams/core-team/issues')
    const form = page.getByTestId('create-issue-form')
    await expect(form.locator('select[name="assignedProjectId"]')).toHaveValue('refero')
    await expect(form.locator('input[name="startDate"]')).toHaveValue('')

    // On the calendar, two days picked in either order open the form over them.
    await page.goto('/projects/refero/plan?teamId=core-team&layout=calendar')
    await page.getByTestId('plan-calendar-range-create').click()
    const status = page.getByTestId('plan-calendar-range-status')
    await expect(status).toHaveText('始まる日を選んでください。')
    // Each day's button names its date, so it can be found without the surrounding cell.
    await page.getByRole('button', { name: '6/12（金）から始める', exact: true }).click()
    await expect(status).toHaveText('6/12 から始めます。終わる日を選んでください。')
    await page.getByRole('button', { name: '6/8（月）で終える', exact: true }).click()
    await expect(page).toHaveURL('/teams/core-team/issues')
    const rangeForm = page.getByTestId('create-issue-form')
    await expect(rangeForm.locator('select[name="assignedProjectId"]')).toHaveValue('refero')
    await expect(rangeForm.locator('input[name="startDate"]')).toHaveValue('2026-06-08')
    await expect(rangeForm.locator('input[name="dueDate"]')).toHaveValue('2026-06-12')

    // A start after the due date is named instead of being sent.
    await rangeForm.locator('input[name="title"]').fill('期間で作る Work Item')
    await rangeForm.locator('select[name="assigneeUserId"]').selectOption({ label: 'Demo User (demo@example.com)' })
    await rangeForm.locator('input[name="startDate"]').fill('2026-06-15')
    await rangeForm.getByRole('button', { name: 'Issue を作成', exact: true }).click()
    await expect(rangeForm.getByTestId('create-issue-schedule-error')).toHaveText('開始日は期限と同じ日か、それより前にしてください。')
    expect(createdSchedules).toHaveLength(0)

    // A year the working-day counter cannot use (a typo like 0206) is named too, instead of the submit doing nothing.
    await rangeForm.locator('input[name="startDate"]').fill('0206-06-08')
    await rangeForm.getByRole('button', { name: 'Issue を作成', exact: true }).click()
    await expect(rangeForm.getByTestId('create-issue-schedule-error')).toHaveText('日付は 1000 年以降、期間は 100 年以内にしてください。')
    expect(createdSchedules).toHaveLength(0)

    await rangeForm.locator('input[name="startDate"]').fill('2026-06-08')
    await rangeForm.getByRole('button', { name: 'Issue を作成', exact: true }).click()
    await expect.poll(() => createdSchedules.at(-1)).toMatchObject({ mode: 'date-range', startDate: '2026-06-08', endDate: '2026-06-12', durationDays: 5 })
  })

  test('Issue #379: Gantt の倍率・今日線・1 行表示・進捗線を切り替え、チャートだけを横向きで印刷する', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    const display = page.getByTestId('task-gantt-display')
    const timeline = page.getByTestId('task-gantt-timeline-wireframe')
    await expect(page.getByTestId('task-gantt-today-line')).toBeVisible()
    await expect(page.getByTestId('task-gantt-today-column')).toHaveAttribute('aria-current', 'date')
    await expect(page.getByTestId('task-gantt-today-column')).toHaveAccessibleName('2026-06-05')

    await display.getByLabel('表示倍率').selectOption('week')
    await expect(page.getByRole('columnheader', { name: '2026-06-01 – 2026-06-07', exact: true })).toBeVisible()
    await expect(page.getByTestId('task-gantt-today-column')).toHaveAccessibleName('2026-06-01 – 2026-06-07')
    await expect(page.getByTestId('task-gantt-today-line')).toBeVisible()

    const standardHeight = (await timeline.boundingBox())?.height ?? 0
    const compact = display.getByRole('button', { name: '1 行表示', exact: true })
    await compact.click()
    await expect(compact).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('select[id^="gantt-mode-"]')).toHaveCount(0)
    await expect.poll(async () => (await timeline.boundingBox())?.height ?? 0).toBeLessThan(standardHeight / 2)
    await expect(page.getByTestId('task-gantt-bar-wireframe')).toBeVisible()

    const progressLine = display.getByRole('button', { name: '進捗線', exact: true })
    await progressLine.click()
    await expect(progressLine).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('task-gantt-progress-line')).toBeVisible()
    // The drawn line is hidden from screen readers, so its standing is also told in words.
    const progressSummary = page.getByRole('region', { name: '進捗線の状況', exact: true })
    await expect(progressSummary).toContainText(/今日時点で遅れ \d+ 件、先行 \d+ 件、予定どおり \d+ 件/u)
    await expect(progressSummary.getByRole('listitem').first()).toContainText(': ')

    // A three-day bar on the month scale is widened to stay visible, but its resize handle stays
    // at the real end date instead of the widened edge.
    await display.getByLabel('表示倍率').selectOption('month')
    // Measured until the month scale has laid out, since the bar and handle move separately.
    await expect.poll(async () => {
      const barBox = await page.getByTestId('task-gantt-bar-wireframe').boundingBox()
      const handleBox = await page.getByTestId('task-gantt-resize-wireframe').boundingBox()
      if (!barBox || !handleBox) return Number.POSITIVE_INFINITY
      return (handleBox.x + handleBox.width / 2) - (barBox.x + barBox.width / 2)
    }).toBeLessThan(0)

    await page.evaluate(() => {
      window.print = () => {
        const root = document.querySelector<HTMLElement>('[data-print-root="task-gantt"]')
        document.body.dataset.e2ePrinted = [
          document.documentElement.dataset.printTarget,
          root?.dataset.printPaper,
          root?.style.getPropertyValue('zoom') ? 'zoomed' : 'unzoomed',
        ].join(',')
      }
    })
    await display.getByRole('button', { name: 'A3 横で印刷', exact: true }).click()
    await expect(page.locator('body')).toHaveAttribute('data-e2e-printed', 'task-gantt,a3,zoomed')

    await page.emulateMedia({ media: 'print' })
    await expect(page.getByTestId('task-gantt-bar-wireframe')).toBeVisible()
    await expect(display).toBeHidden()
    await expect(page.getByRole('tab', { name: '期限順', exact: true })).toBeHidden()

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect(page.locator('html')).not.toHaveAttribute('data-print-target', /.*/)
    await expect(page.getByRole('tab', { name: '期限順', exact: true })).toBeVisible()
    await page.emulateMedia({ media: 'screen' })
  })

  test('Issue #379: Gantt の倍率・1 行表示・進捗線は表示中のビューに入り、再読み込み後も残る', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    const display = page.getByTestId('task-gantt-display')
    // Each change rewrites the view from the last rendered settings, so wait for it to render
    // before the next one; otherwise a slow render drops an earlier change.
    await display.getByLabel('表示倍率').selectOption('month')
    await expect(display.getByLabel('表示倍率')).toHaveValue('month')
    const compact = display.getByRole('button', { name: '1 行表示', exact: true })
    await compact.click()
    await expect(compact).toHaveAttribute('aria-pressed', 'true')
    const progressLine = display.getByRole('button', { name: '進捗線', exact: true })
    await progressLine.click()
    await expect(progressLine).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('task-gantt-progress-line')).toBeVisible()

    await page.reload()
    const reloadedDisplay = page.getByTestId('task-gantt-display')
    await expect(reloadedDisplay.getByLabel('表示倍率')).toHaveValue('month')
    await expect(reloadedDisplay.getByRole('button', { name: '1 行表示', exact: true }))
      .toHaveAttribute('aria-pressed', 'true')
    await expect(reloadedDisplay.getByRole('button', { name: '進捗線', exact: true }))
      .toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('task-gantt-progress-line')).toBeVisible()
  })

  test('Issue #379: Gantt の印刷は画面外で描画していない行も含める', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const fixture = referoTaskFixtures[0]!
    const tasks = Array.from({ length: 210 }, (_, index) => ({
      ...fixture,
      id: `print-${index}`,
      title: `Print task ${index}`,
    }))
    await mockAuthenticatedTaskPage(page, tasks)
    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('task-row-print-0')).toBeVisible()
    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    await expect(page.getByRole('tab', { name: '期限順', exact: true })).toHaveAttribute('aria-selected', 'true')

    const chartRows = page.getByTestId('task-gantt-scroll').locator('article[role="row"]')
    await expect(page.getByTestId('task-gantt-bar-print-0')).toBeVisible()
    expect(await chartRows.count()).toBeLessThan(210)

    await page.evaluate(() => {
      window.print = () => {
        document.body.dataset.e2ePrintedRows = String(
          document.querySelectorAll('[data-testid="task-gantt-scroll"] article[role="row"]').length,
        )
      }
    })
    await page.getByTestId('task-gantt-display').getByRole('button', { name: 'A4 横で印刷', exact: true }).click()
    await expect(page.locator('body')).toHaveAttribute('data-e2e-printed-rows', '210')

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect.poll(() => chartRows.count()).toBeLessThan(210)
  })

  test('Issue #379: Gantt を画面外の行も含めて PNG と SVG の画像に書き出す', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const fixture = referoTaskFixtures[0]!
    const tasks = Array.from({ length: 210 }, (_, index) => ({
      ...fixture,
      id: `image-${index}`,
      title: `Image task ${index}`,
    }))
    await mockAuthenticatedTaskPage(page, tasks)
    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('task-row-image-0')).toBeVisible()
    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    await expect(page.getByTestId('task-gantt-bar-image-0')).toBeVisible()
    const chartRows = page.getByTestId('task-gantt-scroll').locator('article[role="row"]')
    expect(await chartRows.count()).toBeLessThan(210)

    const display = page.getByTestId('task-gantt-display')
    const svgDownload = page.waitForEvent('download')
    await display.getByRole('button', { name: 'SVG 画像で書き出す', exact: true }).click()
    const svgFile = await svgDownload
    expect(svgFile.suggestedFilename()).toMatch(/^gantt-\d{4}-\d{2}-\d{2}\.svg$/u)
    const svgPath = await svgFile.path()
    const svg = await readFile(svgPath, 'utf8')
    expect(svg).toContain('>Image task 0<')
    expect(svg).toContain('>Image task 209<')

    const pngDownload = page.waitForEvent('download')
    await display.getByRole('button', { name: 'PNG 画像で書き出す', exact: true }).click()
    const pngFile = await pngDownload
    expect(pngFile.suggestedFilename()).toMatch(/^gantt-\d{4}-\d{2}-\d{2}\.png$/u)
    const png = await readFile(await pngFile.path())
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    // The image uses one-line rows and is at least as tall as every row together.
    expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(210 * 48)
    await expect(page.getByTestId('task-gantt-export-error')).toHaveCount(0)
  })

  test('Issue #379: Gantt は 300 行を 1 つのチャートでスクロールし、見えている付近の行だけを描画する', async ({ page }) => {
    await setScheduleFixtureClock(page)
    const fixture = referoTaskFixtures[0]!
    const tasks = Array.from({ length: 300 }, (_, index) => ({
      ...fixture,
      id: `scroll-${index}`,
      title: `Scroll task ${String(index).padStart(3, '0')}`,
    }))
    await mockAuthenticatedTaskPage(page, tasks)
    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('task-row-scroll-0')).toBeVisible()
    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    await page.getByTestId('task-gantt-compact').click()

    const chart = page.getByTestId('task-gantt-scroll')
    const chartRows = chart.locator('article[role="row"]')
    await expect(chart).toHaveAttribute('aria-rowcount', '301')
    await expect(chart.getByRole('columnheader', { name: 'タスク / 担当者' })).toBeVisible()
    expect(await chartRows.count()).toBeLessThan(100)
    await expect(page.getByTestId('task-gantt-show-more')).toHaveCount(0)

    // Scrolling to the end reaches the last row in the same chart, with the header still on top.
    await chart.evaluate((element) => { element.scrollTop = element.scrollHeight })
    const lastRow = chart.locator('article[aria-rowindex="301"]')
    await expect(lastRow).toBeVisible()
    await expect(lastRow).toContainText('Scroll task')
    await expect(chart.getByRole('columnheader', { name: 'タスク / 担当者' })).toBeVisible()
    expect(await chartRows.count()).toBeLessThan(100)
    await expect(chart.locator('article[aria-rowindex="2"]')).toHaveCount(0)
    await expect(page.getByTestId('task-gantt-today-line')).toBeVisible()

    await chart.evaluate((element) => { element.scrollTop = 0 })
    await expect(chart.locator('article[aria-rowindex="2"]')).toBeVisible()
  })

  test('Issue #379: WBS の表は段階表示で隠れている行も含めて表だけを印刷する', async ({ page }) => {
    const fixture = referoTaskFixtures[0]!
    const tasks = Array.from({ length: 210 }, (_, index) => ({
      ...fixture,
      id: `print-${index}`,
      title: `Print task ${index}`,
    }))
    await mockAuthenticatedTaskPage(page, tasks)
    await page.goto('/projects/refero/plan?mode=list')
    const tableRows = page.locator('[data-print-root="task-table"] tbody tr[data-testid^="task-row-"]')
    await expect(page.getByTestId('task-row-print-0')).toBeVisible()
    await expect(page.getByTestId('task-table-show-more')).toBeVisible()
    await expect(tableRows).toHaveCount(200)

    await page.evaluate(() => {
      window.print = () => {
        const root = document.querySelector<HTMLElement>('[data-print-root="task-table"]')
        document.body.dataset.e2ePrinted = [
          document.documentElement.dataset.printTarget,
          root?.dataset.printPaper,
          String(document.querySelectorAll('[data-print-root="task-table"] tbody tr[data-testid^="task-row-"]').length),
        ].join(',')
      }
    })
    const printButtons = page.getByTestId('task-table-print')
    await printButtons.getByRole('button', { name: 'A3 横で印刷', exact: true }).click()
    await expect(page.locator('body')).toHaveAttribute('data-e2e-printed', 'task-table,a3,210')

    await page.emulateMedia({ media: 'print' })
    await expect(page.getByTestId('task-row-print-209')).toBeVisible()
    await expect(printButtons).toBeHidden()
    await expect(page.getByRole('tab', { name: '期限順', exact: true })).toBeHidden()
    // The row action column is left off the paper, so the last printed column ends at the
    // table's right edge instead of leaving the action column's width blank.
    const printedEdges = await page.evaluate(() => {
      const table = document.querySelector('[data-print-root="task-table"] table')
      const headers = Array.from(table?.querySelectorAll('thead th') ?? [])
      const printedHeaders = headers.filter((header) => header.getClientRects().length > 0)
      return {
        lastPrintedHeaderRight: printedHeaders.at(-1)?.getBoundingClientRect().right ?? 0,
        printedHeaderCount: printedHeaders.length,
        renderedColumnCount: Array.from(table?.querySelectorAll('col') ?? [])
          .filter((column) => getComputedStyle(column).display !== 'none').length,
        tableRight: table?.getBoundingClientRect().right ?? 0,
        totalHeaderCount: headers.length,
      }
    })
    expect(printedEdges.printedHeaderCount).toBe(printedEdges.totalHeaderCount - 1)
    expect(printedEdges.renderedColumnCount).toBe(printedEdges.printedHeaderCount)
    expect(Math.abs(printedEdges.tableRight - printedEdges.lastPrintedHeaderRight)).toBeLessThan(2)

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect(page.locator('html')).not.toHaveAttribute('data-print-target', /.*/)
    await expect(tableRows).toHaveCount(200)
    await expect(page.getByTestId('task-table-show-more')).toBeVisible()
    await page.emulateMedia({ media: 'screen' })
  })

  test('Issue #463: 別 Project へ移ると、その Project の saved views が決まるまで一覧を読まない', async ({ page }) => {
    let releaseRoadmapViews: (() => void) | undefined
    const roadmapViewsGate = new Promise<void>((resolve) => {
      releaseRoadmapViews = resolve
    })
    let roadmapViewsRequested: (() => void) | undefined
    const roadmapViewsSeen = new Promise<void>((resolve) => {
      roadmapViewsRequested = resolve
    })
    await page.route(/\/api\/task-views(?:\?.*)?$/u, async (route) => {
      const scopeText = new URL(route.request().url()).searchParams.get('scope')
      const scope: unknown = scopeText ? JSON.parse(scopeText) : undefined
      if (
        typeof scope === 'object' && scope !== null &&
        'projectId' in scope && scope.projectId === 'product-roadmap'
      ) {
        roadmapViewsRequested?.()
        await roadmapViewsGate
      }
      await route.fallback()
    })
    const roadmapListRequests: string[] = []
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (request.method() === 'GET' && url.pathname === '/api/projects/product-roadmap/issues') {
        roadmapListRequests.push(url.search)
      }
    })
    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()

    // Client-side navigation keeps the page mounted, as a sidebar link does.
    await page.evaluate(() => {
      window.history.pushState(window.history.state, '', '/projects/product-roadmap/plan?mode=list')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await roadmapViewsSeen
    // While the saved views of the new Project are pending, its list is not read with the previous
    // Project's layout, so no unfiltered request can start.
    await page.evaluate(() => new Promise<void>((resolve) => {
      setTimeout(resolve, 500)
    }))
    expect(roadmapListRequests).toEqual([])

    releaseRoadmapViews?.()
    await expect.poll(() => roadmapListRequests.length).toBeGreaterThan(0)
    expect(roadmapListRequests[0]).toBe('?limit=200&includeArchived=true')
  })

  test('Issue #463: 期限カレンダーでも teamId なしの issueId リンクで期間外の Work Item を開ける', async ({ page }) => {
    // The June fixtures lie outside the September calendar that opens by default.
    await page.clock.setFixedTime(new Date('2026-09-15T03:00:00.000Z'))
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await expect(page.getByTestId('task-calendar-month-navigation-period')).toHaveText(
      '2026-09-01 – 2026-09-30',
    )
    const calendarUrl = new URL(page.url())
    calendarUrl.searchParams.delete('teamId')
    calendarUrl.searchParams.set('issueId', 'wireframe')

    await page.goto(`${calendarUrl.pathname}${calendarUrl.search}`)

    await expect(page.getByTestId('task-calendar-month-navigation-period')).toHaveText(
      '2026-09-01 – 2026-09-30',
    )
    await expect(page.getByTestId('task-detail-pane').locator('input[name="title"]')).toHaveValue(
      '新しいランディングページのワイヤーフレーム作成',
    )
    await expect(page.getByTestId('task-calendar-item-wireframe')).toHaveCount(0)
  })

  test('Issue #463: teamId なしリンクの Work Item 参照が一時的に失敗しても再試行で開ける', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-15T03:00:00.000Z'))
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await expect(page.getByTestId('task-calendar-month-navigation')).toBeVisible()
    const calendarUrl = new URL(page.url())
    calendarUrl.searchParams.delete('teamId')
    calendarUrl.searchParams.set('issueId', 'wireframe')
    let failedLookups = 0
    await page.route(/.*\/api\/teams\/core-team\/issues\/wireframe(?:\?.*)?$/u, async (route) => {
      if (route.request().method() === 'GET' && failedLookups === 0) {
        failedLookups += 1
        await route.fulfill({
          status: 503,
          json: { code: 'ProjectIssuesUnavailable', message: 'issues.error.loading' },
        })
        return
      }
      await route.fallback()
    })

    await page.goto(`${calendarUrl.pathname}${calendarUrl.search}`)

    const retry = page.getByTestId('project-task-error').getByRole('button')
    await expect(retry).toBeVisible()
    expect(failedLookups).toBe(1)
    await retry.click()
    await expect(page.getByTestId('task-detail-pane').locator('input[name="title"]')).toHaveValue(
      '新しいランディングページのワイヤーフレーム作成',
    )
  })

  test('Issue #463: teamId なしリンクの参照で session が失効したらログインへ戻す', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-09-15T03:00:00.000Z'))
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await expect(page.getByTestId('task-calendar-month-navigation')).toBeVisible()
    const calendarUrl = new URL(page.url())
    calendarUrl.searchParams.delete('teamId')
    calendarUrl.searchParams.set('issueId', 'wireframe')
    await page.route(/.*\/api\/teams\/core-team\/issues\/wireframe(?:\?.*)?$/u, async (route) => {
      await route.fulfill({
        status: 403,
        json: { code: 'EnterpriseSessionExpired', message: 'Enterprise session expired.' },
      })
    })

    await page.goto(`${calendarUrl.pathname}${calendarUrl.search}`)

    await expect(page).toHaveURL(/\/login\?returnTo=/u)
  })

  test('Issue #463: 表示中の月の外へ移したカードの後は月ナビゲーションへフォーカスを移す', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')

    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    const calendarCard = page.getByTestId('task-calendar-item-wireframe')
    await calendarCard.focus()
    // The card starts on 2026-06-01, so one day earlier leaves the shown month.
    await page.keyboard.press('ArrowLeft')

    const preview = page.getByRole('dialog', { name: '一括操作の事前確認' })
    await expect(preview).toContainText('2026-05-31')
    await preview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(calendarCard).toHaveCount(0)
    await expect(
      page.getByTestId('task-calendar-month-navigation').getByRole('button', {
        name: '前の月',
        exact: true,
      }),
    ).toBeFocused()
  })

  test('Issue #383: 行メニューの複製で写した下書きを直してから作成する', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    const createRequest = page.waitForRequest((request) =>
      request.method() === 'POST' &&
      new URL(request.url()).pathname.endsWith('/api/teams/core-team/issues'))

    await page.getByTestId('task-row-wireframe').click({ button: 'right' })
    await page.getByTestId('project-task-action-context-menu')
      .getByRole('menuitem', { name: 'Work Item を複製', exact: true }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    await expect(createTaskForm.getByTestId('create-task-duplicate-note')).toBeVisible()
    const title = createTaskForm.locator('input[name="title"]')
    await expect(title).toHaveValue('新しいランディングページのワイヤーフレーム作成')
    await expect(createTaskForm.locator('select[name="assigneeUserId"]')).toHaveValue('sato@example.com')
    await expect(createTaskForm.locator('select[name="priority"]')).toHaveValue('high')
    await expect(createTaskForm.locator('select[name="scheduleMode"]')).toHaveValue('date-range')
    await expect(createTaskForm.locator('input[name="scheduleStartDate"]')).toHaveValue('2026-06-01')
    expect(requestCounts.issueCreates).toBe(0)

    await title.fill('新しいランディングページのワイヤーフレーム作成（第2版）')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    const body: unknown = (await createRequest).postDataJSON()
    expect(body).toMatchObject({
      assigneeUserId: 'sato@example.com',
      priority: 'high',
      schedule: { endDate: '2026-06-03', mode: 'date-range', startDate: '2026-06-01' },
      title: '新しいランディングページのワイヤーフレーム作成（第2版）',
    })
    await expect.poll(() => requestCounts.issueCreates).toBe(1)
  })

  test('Issue #188: Calendar は2日を選んだ期間 task を作成し再読込後も保持する', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await page.getByRole('button', {
      name: '2026-06-08 を始点または終点にして期間を作成',
    }).click()
    await page.getByRole('button', {
      name: '2026-06-10 を始点または終点にして期間を作成',
    }).click()

    const createTaskForm = page.getByTestId('create-task-form')

    await expect(createTaskForm.locator('select[name="scheduleMode"]')).toHaveValue('date-range')
    await expect(createTaskForm.locator('input[name="scheduleStartDate"]')).toHaveValue('2026-06-08')
    await expect(createTaskForm.locator('input[name="scheduleEndDate"]')).toHaveValue('2026-06-10')

    await createTaskForm.locator('input[name="title"]').fill('Calendar range task')
    await createTaskForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    const createdCard = page.getByTestId('task-calendar-item-calendar-range-task')

    await expect(createdCard).toContainText('Calendar range task')
    await expect(createdCard).toContainText('期間')
    await expect(createdCard).toContainText('2026-06-08 – 2026-06-10')
    await expect.poll(() => requestCounts.issueCreates).toBe(1)

    await page.reload()
    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await expect(page.getByTestId('task-calendar-item-calendar-range-task')).toContainText(
      '2026-06-08 – 2026-06-10',
    )
  })

  test('Issue #337: 新規 Work Item は Workspace の稼働曜日と休日で稼働日数を数える', async ({ page }) => {
    const workingWeekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
    await page.route('**/api/workspace/calendar-settings', async (route) => {
      await route.fulfill({
        json: {
          fiscalYearStartMonth: 4,
          weekStartDay: 1,
          workingWeekdays,
          holidays: ['2026-06-09', '2026-06-10'],
          publicHolidays: 'none',
        },
      })
    })
    await setScheduleFixtureClock(page)
    const calendarSettingsResponse = page.waitForResponse('**/api/workspace/calendar-settings')
    await page.goto('/projects/refero/plan?mode=list')
    await calendarSettingsResponse

    await page.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await page.getByRole('button', {
      name: '2026-06-08 を始点または終点にして期間を作成',
    }).click()
    await page.getByRole('button', {
      name: '2026-06-13 を始点または終点にして期間を作成',
    }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('Workspace calendar task')
    await createTaskForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
    const createRequest = page.waitForRequest((request) =>
      request.method() === 'POST' && /\/api\/teams\/[^/]+\/issues$/u.test(new URL(request.url()).pathname))
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    // 6/8–6/13 has six days: the Workspace holidays 6/9 and 6/10 are skipped and Saturday 6/13
    // counts, so four working days instead of the Monday-to-Friday default's five.
    const body: unknown = (await createRequest).postDataJSON()
    expect(body).toMatchObject({
      schedule: {
        calendarPolicy: { holidays: ['2026-06-09', '2026-06-10'], timeZone: 'Asia/Tokyo', workingWeekdays },
        durationDays: 4,
        endDate: '2026-06-13',
        mode: 'date-range',
        startDate: '2026-06-08',
      },
    })
  })

  test('Issue #337: 稼働カレンダーを取得できないときは既定で扱うことを示し再読み込みできる', async ({ page }) => {
    let calendarReads = 0
    await page.route('**/api/workspace/calendar-settings', async (route) => {
      calendarReads += 1
      if (calendarReads === 1) {
        await route.fulfill({ status: 500, json: { message: 'unavailable' } })
        return
      }
      await route.fulfill({
        json: { fiscalYearStartMonth: 1, weekStartDay: 1, workingWeekdays: ['monday'], holidays: [] },
      })
    })
    // The Team and Project calendar reads succeed, so the notice is about the Workspace calendar.
    const policy = { workingWeekdays: ['monday'], holidays: [], timeZone: 'Asia/Tokyo', calendarSource: 'shared' }
    await page.route((url) => /^\/api\/teams\/[^/]+\/work-calendar$/.test(url.pathname), async (route) => {
      await route.fulfill({
        json: {
          scope: { kind: 'project', teamId: 'core-team', projectId: 'refero' },
          changeAdjustment: 'keep-duration',
          resolvedPolicy: policy,
          inheritedPolicy: policy,
          canManage: false,
        },
      })
    })
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')

    const calendarError = page.getByTestId('project-workspace-calendar-error')
    await expect(calendarError).toContainText('Workspace の稼働カレンダーを取得できませんでした。')
    await calendarError.getByRole('button', { name: 'もう一度読み込む' }).click()
    await expect(calendarError).toHaveCount(0)
    expect(calendarReads).toBe(2)
  })

  test('Issue #188: schedule preview の permission error は理由を表示し更新しない', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      forbiddenSchedulePreviewIssueKeys: [
        createIssueCollaborationKey('core-team', 'wireframe'),
      ],
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const bar = page.getByTestId('task-gantt-bar-wireframe')

    await bar.focus()
    await page.keyboard.press('ArrowRight')

    await expect(page.getByTestId('task-action-feedback')).toContainText(
      'このスケジュールを変更する権限がありません。',
    )
    await expect.poll(() => requestCounts.schedulePreviews).toBe(1)
    expect(requestCounts.issueUpdates).toBe(0)
    expect(requestCounts.scheduleConfirms).toBe(0)
    await expect(page.getByRole('dialog', { name: '一括操作の事前確認' })).toHaveCount(0)
  })

  test('Issue #188: schedule の revision conflict は optimistic 表示を戻して理由を示す', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      revisionConflictIssueKeys: [createIssueCollaborationKey('core-team', 'wireframe')],
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    const bar = page.getByTestId('task-gantt-bar-wireframe')
    const row = page.locator('article').filter({ has: bar })
    const startDate = row.locator('input[id^="gantt-start-"]')
    const endDate = row.locator('input[id^="gantt-end-"]')

    await expect(startDate).toHaveValue('2026-06-01')
    await expect(endDate).toHaveValue('2026-06-03')
    await bar.focus()
    await page.keyboard.press('ArrowRight')

    const preview = page.getByRole('dialog', { name: '一括操作の事前確認' })

    await expect(preview).toContainText('2026-06-02 – 2026-06-04')
    await preview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(preview).toHaveCount(0)
    await expect(startDate).toHaveValue('2026-06-01')
    await expect(endDate).toHaveValue('2026-06-03')
    await expect(page.getByTestId('task-action-feedback')).toContainText(
      '別の変更と競合しました。最新の内容を確認してください。',
    )
    await expect.poll(() => requestCounts.schedulePreviews).toBe(1)
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)
  })

  test('Issue #866: 稼働日カレンダーを読めなかった作成フォームは、入力を残したまま読み込み直して期間で作れる', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    let calendarFailures = 1
    await page.route((url) => url.pathname.endsWith('/work-calendar'), async (route) => {
      if (calendarFailures > 0) {
        calendarFailures -= 1
        await route.fulfill({ status: 503, json: { error: 'Unavailable' } })
        return
      }
      await fulfillWeekdayWorkCalendar(route)
    })
    const createdSchedules: unknown[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const body: unknown = route.request().postDataJSON()
        createdSchedules.push(typeof body === 'object' && body !== null && 'schedule' in body ? body.schedule : undefined)
      }
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?create=1&projectId=refero&startDate=2026-06-08&dueDate=2026-06-12')
    const form = page.getByTestId('create-issue-form')
    await form.locator('input[name="title"]').fill('読み込み直して作る Work Item')
    await form.locator('select[name="assigneeUserId"]').selectOption({ label: 'Demo User (demo@example.com)' })
    await form.getByRole('button', { name: 'Issue を作成', exact: true }).click()
    await expect(form.getByTestId('create-issue-schedule-error')).toContainText('稼働日カレンダーを読み込めない')
    expect(createdSchedules).toHaveLength(0)

    await form.getByTestId('create-issue-calendar-retry').click()
    await expect(form.getByTestId('create-issue-schedule-error')).toBeHidden()
    await expect(form.locator('input[name="title"]')).toHaveValue('読み込み直して作る Work Item')
    await form.getByRole('button', { name: 'Issue を作成', exact: true }).click()
    await expect.poll(() => createdSchedules.at(-1)).toMatchObject({ mode: 'date-range', startDate: '2026-06-08', endDate: '2026-06-12', durationDays: 5 })
  })

  test('Issue #866: 作成フォームは稼働日カレンダーの読み直しに失敗したら、前に読めたカレンダーで期間を送らない', async ({ page }) => {
    // The clock runs here, so the calendar's read can outlast SWR's dedupe window.
    await page.clock.install({ time: new Date('2026-06-05T03:00:00.000Z') })
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    let calendarReads = 0
    await page.route((url) => url.pathname.endsWith('/work-calendar'), async (route) => {
      calendarReads += 1
      // Only the first read succeeds; every read after it fails.
      if (calendarReads === 1) {
        await fulfillWeekdayWorkCalendar(route)
        return
      }
      await route.fulfill({ status: 503, json: { error: 'Unavailable' } })
    })
    const createdSchedules: unknown[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const body: unknown = route.request().postDataJSON()
        createdSchedules.push(typeof body === 'object' && body !== null && 'schedule' in body ? body.schedule : undefined)
      }
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?create=1&projectId=refero&startDate=2026-06-08&dueDate=2026-06-12')
    const form = page.getByTestId('create-issue-form')
    const project = form.locator('select[name="assignedProjectId"]')
    await expect(project).toHaveValue('refero')
    await expect.poll(() => calendarReads).toBe(1)

    // Choosing another Project and coming back reads the Project's calendar again, and that read fails.
    const otherProject = await project.locator('option').evaluateAll((options) => options
      .map((option) => option instanceof HTMLOptionElement ? option.value : '')
      .find((value) => value !== '' && value !== 'refero'))
    expect(otherProject).toBeTruthy()
    if (!otherProject) return
    await project.selectOption(otherProject)
    await page.clock.fastForward(31_000)
    await project.selectOption('refero')
    await expect.poll(() => calendarReads).toBeGreaterThanOrEqual(3)

    await form.locator('input[name="title"]').fill('古いカレンダーで送らない Work Item')
    await form.locator('select[name="assigneeUserId"]').selectOption({ label: 'Demo User (demo@example.com)' })
    await form.getByRole('button', { name: 'Issue を作成', exact: true }).click()
    await expect(form.getByTestId('create-issue-schedule-error')).toContainText('稼働日カレンダーを読み込めない')
    expect(createdSchedules).toHaveLength(0)
  })

  test('Issue #866: 作成フォームは稼働日カレンダーを読み直している間、前に読めたカレンダーで期間を送らない', async ({ page }) => {
    // The clock runs here, so the calendar's read can outlast SWR's dedupe window.
    await page.clock.install({ time: new Date('2026-06-05T03:00:00.000Z') })
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    let calendarReads = 0
    let releaseHeldRead: (() => void) | undefined
    const heldRead = new Promise<void>((resolve) => {
      releaseHeldRead = resolve
    })
    await page.route((url) => url.pathname.endsWith('/work-calendar'), async (route) => {
      calendarReads += 1
      // The Project's second read waits until the test lets it answer.
      if (calendarReads >= 2 && route.request().url().includes('refero')) await heldRead
      await fulfillWeekdayWorkCalendar(route)
    })
    const createdSchedules: unknown[] = []
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const body: unknown = route.request().postDataJSON()
        createdSchedules.push(typeof body === 'object' && body !== null && 'schedule' in body ? body.schedule : undefined)
      }
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?create=1&projectId=refero&startDate=2026-06-08&dueDate=2026-06-12')
    const form = page.getByTestId('create-issue-form')
    const project = form.locator('select[name="assignedProjectId"]')
    await expect(project).toHaveValue('refero')
    await expect.poll(() => calendarReads).toBe(1)

    // Choosing another Project and coming back reads the Project's calendar again, and that read is held.
    const otherProject = await project.locator('option').evaluateAll((options) => options
      .map((option) => option instanceof HTMLOptionElement ? option.value : '')
      .find((value) => value !== '' && value !== 'refero'))
    expect(otherProject).toBeTruthy()
    if (!otherProject) return
    await project.selectOption(otherProject)
    await page.clock.fastForward(31_000)
    await project.selectOption('refero')
    await expect.poll(() => calendarReads).toBeGreaterThanOrEqual(3)

    await form.locator('input[name="title"]').fill('読み直し中は送らない Work Item')
    await form.locator('select[name="assigneeUserId"]').selectOption({ label: 'Demo User (demo@example.com)' })
    const submit = form.getByRole('button', { name: 'Issue を作成', exact: true })
    await submit.click()
    await expect(form.getByTestId('create-issue-schedule-error')).toContainText('稼働日カレンダーを読み込んでいます')
    expect(createdSchedules).toHaveLength(0)

    // Once the read answers, the same form sends the range.
    releaseHeldRead?.()
    await expect(async () => {
      // Pressed again only while nothing was sent, so a single Work Item is created.
      if (createdSchedules.length === 0) await submit.click()
      expect(createdSchedules).toHaveLength(1)
    }).toPass()
    await expect(form.getByTestId('create-issue-schedule-error')).toHaveCount(0)
  })

  test('Issue #866: 作成フォームは URL の日付が実在しない日なら初期値に使わない', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    await page.route((url) => url.pathname.endsWith('/work-calendar'), fulfillWeekdayWorkCalendar)
    await page.goto('/teams/core-team/issues?create=1&projectId=refero&startDate=2026-02-31&dueDate=2026-13-01')
    const form = page.getByTestId('create-issue-form')
    await expect(form.locator('select[name="assignedProjectId"]')).toHaveValue('refero')
    // Neither date is taken, so the start stays empty and the due date falls back to today.
    await expect(form.locator('input[name="startDate"]')).toHaveValue('')
    await expect(form.locator('input[name="dueDate"]')).toHaveValue('2026-06-05')
  })

  test('AI activity entry follows effective preference and workspace policy', async ({ page }) => {
    let preferenceEnabled = false
    let policyEnabled = true
    await page.route('**/api/ai-assistance/preferences/me', (route) => route.fulfill({
      json: { ...aiAssistancePreferenceFixture, enabled: preferenceEnabled },
    }))
    await page.route('**/api/ai-assistance/policy', (route) => route.fulfill({
      json: { ...aiAssistancePolicyFixture, enabled: policyEnabled },
    }))
    const launcher = page.getByRole('button', { name: 'AIアクティビティ', exact: true })
    await page.goto('/home')
    await expect(page.getByTestId('home-group-attention')).toBeVisible()
    await expect(launcher).toHaveCount(0)
    preferenceEnabled = true
    policyEnabled = false
    await page.reload()
    await expect(page.getByTestId('home-group-attention')).toBeVisible()
    await expect(launcher).toHaveCount(0)
    policyEnabled = true
    await page.reload()
    await expect(launcher).toBeVisible()
    await launcher.click()
    await expect(page.getByRole('dialog', { name: 'AIアクティビティ' })).toBeVisible()
  })

  test('低速なタスクAPIを読み上げて一度だけ取得し、キーボード操作を保ったまま復帰する', async ({
    page,
  }) => {
    await page.route('**/api/ai-assistance/preferences/me', (route) => route.fulfill({ json: aiAssistancePreferenceFixture }))
    await page.route('**/api/ai-assistance/policy', (route) => route.fulfill({ json: aiAssistancePolicyFixture }))
    let releaseTaskResponse: () => void = () => undefined
    let markTaskRequestStarted: () => void = () => undefined
    const taskResponseGate = new Promise<void>((resolve) => {
      releaseTaskResponse = resolve
    })
    const taskRequestStarted = new Promise<void>((resolve) => {
      markTaskRequestStarted = resolve
    })
    let interceptedTaskRequestCount = 0

    await page.route('**/api/projects/refero/issues**', async (route) => {
      interceptedTaskRequestCount += 1
      markTaskRequestStarted()
      await taskResponseGate
      await route.fallback()
    })

    try {
      await page.goto('/projects/refero/plan?mode=list')
      await taskRequestStarted

      const taskMain = page.locator('main.workbench-shell > section.workbench-main')
      const taskLoadingStatus = page.getByRole('status').filter({ hasText: 'タスク一覧を確認しています。' })
      await expect(taskMain).toHaveAttribute('aria-busy', 'true')
      await expect(taskLoadingStatus).toHaveText('タスク一覧を確認しています。')
      await expect(page.getByRole('status', { name: 'AIアクティビティ', exact: true })).toHaveText('待機中')
      await expect(page.getByTestId('task-row-wireframe')).toHaveCount(0)

      const searchTrigger = page.getByTestId('sidebar-search-trigger')
      await searchTrigger.focus()
      await page.keyboard.press('ControlOrMeta+K')
      await expect(
        page.getByRole('dialog', { name: 'Workspace command menu' })
          .getByRole('combobox'),
      ).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(searchTrigger).toBeFocused()

      const requestCounts = getMockRequestCounts(page)
      expect(interceptedTaskRequestCount).toBe(1)
      expect(requestCounts.issueCreates).toBe(0)
      expect(requestCounts.issueUpdates).toBe(0)
      expect(requestCounts.taskCreates).toBe(0)
      expect(requestCounts.taskStatusUpdates).toBe(0)

      releaseTaskResponse()

      await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
      await expect(taskLoadingStatus).toHaveCount(0)
      await expect(page.getByRole('status', { name: 'AIアクティビティ', exact: true })).toHaveText('待機中')
      await expect(taskMain).toHaveAttribute('aria-busy', 'false')
      expect(interceptedTaskRequestCount).toBe(1)
      expect(requestCounts.projectIssues.refero).toBe(1)
    } finally {
      releaseTaskResponse()
    }
  })

  test('command menuのquick createは同じ画面から繰り返し作成フォームを開く', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&mode=list')

    const searchTrigger = page.getByTestId('sidebar-search-trigger')
    await expect(searchTrigger).toBeVisible()
    await searchTrigger.focus()
    await page.keyboard.press('ControlOrMeta+K')
    await expect(page.getByRole('dialog', { name: 'Workspace command menu' }).getByRole('combobox')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(searchTrigger).toBeFocused()

    const openQuickCreate = async () => {
      await expect(page.getByTestId('sidebar-search-trigger')).toBeVisible()
      await page.keyboard.press('ControlOrMeta+K')
      const commandMenu = page.getByRole('dialog', { name: 'Workspace command menu' })
      await expect(commandMenu.getByRole('combobox')).toBeFocused()
      await commandMenu.getByRole('option', { name: /この一覧で Work Item を作成/ }).click()
    }

    await openQuickCreate()
    const createTaskForm = page.getByTestId('create-task-form')
    await expect(createTaskForm).toBeVisible()
    await expect(page).not.toHaveURL(/(?:\?|&)create=1(?:&|$)/)

    await createTaskForm.getByRole('button', { name: 'キャンセル' }).click()
    await expect(createTaskForm).toHaveCount(0)

    await openQuickCreate()
    await expect(createTaskForm).toBeVisible()

    await page.goto('/teams/core-team/issues')
    await openQuickCreate()
    await expect(page.getByTestId('create-issue-form')).toBeVisible()
    await expect(page).not.toHaveURL(/(?:\?|&)create=1(?:&|$)/)
  })

  test('Issue #866: 計画タブへの作成フォームのリンクは URL に一覧を残し、読み直しても一覧のまま', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&create=1')

    const createTaskForm = page.getByTestId('create-task-form')
    await expect(createTaskForm).toBeVisible()
    // The list consumed the create parameter, and the URL still names the list.
    await expect(page).toHaveURL(/[?&]mode=list(?:&|$)/)
    await expect(page).not.toHaveURL(/(?:\?|&)create=1(?:&|$)/)

    await createTaskForm.getByRole('button', { name: 'キャンセル' }).click()
    await expect(createTaskForm).toHaveCount(0)
    await page.reload()
    await expect(page.getByTestId('tasks-heading')).toBeVisible()
    await expect(page.getByTestId('plan')).toHaveCount(0)
  })

  test('Issue #866: 作成中に mode=list のない Work Item のリンクで同じ計画タブを開いても下書きを残す', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&create=1')
    const createTaskForm = page.getByTestId('create-task-form')
    const title = createTaskForm.locator('input[name="title"]')
    await title.fill('リンクをまたぐ下書き')

    // A search result links the Work Item without mode=list; the list stays mounted for it.
    await page.evaluate(() => {
      const currentState: unknown = window.history.state
      window.history.pushState({
        ...(typeof currentState === 'object' ? currentState : null),
        idx: (typeof currentState === 'object' && currentState !== null && 'idx' in currentState &&
          typeof currentState.idx === 'number' ? currentState.idx : 0) + 1,
        key: 'search-result-link',
      }, '', '/projects/refero/plan?teamId=core-team&issueId=wireframe')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(title).toHaveValue('リンクをまたぐ下書き')
    await expect(page.getByTestId('plan')).toHaveCount(0)
  })

  test('command menuから現状を調べると、入れた語で根拠を探した画面が開く', async ({ page }) => {
    const askedQuestions: string[] = []
    let failLookups = false
    await page.route('**/ask/candidates', async (route) => {
      if (failLookups) {
        await route.fulfill({ status: 500, json: { message: 'unavailable' } })
        return
      }
      const body: unknown = route.request().postDataJSON()
      if (typeof body === 'object' && body !== null && 'question' in body && typeof body.question === 'string') {
        askedQuestions.push(body.question)
      }
      await route.fulfill({ json: workspaceAskCandidatesFixture })
    })
    await page.goto('/home')

    await expect(page.getByTestId('sidebar-search-trigger')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+K')
    const commandMenu = page.getByRole('dialog', { name: 'Workspace command menu' })
    // A replacement pattern in the question is shown as typed, not expanded.
    await commandMenu.getByRole('combobox').fill('$& 予算')
    await expect(commandMenu.getByRole('option', { name: '「$& 予算」の現状を調べる' })).toBeVisible()
    // A question longer than the lookup accepts is explained instead of opening a screen that fails.
    await commandMenu.getByRole('combobox').fill('あ'.repeat(1_001))
    await expect(commandMenu.getByText('質問は 1,000 文字以内にしてください（いま 1,001 文字）。短くしてから調べてください。')).toHaveCount(2)
    await expect(commandMenu.getByRole('option', { name: /の現状を調べる/ })).toBeDisabled()
    await expect(commandMenu.getByRole('option', { name: /の前例を探す/ })).toBeDisabled()
    await commandMenu.getByRole('combobox').fill('MK-12 の進み具合')
    await commandMenu.getByRole('option', { name: '「MK-12 の進み具合」の現状を調べる' }).click()

    await expect(page).toHaveURL(/\/ask\?q=MK-12/)
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('MK-12 の進み具合')
    await expect(page.getByText('MK-12 ログイン画面の不具合を直す').first()).toBeVisible()
    expect(askedQuestions).toEqual(['MK-12 の進み具合'])

    await page.getByRole('textbox', { name: '質問' }).fill('リリース手順')
    await page.getByRole('button', { name: '根拠を探す' }).click()
    await expect(page).toHaveURL(/\/ask\?q=%E3%83%AA/)
    await expect(page.getByText('MK-12 ログイン画面の不具合を直す').first()).toBeVisible()
    expect(askedQuestions).toEqual(['MK-12 の進み具合', 'リリース手順'])

    // Opening the empty screen from the search menu drops the question and its sources.
    await page.keyboard.press('ControlOrMeta+K')
    await commandMenu.getByRole('option', { name: /^現状を調べる/ }).click()
    await expect(page).toHaveURL(/\/ask$/)
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('')
    await expect(page.getByText('MK-12 ログイン画面の不具合を直す')).toHaveCount(0)

    // Back returns to the earlier question, looked up again so access revoked meanwhile is checked.
    await page.goBack()
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('リリース手順')
    await expect(page.getByText('MK-12 ログイン画面の不具合を直す').first()).toBeVisible()
    expect(askedQuestions).toEqual(['MK-12 の進み具合', 'リリース手順', 'リリース手順'])

    // Asking the same question again from the search menu drops an unsent draft and looks it up again.
    await page.getByRole('textbox', { name: '質問' }).fill('送っていない下書き')
    await page.keyboard.press('ControlOrMeta+K')
    await commandMenu.getByRole('combobox').fill('リリース手順')
    await commandMenu.getByRole('option', { name: '「リリース手順」の現状を調べる' }).click()
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('リリース手順')
    await expect(page.getByText('MK-12 ログイン画面の不具合を直す').first()).toBeVisible()
    expect(askedQuestions).toEqual(['MK-12 の進み具合', 'リリース手順', 'リリース手順', 'リリース手順'])

    // A failed repeat lookup drops the earlier sources instead of showing them beside the error.
    failLookups = true
    await page.getByRole('button', { name: '根拠を探す' }).click()
    await expect(page.getByText('根拠を探せませんでした。時間をおいてもう一度試してください。')).toBeVisible()
    await expect(page.getByText('MK-12 ログイン画面の不具合を直す')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'AI で答える' })).toHaveCount(0)
    failLookups = false

    // The empty screen from the search menu also drops an unsent draft while already on it.
    await page.keyboard.press('ControlOrMeta+K')
    await commandMenu.getByRole('option', { name: /^現状を調べる/ }).click()
    await expect(page).toHaveURL(/\/ask$/)
    await page.getByRole('textbox', { name: '質問' }).fill('もう一つの下書き')
    await page.keyboard.press('ControlOrMeta+K')
    await commandMenu.getByRole('option', { name: /^現状を調べる/ }).click()
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('')
  })

  test('command menuから前例を探し、似ている理由と残っている記録を見てから現状を調べるへ切り替える', async ({ page }) => {
    const searched: string[] = []
    let failSearches = false
    await page.route('**/precedents/search', async (route) => {
      if (failSearches) {
        await route.fulfill({ status: 500, json: { message: 'unavailable' } })
        return
      }
      const body: unknown = route.request().postDataJSON()
      if (typeof body === 'object' && body !== null && 'question' in body && typeof body.question === 'string') {
        searched.push(body.question)
      }
      await route.fulfill({ json: precedentSearchFixture })
    })
    await page.route('**/ask/candidates', (route) => route.fulfill({ json: workspaceAskCandidatesFixture }))
    await page.goto('/home')

    await expect(page.getByTestId('sidebar-search-trigger')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+K')
    const commandMenu = page.getByRole('dialog', { name: 'Workspace command menu' })
    await commandMenu.getByRole('combobox').fill('請求画面のデザイン移行')
    await commandMenu.getByRole('option', { name: '「請求画面のデザイン移行」の前例を探す' }).click()

    await expect(page).toHaveURL(/\/precedents\?q=/)
    await expect(page.getByRole('link', { name: '前例を探す' })).toHaveAttribute('aria-current', 'page')
    const precedent = page.getByTestId('precedent-billing-redesign')
    await expect(precedent.getByRole('link', { name: '請求画面のデザイン刷新' })).toBeVisible()
    await expect(precedent).toContainText('画面の移行より先にデザイントークンを固める')
    await expect(precedent).toContainText('ふりかえり確認済み（教訓 4 件）')
    await expect(page.getByTestId('precedent-admin-console')).toContainText('当時の確認なし')
    expect([...new Set(searched)]).toEqual(['請求画面のデザイン移行'])

    // Opening the same question again from the search menu drops an unsent draft and searches again.
    const searchesBefore = searched.length
    await page.getByRole('textbox', { name: '探したいこと' }).fill('送っていない下書き')
    await page.keyboard.press('ControlOrMeta+K')
    await commandMenu.getByRole('combobox').fill('請求画面のデザイン移行')
    await commandMenu.getByRole('option', { name: '「請求画面のデザイン移行」の前例を探す' }).click()
    await expect(page.getByRole('textbox', { name: '探したいこと' })).toHaveValue('請求画面のデザイン移行')
    await expect.poll(() => searched.length).toBeGreaterThan(searchesBefore)
    await expect(precedent.getByRole('link', { name: '請求画面のデザイン刷新' })).toBeVisible()

    // A failed repeat search drops the earlier precedents instead of showing them beside the error.
    failSearches = true
    await page.getByRole('button', { name: '前例を探す', exact: true }).click()
    await expect(page.getByText('前例を探せませんでした。時間をおいてもう一度試してください。')).toBeVisible()
    await expect(precedent).toHaveCount(0)
    failSearches = false

    await page.getByRole('link', { name: '現状を調べる' }).click()
    await expect(page).toHaveURL(/\/ask\?q=/)
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('請求画面のデザイン移行')

    // A question typed but not sent goes with the tab, in either direction.
    await page.getByRole('textbox', { name: '質問' }).fill('決済画面の移行')
    await page.getByRole('link', { name: '前例を探す' }).click()
    await expect(page).toHaveURL(/\/precedents\?q=/)
    await expect(page.getByRole('textbox', { name: '探したいこと' })).toHaveValue('決済画面の移行')
    await page.getByRole('textbox', { name: '探したいこと' }).fill('明細画面の移行')
    await page.getByRole('link', { name: '現状を調べる' }).click()
    await expect(page).toHaveURL(/\/ask\?q=/)
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('明細画面の移行')

    // Going back through the history shows that entry's question in both the box and the tabs.
    await page.getByRole('link', { name: '前例を探す' }).click()
    await expect(page.getByRole('textbox', { name: '探したいこと' })).toHaveValue('明細画面の移行')
    await page.getByRole('textbox', { name: '探したいこと' }).fill('帳票画面の移行')
    await page.getByRole('button', { name: '前例を探す', exact: true }).click()
    await expect(page).toHaveURL(/q=%E5%B8%B3%E7%A5%A8/)
    await expect(precedent.getByRole('link', { name: '請求画面のデザイン刷新' })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole('textbox', { name: '探したいこと' })).toHaveValue('明細画面の移行')
    await page.getByRole('link', { name: '現状を調べる' }).click()
    await expect(page.getByRole('textbox', { name: '質問' })).toHaveValue('明細画面の移行')
  })

  test('前例から過去のプロジェクトの手順を開き、スマホの幅でも手順と聞ける人を読める', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.route('**/precedents/search', (route) => route.fulfill({ json: precedentSearchFixture }))
    const procedureRequests: string[] = []
    await page.route('**/teams/core-team/projects/billing-redesign/precedent', async (route) => {
      procedureRequests.push(route.request().url())
      await route.fulfill({ json: projectPrecedentFixture })
    })
    await page.goto('/precedents?q=請求画面')

    await page.getByTestId('precedent-billing-redesign').getByRole('link', { name: '請求画面のデザイン刷新' }).click()
    await expect(page).toHaveURL('/projects/billing-redesign/precedent?teamId=core-team')
    // The procedure has its own page heading and browser title, not the Project tab's.
    await expect(page.getByRole('heading', { level: 1, name: '過去のプロジェクトの手順' })).toBeVisible()
    await expect(page).toHaveTitle('過去のプロジェクトの手順 | mukuroji')
    await expect(page.getByRole('heading', { level: 2, name: '請求画面のデザイン移行' })).toBeVisible()
    const steps = page.getByRole('region', { exact: true, name: '手順' })
    await expect(steps.getByRole('listitem').filter({ hasText: '手順 1' })).toContainText('古いブラウザは対象外にする')
    await expect(steps).toContainText('デザイントークンの変更が続いた')
    await expect(steps.getByRole('link', { name: 'PR #42 請求書の画面' })).toHaveAttribute('href', 'https://github.com/acme/billing/pull/42')
    const members = page.getByRole('region', { name: '当時のメンバー' })
    await expect(members).toContainText('佐藤')
    await expect(members).toContainText('在籍なし')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(procedureRequests).toHaveLength(1)

    // Going back keeps the question the precedent was found with.
    await page.getByRole('link', { name: '前例を探すに戻る' }).click()
    await expect(page).toHaveURL(/\/precedents\?q=%E8%AB%8B%E6%B1%82%E7%94%BB%E9%9D%A2$/)
    await expect(page.getByRole('textbox', { name: '探したいこと' })).toHaveValue('請求画面')
  })

  test('過去のプロジェクトの手順から、選んだ手順と教訓で提案中の Project を作って開く', async ({ page }) => {
    await page.route('**/teams/core-team/projects/billing-redesign/precedent', (route) => route.fulfill({ json: projectPrecedentFixture }))
    const copies: unknown[] = []
    await page.route('**/teams/core-team/projects/billing-redesign/precedent/copies', async (route) => {
      copies.push(route.request().postDataJSON())
      expect(route.request().headers()['idempotency-key']).toBeTruthy()
      await route.fulfill({
        status: 201,
        json: { teamId: 'core-team', projectId: 'refero', name: '請求画面の移行 2', href: '/projects/refero/overview?teamId=core-team', workItemCount: 4 },
      })
    })
    await page.goto('/projects/billing-redesign/precedent?teamId=core-team')
    // The Project directory is read again after the copy, so the new Project opens right away.
    const requests: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname.endsWith('/precedent/copies')) requests.push('copy')
      else if (pathname.endsWith('/teams/projects')) requests.push('directory')
    })

    const form = page.getByRole('region', { name: '同じ手順で新規作成' })
    await expect(form.getByRole('textbox', { name: /説明/ })).toHaveValue(/前例「請求画面のデザイン移行」の教訓\n- 変える: 画面を移す前にデザイントークンを固める/)
    await form.getByRole('checkbox', { name: /画面の棚卸し/ }).uncheck()
    await form.getByRole('textbox', { name: '新しい Project の名前' }).fill('請求画面の移行 2')
    await form.getByLabel('開始日').fill('2027-01-04')
    await form.getByRole('button', { name: '提案中の Project を作る' }).click()

    await expect(page).toHaveURL('/projects/refero/overview?teamId=core-team')
    expect(requests.slice(requests.indexOf('copy'))).toContain('directory')
    expect(copies).toEqual([{
      name: '請求画面の移行 2',
      startDate: '2027-01-04',
      stepWorkItemIds: ['wi-200'],
      description: '前例「請求画面のデザイン移行」の教訓\n- 変える: 画面を移す前にデザイントークンを固める\n- 続ける: 毎週金曜に小さく出す',
    }])
  })

  test('前例からの作成中に別の過去のプロジェクトへ戻ったら、作成が終わっても移動しない', async ({ page }) => {
    await page.route('**/teams/core-team/projects/*/precedent', (route) => route.fulfill({ json: projectPrecedentFixture }))
    let releaseCopy: () => void = () => {}
    const copyHeld = new Promise<void>((resolve) => {
      releaseCopy = resolve
    })
    await page.route('**/teams/core-team/projects/billing-redesign/precedent/copies', async (route) => {
      await copyHeld
      await route.fulfill({
        status: 201,
        json: { teamId: 'core-team', projectId: 'refero', name: '請求画面の移行 2', href: '/projects/refero/overview?teamId=core-team', workItemCount: 4 },
      })
    })
    await page.goto('/projects/refero/overview?teamId=core-team')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    // Move inside the app, so going back keeps the same document and the same screen.
    /** Opens a path inside the app without loading the page again. */
    const openInApp = (path: string) => page.evaluate((target) => {
      window.history.pushState(null, '', target)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }, path)
    await openInApp('/projects/refero/precedent?teamId=core-team')
    await expect(page.getByRole('heading', { level: 2, name: '請求画面のデザイン移行' })).toBeVisible()
    await openInApp('/projects/billing-redesign/precedent?teamId=core-team')
    await expect(page).toHaveURL('/projects/billing-redesign/precedent?teamId=core-team')
    const form = page.getByRole('region', { name: '同じ手順で新規作成' })
    await form.getByRole('textbox', { name: '新しい Project の名前' }).fill('請求画面の移行 2')
    await form.getByLabel('開始日').fill('2027-01-04')
    await form.getByRole('button', { name: '提案中の Project を作る' }).click()

    // The same screen now shows another past Project, so the finished copy does not open.
    await page.goBack()
    await expect(page).toHaveURL('/projects/refero/precedent?teamId=core-team')
    // The directory is still read again after the copy, which is when it would have opened. The
    // overview page was loaded first, so opening it would not wait for its code. That the copy
    // does not open once the reload finished is checked by the runPrecedentCopy unit test; here
    // the URL is checked after the reload's body arrived.
    const directoryReloaded = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/teams/projects'))
    releaseCopy()
    await (await directoryReloaded).finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    await expect(page).toHaveURL('/projects/refero/precedent?teamId=core-team')
  })

  test('前例からの作成が失敗したら同じキーで再開し、作り直しが要る衝突のあとだけ新しいキーにする', async ({ page }) => {
    await page.route('**/teams/core-team/projects/billing-redesign/precedent', (route) => route.fulfill({ json: projectPrecedentFixture }))
    const keys: string[] = []
    const failures = ['ProjectCharterRevisionConflict', 'PrecedentCopyConflict']
    await page.route('**/teams/core-team/projects/billing-redesign/precedent/copies', async (route) => {
      keys.push(route.request().headers()['idempotency-key'] ?? '')
      const code = failures.shift()
      await route.fulfill(code
        ? { status: 409, json: { code, message: 'Conflict.' } }
        : { status: 201, json: { teamId: 'core-team', projectId: 'refero', name: '請求画面の移行 2', href: '/projects/refero/overview?teamId=core-team', workItemCount: 4 } })
    })
    await page.goto('/projects/billing-redesign/precedent?teamId=core-team')
    const form = page.getByRole('region', { name: '同じ手順で新規作成' })
    await form.getByRole('textbox', { name: '新しい Project の名前' }).fill('請求画面の移行 2')
    await form.getByLabel('開始日').fill('2027-01-04')
    const submit = form.getByRole('button', { name: '提案中の Project を作る' })
    for (const sent of [1, 2]) {
      await submit.click()
      await expect.poll(() => keys.length).toBe(sent)
      await expect(submit).toBeEnabled()
    }
    await submit.click()
    await expect(page).toHaveURL('/projects/refero/overview?teamId=core-team')
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[1])
  })

  test('タスク画面で検索、ステータス絞り込み、行選択が動作する', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')

    await expect(page.getByTestId('tasks-heading')).toBeVisible()
    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('tasks-count')).toContainText('4')

    await page.getByRole('searchbox', { name: '検索...' }).fill('SEO')

    await expect(page.getByTestId('task-row-seo-research')).toBeVisible()
    await expect(page.getByTestId('task-row-brand-guideline')).toBeHidden()
    await expect(page.getByTestId('tasks-count')).toContainText('1')

    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    const statusFilterButton = page.getByRole('button', {
      exact: true,
      name: 'ステータス',
    })

    await searchbox.clear()
    await statusFilterButton.click()
    const statusOptions = page.getByRole('menuitemradio')

    await expect(statusOptions.first()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(statusOptions.nth(1)).toBeFocused()
    await page.keyboard.press('End')
    await expect(statusOptions.last()).toBeFocused()
    await page.keyboard.press('Home')
    await expect(statusOptions.first()).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(statusFilterButton).toBeFocused()
    await expect(statusOptions).toHaveCount(0)

    await statusFilterButton.click()
    await searchbox.click()
    await expect(statusOptions).toHaveCount(0)

    await statusFilterButton.click()
    await expect(statusOptions.first()).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(statusOptions).toHaveCount(0)

    await statusFilterButton.click()
    await page.getByRole('menuitemradio', { name: '未着手' }).click()

    await expect(page.getByTestId('task-row-seo-research')).toBeVisible()
    await expect(page.getByTestId('task-row-wireframe')).toBeHidden()
    await expect(page.getByTestId('tasks-count')).toContainText('1')

    await page.getByRole('checkbox', { name: 'SEO キーワードリサーチ' }).check()

    await expect(page.getByTestId('task-row-seo-research')).toHaveAttribute(
      'data-selected',
      'true',
    )
  })

  test('390px 幅の200件リストから詳細へ移動して戻ると位置を保つ', async ({ page }) => {
    const syntheticTasks = Array.from({ length: 200 }, (_, index) => {
      const fixture = referoTaskFixtures[index % referoTaskFixtures.length]!
      return { ...fixture, id: `synthetic-${index}`, title: `Synthetic task ${index}` }
    })
    await mockAuthenticatedTaskPage(page, syntheticTasks)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects/refero/plan?mode=list')

    const mainScroll = page.getByTestId('task-main-scroll')
    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    await searchbox.fill('Synthetic task')
    await expect(page.getByTestId('task-view-dirty-state')).toHaveText('一時的な変更あり')
    await expect(page.getByRole('button', { name: '変更をリセット', exact: true })).toBeVisible()
    const targetRow = page.getByTestId('task-row-synthetic-150')
    const openDetailButton = page.getByTestId('task-open-detail-synthetic-150')
    await openDetailButton.scrollIntoViewIfNeeded()
    await expect(openDetailButton).toBeVisible()
    const listUrl = page.url()
    const detailResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/synthetic-150' &&
      response.status() === 200,
    )
    await openDetailButton.focus()
    const scrollBeforeDetail = await mainScroll.evaluate((element) => element.scrollTop)
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    const completedDetailResponse = await detailResponse
    await completedDetailResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    const detailHeading = page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 150',
    })
    await expect(detailHeading).toBeInViewport()
    await expect(detailHeading).toBeFocused()
    await expect(page.getByTestId('task-detail-pane').getByRole('textbox', { name: 'Issue' }))
      .toHaveValue('Synthetic task 150')

    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(searchbox).toHaveValue('Synthetic task')
    await expect(targetRow).toBeVisible()
    await expect(openDetailButton).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(scrollBeforeDetail)
    const nonOpeningCheckbox = page.getByRole('checkbox', { name: 'Synthetic task 149' })
    await nonOpeningCheckbox.check()
    await expect(nonOpeningCheckbox).toBeChecked()

    await page.goForward()
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await expect(detailHeading).toBeFocused()
    await expect(detailHeading).toBeInViewport()

    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(openDetailButton).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(scrollBeforeDetail)
  })

  test('詳細の戻り先は破棄確認を受け入れた候補で置き換える', async ({ page }) => {
    const syntheticTasks = Array.from({ length: 200 }, (_, index) => {
      const fixture = referoTaskFixtures[index % referoTaskFixtures.length]!
      return { ...fixture, id: `synthetic-${index}`, title: `Synthetic task ${index}` }
    })
    await mockAuthenticatedTaskPage(page, syntheticTasks)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects/refero/plan?mode=list')

    const mainScroll = page.getByTestId('task-main-scroll')
    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    await searchbox.fill('Synthetic task')
    await expect(page.getByTestId('task-view-dirty-state')).toHaveText('一時的な変更あり')
    await expect(page.getByRole('button', { name: '変更をリセット', exact: true })).toBeVisible()
    const openA = page.getByTestId('task-open-detail-synthetic-150')
    await openA.scrollIntoViewIfNeeded()
    await expect(openA).toBeVisible()
    const listUrl = page.url()
    const detailAResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/synthetic-150' &&
      response.status() === 200,
    )
    await openA.focus()
    const originalScrollTop = await mainScroll.evaluate((element) => element.scrollTop)
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await (await detailAResponse).finished()
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 150',
    })).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(openA).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(originalScrollTop)

    const openB = page.getByTestId('task-open-detail-synthetic-170')
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const acceptedCreateTaskForm = page.getByTestId('create-task-form')
    await acceptedCreateTaskForm.locator('input[name="title"]').fill('draft-before-accepted-detail')
    await openB.scrollIntoViewIfNeeded()
    await expect(openB).toBeVisible()
    const acceptedBScrollTop = await mainScroll.evaluate((element) => element.scrollTop)
    const acceptedBResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/synthetic-170' &&
      response.status() === 200,
    )
    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('破棄')
      await dialog.accept()
    })
    await openB.click()
    await expect(page).toHaveURL(/issueId=synthetic-170/u)
    await (await acceptedBResponse).finished()
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 170',
    })).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(openB).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(acceptedBScrollTop)
  })

  test('詳細の戻り先は破棄確認を拒否した候補で置き換えない', async ({ page }) => {
    const syntheticTasks = Array.from({ length: 200 }, (_, index) => {
      const fixture = referoTaskFixtures[index % referoTaskFixtures.length]!
      return { ...fixture, id: `synthetic-${index}`, title: `Synthetic task ${index}` }
    })
    await mockAuthenticatedTaskPage(page, syntheticTasks)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects/refero/plan?mode=list')

    const mainScroll = page.getByTestId('task-main-scroll')
    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    await searchbox.fill('Synthetic task')
    await expect(page.getByTestId('task-view-dirty-state')).toHaveText('一時的な変更あり')
    await expect(page.getByRole('button', { name: '変更をリセット', exact: true })).toBeVisible()
    const openA = page.getByTestId('task-open-detail-synthetic-150')
    await openA.scrollIntoViewIfNeeded()
    await expect(openA).toBeVisible()
    const listUrl = page.url()
    await openA.focus()
    const retainedAScrollTop = await mainScroll.evaluate((element) => element.scrollTop)
    const detailAResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/synthetic-150' &&
      response.status() === 200,
    )
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await (await detailAResponse).finished()
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 150',
    })).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(openA).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(retainedAScrollTop)

    const openB = page.getByTestId('task-open-detail-synthetic-170')
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    const titleInput = createTaskForm.locator('input[name="title"]')
    await titleInput.fill('draft-before-rejected-detail')
    await openB.scrollIntoViewIfNeeded()
    await expect(openB).toBeVisible()
    page.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('破棄')
      await dialog.dismiss()
    })
    await openB.click()
    await expect(page).toHaveURL(listUrl)
    await expect(titleInput).toHaveValue('draft-before-rejected-detail')

    page.once('dialog', async (dialog) => {
      await dialog.accept()
    })
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    await expect(createTaskForm).toHaveCount(0)
    await page.goForward()
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 150',
    })).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(openA).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(retainedAScrollTop)
  })

  test('390px 幅の200件リストで詳細AからBへ移動中に戻ってもAを保つ', async ({ page }) => {
    const syntheticTasks = Array.from({ length: 200 }, (_, index) => {
      const fixture = referoTaskFixtures[index % referoTaskFixtures.length]!
      return { ...fixture, id: `synthetic-${index}`, title: `Synthetic task ${index}` }
    })
    await mockAuthenticatedTaskPage(page, syntheticTasks)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects/refero/plan?mode=list')

    const mainScroll = page.getByTestId('task-main-scroll')
    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    await searchbox.fill('Synthetic task')
    await expect(page.getByTestId('task-view-dirty-state')).toHaveText('一時的な変更あり')
    await expect(page.getByRole('button', { name: '変更をリセット', exact: true })).toBeVisible()
    const openDetailButton = page.getByTestId('task-open-detail-synthetic-150')
    let releaseSecondDetail: (() => void) | undefined
    let secondDetailRequestStarted: (() => void) | undefined
    const secondDetailRequestGate = new Promise<void>((resolve) => { releaseSecondDetail = resolve })
    const secondDetailRequestSeen = new Promise<void>((resolve) => { secondDetailRequestStarted = resolve })
    await page.route(/\/api\/teams\/core-team\/issues\/synthetic-170(?:\?.*)?$/u, async (route) => {
      if (route.request().method() === 'GET') {
        secondDetailRequestStarted?.()
        await secondDetailRequestGate
      }
      await route.fallback()
    })
    await openDetailButton.scrollIntoViewIfNeeded()
    await expect(openDetailButton).toBeVisible()
    const listUrl = page.url()
    const firstDetailResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/synthetic-150' &&
      response.status() === 200,
    )
    await openDetailButton.focus()
    const scrollBeforeDetail = await mainScroll.evaluate((element) => element.scrollTop)
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await (await firstDetailResponse).finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    const detailHeading = page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 150',
    })
    await expect(detailHeading).toBeInViewport()
    await expect(detailHeading).toBeFocused()
    const secondOpenDetailButton = page.getByTestId('task-open-detail-synthetic-170')
    await expect(secondOpenDetailButton).toBeVisible()
    const secondDetailResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/synthetic-170' &&
      response.status() === 200,
    )
    await secondOpenDetailButton.focus()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/issueId=synthetic-170/u)
    await secondDetailRequestSeen

    await page.goBack()
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await expect(detailHeading).toBeFocused()
    await searchbox.focus()
    releaseSecondDetail?.()
    const completedSecondDetailResponse = await secondDetailResponse
    await completedSecondDetailResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await expect(detailHeading).toBeVisible()
    await expect(searchbox).toBeFocused()
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 170',
    })).toHaveCount(0)
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(searchbox).toHaveValue('Synthetic task')
    await expect(openDetailButton).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(scrollBeforeDetail)
  })

  test('390px 幅の200件リストで詳細を閉じてから戻って位置を保つ', async ({ page }) => {
    const syntheticTasks = Array.from({ length: 200 }, (_, index) => {
      const fixture = referoTaskFixtures[index % referoTaskFixtures.length]!
      return { ...fixture, id: `synthetic-${index}`, title: `Synthetic task ${index}` }
    })
    await mockAuthenticatedTaskPage(page, syntheticTasks)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects/refero/plan?mode=list')

    const mainScroll = page.getByTestId('task-main-scroll')
    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    await searchbox.fill('Synthetic task')
    await expect(page.getByTestId('task-view-dirty-state')).toHaveText('一時的な変更あり')
    await expect(page.getByRole('button', { name: '変更をリセット', exact: true })).toBeVisible()
    const targetRow = page.getByTestId('task-row-synthetic-150')
    const openDetailButton = page.getByTestId('task-open-detail-synthetic-150')
    await openDetailButton.scrollIntoViewIfNeeded()
    await expect(openDetailButton).toBeVisible()
    const listUrl = page.url()
    const detailResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/synthetic-150' &&
      response.status() === 200,
    )
    await openDetailButton.focus()
    const scrollBeforeDetail = await mainScroll.evaluate((element) => element.scrollTop)
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/issueId=synthetic-150/u)
    await (await detailResponse).finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    const detailHeading = page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'Synthetic task 150',
    })
    await expect(detailHeading).toBeInViewport()
    await expect(detailHeading).toBeFocused()
    await page.getByTestId('task-detail-close').click()
    await expect(openDetailButton).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(searchbox).toHaveValue('Synthetic task')
    await expect(targetRow).toBeVisible()
    await expect(openDetailButton).toBeFocused()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(scrollBeforeDetail)
  })

  for (const viewport of [
    { height: 900, label: '1440px', width: 1440 },
    { height: 844, label: '390px', width: 390 },
  ]) {
    for (const taskView of [
      { key: 'board', tabName: 'ボード', opener: 'board' },
      { key: 'calendar', tabName: '期限カレンダー', opener: 'calendar' },
      { key: 'gantt', tabName: '期限順', opener: 'gantt' },
    ]) {
      test(`${viewport.label} ${taskView.key} のキーボード詳細遷移は同じ開く操作へフォーカスを戻す`, async ({ page }) => {
        await setScheduleFixtureClock(page)
        await page.setViewportSize({ width: viewport.width, height: viewport.height })
        await page.goto('/projects/refero/plan?mode=list')
        await page.getByRole('tab', { name: taskView.tabName, exact: true }).click()

        const opener = taskView.opener === 'board'
          ? page.getByTestId('project-task-card-wireframe').getByRole('button', {
              name: /タスク詳細/u,
            })
          : taskView.opener === 'calendar'
            ? page.getByTestId('task-calendar-item-wireframe')
            : page.getByTestId('task-gantt-bar-wireframe')
        await expect(opener).toBeVisible()
        const listUrl = page.url()
        await opener.focus()
        await page.keyboard.press('Enter')

        await expect(page).toHaveURL(/(?:[?&])issueId=wireframe/u)
        const detailHeading = page.getByTestId('task-detail-pane').getByRole('heading', {
          name: '新しいランディングページのワイヤーフレーム作成',
        })
        await expect(detailHeading).toBeFocused()
        await expect(detailHeading).toBeInViewport()

        await page.goBack()
        await expect(page).toHaveURL(listUrl)
        await expect(opener).toBeVisible()
        await expect(opener).toBeFocused()
      })
    }
  }

  test('行のコンテキスト編集は詳細のタイトル入力へフォーカスを移す', async ({ page }) => {
    let releaseTaskViewRequest: (() => void) | undefined
    let taskViewRequestSeen: (() => void) | undefined
    const taskViewRequestStarted = new Promise<void>((resolve) => {
      taskViewRequestSeen = resolve
    })
    const taskViewRequestGate = new Promise<void>((resolve) => {
      releaseTaskViewRequest = resolve
    })
    await page.route(/\/api\/task-views(?:\?.*)?$/u, async (route) => {
      const scopeText = new URL(route.request().url()).searchParams.get('scope')
      const scope: unknown = scopeText ? JSON.parse(scopeText) : undefined
      const isCoreScope = typeof scope === 'object' && scope !== null &&
        'teamId' in scope && scope.teamId === 'core-team'
      if (isCoreScope) {
        taskViewRequestSeen?.()
        await taskViewRequestGate
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?mode=list')
    const taskViewResponse = page.waitForResponse((response) => {
      const url = new URL(response.url())
      // Other endpoints on this page, such as the Document tree, use a plain
      // `scope` value, so only task-view responses carry the JSON scope.
      if (!url.pathname.endsWith('/api/task-views')) return false
      const scopeText = url.searchParams.get('scope')
      const scope: unknown = scopeText ? JSON.parse(scopeText) : undefined
      const isCoreScope = typeof scope === 'object' && scope !== null &&
        'teamId' in scope && scope.teamId === 'core-team'
      return response.request().method() === 'GET' &&
        isCoreScope
    })
    await page.getByTestId('task-row-wireframe').click({ button: 'right' })
    const menu = page.getByTestId('project-task-action-context-menu')
    await menu.getByRole('menuitem', { name: /Work Item を編集/u }).click()

    await expect(page).toHaveURL(/issueId=wireframe/)
    await taskViewRequestStarted
    releaseTaskViewRequest?.()
    const completedTaskViewResponse = await taskViewResponse
    await completedTaskViewResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    await expect(page.getByTestId('task-detail-pane').locator('input[name="title"]')).toBeFocused()
  })

  test('Issue #239: 責任者の説明を支援技術にも伝える', async ({ page }) => {
    const ownerHelp = '結果に最終責任を持つ 1 人です。作業の分担は Contributor に設定します。'
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const taskOwner = page.getByTestId('task-detail-pane').getByRole('combobox', { name: '責任者', exact: true })
    await expect(taskOwner).toHaveAccessibleDescription(ownerHelp)
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const issueOwner = page.getByTestId('team-issue-detail-pane').getByRole('combobox', { name: '責任者', exact: true })
    await expect(issueOwner).toHaveAccessibleDescription(ownerHelp)
  })

  test('Issue #347: Work Item の工数 section でタイマーを開始・停止して記録する', async ({ page }) => {
    const entries: Record<string, unknown>[] = []
    let timer: Record<string, unknown> | null = null
    const idempotencyKeys: string[] = []
    await page.route((url) => url.pathname.startsWith('/api/time-tracking/timers'), async (route) => {
      const request = route.request()
      const key = request.headers()['idempotency-key']
      if (key) idempotencyKeys.push(key)
      if (request.method() === 'GET') return route.fulfill({ json: { timer } })
      if (!timer) return route.fulfill({ status: 404, json: { code: 'RunningTimerNotFound' } })
      const stopped = timer
      timer = null
      const entry = {
        schemaVersion: 1, id: 'entry-timer', workspaceId: 'workspace-demo', teamId: 'core-team', projectId: 'refero',
        workItemId: stopped.workItemId, userId: 'demo@example.com', startAt: stopped.startedAt,
        endAt: new Date(Date.parse(String(stopped.startedAt)) + 25 * 60_000).toISOString(), durationMinutes: 25,
        billable: false, currency: 'USD', status: 'draft', source: 'timer', revision: 1,
        createdAt: '2026-11-10T01:00:00.000Z', updatedAt: '2026-11-10T01:00:00.000Z',
      }
      entries.push(entry)
      return route.fulfill({ json: { entry } })
    })
    await page.route((url) => url.pathname.startsWith('/api/teams/core-team/time') || url.pathname === '/api/teams/core-team/timers', async (route) => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const key = request.headers()['idempotency-key']
      if (key) idempotencyKeys.push(key)
      if (path === '/api/teams/core-team/timers') {
        const input = request.postDataJSON()
        timer = { schemaVersion: 1, id: 'timer-1', workspaceId: 'workspace-demo', teamId: 'core-team', projectId: 'refero', workItemId: input.workItemId, userId: 'demo@example.com', startedAt: new Date(Date.now() - 60_000).toISOString(), billable: input.billable, revision: 1, updatedAt: new Date().toISOString() }
        return route.fulfill({ status: 201, json: { timer } })
      }
      if (path.endsWith('/time-tracking/summary')) {
        return route.fulfill({ json: { totalMinutes: 25 * entries.length, groups: entries.length ? [{ key: 'wireframe', label: 'wireframe', minutes: 25, billableMinutes: 0, entryCount: 1 }] : [] } })
      }
      if (path.endsWith('/time-entries')) return route.fulfill({ json: { entries } })
      return route.fallback()
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const panel = page.getByTestId('team-issue-detail-pane').getByTestId('work-item-time-panel')
    await expect(panel.getByText('このタスクの記録はまだありません。')).toBeVisible()
    await panel.getByRole('button', { name: 'タイマー開始' }).click()
    await expect(panel.getByTestId('work-item-time-running')).toContainText('計測中')
    await panel.getByRole('button', { name: '停止して記録' }).click()
    await expect(panel.getByRole('status').filter({ hasText: 'タイマーを停止し、下書きとして記録しました。' })).toBeVisible()
    await expect(panel.getByTestId('time-entry-row')).toContainText('0:25')
    await expect(panel.getByTestId('time-entry-row')).toContainText('タイマー')
    await expect(panel.getByTestId('work-item-time-totals')).toContainText('0:25')
    await expect(panel.getByRole('button', { name: 'タイマー開始' })).toBeEnabled()
    expect(idempotencyKeys).toHaveLength(2)
  })

  test('Issue #239: 責任者とは別に Contributor を計画して保存する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: {
        ...defaultWorkItemConfiguration,
        jobRoles: [
          { id: 'designer', name: 'デザイナー' },
          { id: 'legacy-writer', name: 'ライター', archived: true },
        ],
      },
    })
    const patchBodies: unknown[] = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith('/api/teams/core-team/issues/wireframe')) {
        patchBodies.push(request.postDataJSON())
      }
    })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const contributors = detailPane.getByTestId('work-item-contributors')

    const owner = detailPane.getByRole('combobox', { name: '責任者', exact: true })
    await expect(owner).toHaveAccessibleDescription('結果に最終責任を持つ 1 人です。作業の分担は Contributor に設定します。')
    await expect(contributors).toContainText('Contributor はまだいません。')
    await contributors.getByRole('button', { name: 'Contributor を編集' }).click()
    await contributors.getByRole('button', { name: 'Contributor を追加' }).click()
    const row = contributors.getByTestId('work-item-contributor-row')
    await expect(row.locator('select').nth(1).locator('option')).toHaveText(['なし', 'デザイナー'])
    await row.locator('select').nth(1).selectOption('designer')
    await row.locator('input').fill('1.5')
    // Contributors are saved with the rest of the form, so an unsaved title edit is kept.
    await detailPane.locator('input[name="title"]').fill('Contributor と一緒に保存する')
    await expect(contributors).toContainText('「変更を保存」で Contributor の変更も保存されます。')
    await detailPane.getByRole('button', { name: '変更を保存' }).click()

    await expect(contributors.getByTestId('work-item-contributor-list')).toContainText('未定（ジョブロールで計画）')
    await expect(contributors).toContainText('デザイナー')
    await expect(contributors).toContainText('合計 1.5 時間')
    await expect(detailPane.locator('input[name="title"]')).toHaveValue('Contributor と一緒に保存する')
    // The generic inverse patch cannot restore contributors, so the save offers no Undo.
    await expect(page.getByTestId('task-action-feedback')).toBeVisible()
    await expect(page.getByTestId('task-action-feedback').getByRole('button', { name: '元に戻す', exact: true })).toHaveCount(0)
    expect(patchBodies).toHaveLength(1)
    expect(patchBodies[0]).toMatchObject({
      title: 'Contributor と一緒に保存する',
      contributorAssignments: [{ jobRoleId: 'designer', plannedEffortMinutes: 90, status: 'planned' }],
      expectedRevision: expect.any(Number),
    })
  })

  test('Issue #239: overview を持たない Work Item Type でも Contributor を表示する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: {
        ...defaultWorkItemConfiguration,
        jobRoles: [{ id: 'designer', name: 'デザイナー' }],
        workItemTypes: [{
          ...DEFAULT_WORK_ITEM_TYPE,
          detailSections: DEFAULT_WORK_ITEM_TYPE.detailSections.filter((section) => section !== 'overview'),
        }],
      },
    })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    await expect(detailPane.getByRole('combobox', { name: '責任者', exact: true })).toHaveCount(0)
    const contributors = detailPane.getByTestId('work-item-contributors')
    await expect(contributors).toContainText('Contributor はまだいません。')
    await expect(contributors.getByRole('button', { name: 'Contributor を編集' })).toBeVisible()
  })

  test('Issue #239: overview の有無が変わる種別変更でも Contributor 下書きを保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: {
        ...defaultWorkItemConfiguration,
        jobRoles: [{ id: 'designer', name: 'デザイナー' }],
        workItemTypes: [
          DEFAULT_WORK_ITEM_TYPE,
          {
            ...DEFAULT_WORK_ITEM_TYPE,
            id: 'compact',
            name: 'Compact',
            detailSections: DEFAULT_WORK_ITEM_TYPE.detailSections.filter((section) => section !== 'overview'),
          },
        ],
      },
    })
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/work-item-type-preview$/u, (route) => route.fulfill({
      json: {
        approvalCompletionTransitionConflict: false,
        currentWorkflowStatusId: 'active',
        currentWorkItemTypeId: DEFAULT_WORK_ITEM_TYPE.id,
        expectedRevision: 1,
        lostCustomFieldIds: [],
        missingRequiredCustomFieldDefinitions: [],
        missingRequiredCustomFieldIds: [],
        requiresResolution: false,
        targetInitialWorkflowStatusId: 'todo',
        targetWorkItemTypeId: 'compact',
      },
    }))
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const contributors = detailPane.getByTestId('work-item-contributors')
    await contributors.getByRole('button', { name: 'Contributor を編集' }).click()
    await contributors.getByRole('button', { name: 'Contributor を追加' }).click()
    const row = contributors.getByTestId('work-item-contributor-row')
    await row.locator('select').nth(1).selectOption('designer')
    await row.locator('input').fill('2')

    // The editor moves out of the overview section, but the unsaved row must stay.
    await detailPane.getByRole('combobox', { name: 'Work Item Type' }).selectOption('compact')
    await expect(detailPane.getByRole('combobox', { name: '責任者', exact: true })).toHaveCount(0)
    await expect(row).toHaveCount(1)
    await expect(row.locator('select').nth(1)).toHaveValue('designer')
    await expect(row.locator('input')).toHaveValue('2')
  })

  test('Issue #239: 取り消した Contributor 下書きの保存エラーを再表示しない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: { ...defaultWorkItemConfiguration, jobRoles: [{ id: 'designer', name: 'デザイナー' }] },
    })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const contributors = detailPane.getByTestId('work-item-contributors')
    await contributors.getByRole('button', { name: 'Contributor を編集' }).click()
    await contributors.getByRole('button', { name: 'Contributor を追加' }).click()
    // An empty row cannot be saved, so the form reports it next to the contributors.
    await detailPane.getByRole('button', { name: '変更を保存' }).click()
    await expect(contributors).toContainText('メンバーかジョブロールのどちらかを選んでください。')
    await contributors.getByRole('button', { name: 'キャンセル' }).click()
    // A new draft starts without the abandoned draft's error.
    await contributors.getByRole('button', { name: 'Contributor を編集' }).click()
    await expect(contributors).not.toContainText('メンバーかジョブロールのどちらかを選んでください。')
  })

  test('Issue #335: 工数だけを保存しても Team Issue の未保存の入力と選択を保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: {
        ...defaultWorkItemConfiguration,
        workItemTypes: [DEFAULT_WORK_ITEM_TYPE, { ...DEFAULT_WORK_ITEM_TYPE, id: 'compact', name: 'Compact' }],
      },
    })
    const previewRevisions: number[] = []
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/work-item-type-preview$/u, async (route) => {
      const body = route.request().postDataJSON() as { expectedRevision: number }
      previewRevisions.push(body.expectedRevision)
      await route.fulfill({
        json: {
          approvalCompletionTransitionConflict: false,
          currentWorkflowStatusId: 'active',
          currentWorkItemTypeId: DEFAULT_WORK_ITEM_TYPE.id,
          expectedRevision: body.expectedRevision,
          lostCustomFieldIds: [],
          missingRequiredCustomFieldDefinitions: [],
          missingRequiredCustomFieldIds: [],
          requiresResolution: false,
          targetInitialWorkflowStatusId: 'todo',
          targetWorkItemTypeId: 'compact',
        },
      })
    })
    const effortPatches: unknown[] = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith('/api/teams/core-team/issues/wireframe')) {
        effortPatches.push(request.postDataJSON())
      }
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const detailPane = page.getByTestId('team-issue-detail-pane')
    const titleInput = detailPane.locator('input[name="title"]')
    const projectSelect = detailPane.locator('select[name="assignedProjectId"]')
    const typeSelect = detailPane.getByRole('combobox', { name: 'Work Item Type' })
    await titleInput.fill('工数保存後も残るタイトル')
    await projectSelect.selectOption('')
    await typeSelect.selectOption('compact')
    await expect.poll(() => previewRevisions).toEqual([1])

    const effort = detailPane.getByTestId('work-item-effort-progress')
    await effort.getByLabel('残工数（時間）').fill('3')
    await effort.getByRole('button', { name: '工数と進捗を保存' }).click()
    await expect.poll(() => effortPatches).toEqual([{ expectedRevision: 1, remainingEffortMinutes: 180 }])
    await expect(effort).toContainText('3 時間')

    // Saving only the effort keeps the other unsaved input and choices.
    await expect(titleInput).toHaveValue('工数保存後も残るタイトル')
    await expect(projectSelect).toHaveValue('')
    await expect(typeSelect).toHaveValue('compact')
    // The type change preview read before the effort save is stale, so saving reads it again at the new revision.
    await detailPane.getByRole('button', { name: '変更を保存' }).click()
    await expect.poll(() => previewRevisions).toEqual([1, 2])
  })

  test('Issue #335: Project 詳細でも工数だけの保存で未保存の入力と選択を保持する', async ({ page }) => {
    const patches: unknown[] = []
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname.endsWith('/api/teams/core-team/issues/wireframe')) {
        patches.push(request.postDataJSON())
      }
    })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const titleInput = detailPane.locator('input[name="title"]')
    const projectSelect = detailPane.locator('select[name="assignedProjectId"]')
    await titleInput.fill('工数保存後も残る Project 詳細のタイトル')
    await projectSelect.selectOption('')

    const effort = detailPane.getByTestId('work-item-effort-progress')
    await effort.getByLabel('残工数（時間）').fill('3')
    await effort.getByRole('button', { name: '工数と進捗を保存' }).click()
    await expect.poll(() => patches).toEqual([{ expectedRevision: 1, remainingEffortMinutes: 180 }])
    await expect(effort).toContainText('3 時間')

    await expect(titleInput).toHaveValue('工数保存後も残る Project 詳細のタイトル')
    await expect(projectSelect).toHaveValue('')
  })

  test('Issue #239: Team Issue の保存中は保存ボタンを無効にする', async ({ page }) => {
    let releaseUpdate: (() => void) | undefined
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve
    })
    let updateRequests = 0
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe$/u, async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback()
        return
      }
      updateRequests += 1
      await updateGate
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const detailPane = page.getByTestId('team-issue-detail-pane')
    const saveButton = detailPane.getByRole('button', { name: '変更を保存' })
    await detailPane.locator('input[name="title"]').fill('保存中に二重送信しない')
    await saveButton.click()
    await expect.poll(() => updateRequests).toBe(1)
    // The button lives outside the disabled fieldset, so it needs its own pending guard.
    await expect(saveButton).toBeDisabled()
    releaseUpdate?.()
    await expect(saveButton).toBeEnabled()
    expect(updateRequests).toBe(1)
  })

  test('詳細の編集失敗でもコメント下書きと詳細paneを保持する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('編集失敗後も保持するコメント下書き')
    let editAttempts = 0
    let releaseEditFailure: (() => void) | undefined
    let editRequestArrived: (() => void) | undefined
    const editFailureGate = new Promise<void>((resolve) => {
      releaseEditFailure = resolve
    })
    const editRequest = new Promise<void>((resolve) => {
      editRequestArrived = resolve
    })
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe$/u, async (route) => {
      if (route.request().method() === 'PATCH') {
        editAttempts += 1
        if (editAttempts > 1) {
          await route.fallback()
          return
        }
        editRequestArrived?.()
        await editFailureGate
        await route.fulfill({
          contentType: 'application/json',
          json: { message: '編集に失敗しました。' },
          status: 500,
        })
        return
      }
      await route.fallback()
    })

    await page.getByTestId('task-row-wireframe').click({ button: 'right' })
    await page.getByTestId('project-task-action-context-menu')
      .getByRole('menuitem', { name: /Work Item を編集/u }).click()
    const titleInput = detailPane.locator('input[name="title"]')
    await titleInput.fill('編集失敗後もpaneを残す')
    await detailPane.getByRole('button', { name: '変更を保存' }).click()
    await editRequest
    await expect(commentBody).toBeDisabled()
    releaseEditFailure?.()

    await expect(detailPane).toBeVisible()
    await expect(commentBody).toHaveValue('編集失敗後も保持するコメント下書き')
    await expect(titleInput).toHaveValue('編集失敗後もpaneを残す')
    await expect(detailPane).toContainText('変更を保存できませんでした。もう一度お試しください。')
    await expect(commentBody).toBeEnabled()
    await expect(detailPane.getByRole('button', { name: '変更を保存' })).toBeEnabled()

    let discardMessage = ''
    page.once('dialog', async (dialog) => {
      discardMessage = dialog.message()
      await dialog.dismiss()
    })
    await page.getByTestId('task-row-seo-research').click()
    await expect(page).toHaveURL(/(?:[?&])issueId=wireframe/u)
    expect(discardMessage).toContain('コメント')
    await expect(commentBody).toHaveValue('編集失敗後も保持するコメント下書き')
    await expect(titleInput).toHaveValue('編集失敗後もpaneを残す')

    await detailPane.getByRole('button', { name: '変更を保存' }).click()
    await expect.poll(() => editAttempts).toBe(2)
    await expect(page.getByTestId('task-action-feedback')).toContainText('変更を保存しました。')
    await expect(commentBody).toHaveValue('編集失敗後も保持するコメント下書き')

    let discardAfterSave = ''
    page.once('dialog', async (dialog) => {
      discardAfterSave = dialog.message()
      await dialog.accept()
    })
    await detailPane.getByTestId('task-detail-close').click()
    expect(discardAfterSave).toContain('コメント')
    await page.getByTestId('task-row-wireframe').click()
    await expect(commentBody).toHaveValue('')
  })

  test('session が切れて再ログインしても書きかけのコメントを戻し、別アカウントには出さない', async ({ page }) => {
    const memberToken = createJwtShapedAccessToken('member-a', 'first')
    await page.addInitScript((session) => {
      window.localStorage.setItem('mukuroji.auth', JSON.stringify(session))
    }, { ...authSession, accessToken: memberToken })
    // The shared mocks expect the fixture token; the account subjects matter only to the Web app.
    await page.route('**/api/**', async (route) => {
      await route.fallback({
        headers: { ...route.request().headers(), authorization: `Bearer ${authSession.accessToken}` },
      })
    })
    await page.route('**/api/auth/sso/discovery?*', async (route) => {
      await route.fulfill({ json: { loginMode: 'password-or-sso', ssoRequired: false } })
    })
    let signInSubject = 'member-a'
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        json: {
          accessToken: createJwtShapedAccessToken(signInSubject, 'second'),
          expiresAt: Date.now() + 60 * 60 * 1000,
          tokenType: 'Bearer',
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('session 切れでも残すコメント')
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/comments$/u, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await route.fulfill({ json: { code: 'Unauthorized', message: 'Unauthorized' }, status: 401 })
    })
    await page.getByRole('button', { name: 'コメントを追加', exact: true }).click()

    await expect(page).toHaveURL(/\/login\?returnTo=/u)
    await page.unroute(/\/api\/teams\/core-team\/issues\/wireframe\/comments$/u)
    await page.getByLabel('メールアドレス').fill('member-a@example.com')
    await page.getByRole('button', { name: '続行', exact: true }).click()
    await page.getByLabel('パスワード', { exact: true }).fill('MemberA123!')
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()

    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(commentBody).toHaveValue('session 切れでも残すコメント')
    await expect(page.getByText('セッションが切れる前に書いていたコメントを戻しました。')).toBeVisible()

    // The same input, kept again, must not reach another account that signs in to this tab.
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/comments$/u, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await route.fulfill({ json: { code: 'Unauthorized', message: 'Unauthorized' }, status: 401 })
    })
    await page.getByRole('button', { name: 'コメントを追加', exact: true }).click()
    await expect(page).toHaveURL(/\/login\?returnTo=/u)
    await page.unroute(/\/api\/teams\/core-team\/issues\/wireframe\/comments$/u)
    signInSubject = 'member-b'
    await page.getByLabel('メールアドレス').fill('member-b@example.com')
    await page.getByRole('button', { name: '続行', exact: true }).click()
    await page.getByLabel('パスワード', { exact: true }).fill('MemberB123!')
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()

    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(commentBody).toBeVisible()
    await expect(commentBody).toHaveValue('')
    await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem('mukuroji.auth.sessionDrafts'))).toBeNull()
  })

  test('裏の再検証で session 切れを検知しても書きかけのコメントを戻す', async ({ page }) => {
    await page.addInitScript((session) => {
      window.localStorage.setItem('mukuroji.auth', JSON.stringify(session))
    }, { ...authSession, accessToken: createJwtShapedAccessToken('member-a', 'first') })
    // The shared mocks expect the fixture token; the account subjects matter only to the Web app.
    await page.route('**/api/**', async (route) => {
      await route.fallback({
        headers: { ...route.request().headers(), authorization: `Bearer ${authSession.accessToken}` },
      })
    })
    await page.route('**/api/auth/sso/discovery?*', async (route) => {
      await route.fulfill({ json: { loginMode: 'password-or-sso', ssoRequired: false } })
    })
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        json: {
          accessToken: createJwtShapedAccessToken('member-a', 'second'),
          expiresAt: Date.now() + 60 * 60 * 1000,
          tokenType: 'Bearer',
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('裏の再検証で切れても残すコメント')
    await page.route('**/api/auth/me', async (route) => {
      await route.fulfill({ json: { code: 'Unauthorized', message: 'Unauthorized' }, status: 401 })
    })
    // The workspace shell swaps the page for a loading state before it clears the session.
    // The current-user query dedupes for 10 seconds, so the focus revalidation waits past it.
    await page.waitForTimeout(10_500)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })

    await expect(page).toHaveURL(/\/login\?returnTo=/u)
    await page.unroute('**/api/auth/me')
    await mockCurrentUser(page, 'member-a@example.com', 'Member A')
    await page.getByLabel('メールアドレス').fill('member-a@example.com')
    await page.getByRole('button', { name: '続行', exact: true }).click()
    await page.getByLabel('パスワード', { exact: true }).fill('MemberA123!')
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()

    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(commentBody).toHaveValue('裏の再検証で切れても残すコメント')
  })

  test('コメント下書き中の Project 移動保存は確認拒否で API を送らず保持する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const commentBody = page.locator('textarea[name="body"]')
    const assignment = detailPane.locator('select[name="assignedProjectId"]')
    await commentBody.fill('Project 移動確認を拒否して保持するコメント')
    await expect(assignment).toHaveValue('refero')
    await assignment.selectOption('')

    let patchCount = 0
    let failNextPatch = true
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe$/u, async (route) => {
      if (route.request().method() === 'PATCH') {
        patchCount += 1
        if (failNextPatch) {
          failNextPatch = false
          await route.fulfill({
            contentType: 'application/json',
            json: { message: 'Project 移動に失敗しました。' },
            status: 500,
          })
          return
        }
      }
      await route.fallback()
    })

    const declinedDialog = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('コメント')
        await dialog.dismiss()
        resolve()
      })
    })
    await Promise.all([
      detailPane.getByRole('button', { name: '変更を保存' }).click(),
      declinedDialog,
    ])
    expect(patchCount).toBe(0)
    await expect(commentBody).toHaveValue('Project 移動確認を拒否して保持するコメント')
    await expect(assignment).toHaveValue('')

    const failedMoveDialog = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([
      detailPane.getByRole('button', { name: '変更を保存' }).click(),
      failedMoveDialog,
    ])
    await expect.poll(() => patchCount).toBe(1)
    await expect(commentBody).toHaveValue('Project 移動確認を拒否して保持するコメント')
    await expect(detailPane).toContainText('変更を保存できませんでした。もう一度お試しください。')

    const acceptedMoveDialog = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([
      detailPane.getByRole('button', { name: '変更を保存' }).click(),
      acceptedMoveDialog,
    ])
    await expect.poll(() => patchCount).toBe(2)
    await expect(commentBody).toHaveCount(0)
    let unexpectedDialogCount = 0
    const unexpectedDialogHandler = async (dialog: Dialog) => {
      unexpectedDialogCount += 1
      await dialog.dismiss()
    }
    page.on('dialog', unexpectedDialogHandler)
    await page.getByLabel('メインサイドバー').getByRole('button', {
      name: 'ブランド刷新',
      exact: true,
    }).click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
    expect(unexpectedDialogCount).toBe(0)
    page.off('dialog', unexpectedDialogHandler)
  })

  test('詳細アクションが新規作成でキャンセルされてもコメント下書きを保持する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('詳細アクションのキャンセル後も保持するコメント')

    await page.getByTestId('task-row-wireframe').click({ button: 'right' })
    await page.getByTestId('project-task-action-context-menu')
      .getByRole('menuitem', { name: /Work Item を編集/u }).click()
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    await expect(page.getByTestId('create-task-form')).toBeVisible()
    await expect(detailPane).toBeVisible()
    await expect(commentBody).toHaveValue('詳細アクションのキャンセル後も保持するコメント')
  })

  test('詳細の関連更新失敗でもコメント下書きと詳細paneを保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('関連更新失敗後も保持するコメント下書き')
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/relations$/u, async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          contentType: 'application/json',
          json: { message: '関係更新に失敗しました。' },
          status: 409,
        })
        return
      }
      await route.fallback()
    })

    await page.getByTestId('task-row-wireframe').click({ button: 'right' })
    await page.getByTestId('project-task-action-context-menu')
      .getByRole('menuitem', { name: 'Work Item の関連を管理' }).click()
    const relationEditor = detailPane.getByTestId('work-item-relations-editor')
    await relationEditor.getByLabel('対象 Work Item').selectOption('brand-guideline')
    await relationEditor.getByRole('button', { name: '関係を追加' }).click()

    await expect(relationEditor).toContainText('関係更新に失敗しました。')
    await expect(detailPane).toBeVisible()
    await expect(commentBody).toHaveValue('関連更新失敗後も保持するコメント下書き')
  })

  for (const viewport of [
    { height: 900, label: '1440px', width: 1440 },
    { height: 844, label: '390px', width: 390 },
  ]) {
    test(`${viewport.label} Board のコンテキスト編集から戻ると同じメニュー操作へフォーカスを戻す`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.goto('/projects/refero/plan?mode=list')
      await expect(page.getByTestId('tasks-heading')).toBeVisible()
      const initialDetailClose = page.getByTestId('task-detail-close')
      await expect(page.getByTestId('task-detail-pane')).toBeVisible()
      await expect(initialDetailClose).toBeVisible()
      await initialDetailClose.click()
      await expect(initialDetailClose).toHaveCount(0)
      await page.getByRole('tab', { name: 'ボード', exact: true }).click()

      const menuTrigger = page.getByTestId('task-card-actions-wireframe')
      await expect(menuTrigger).toBeVisible()
      const listUrl = page.url()
      await menuTrigger.click()
      await page.getByTestId('project-task-action-context-menu')
        .getByRole('menuitem', { name: /Work Item を編集/u }).click()

      await expect(page).toHaveURL(/issueId=wireframe/u)
      await expect(page.getByTestId('task-detail-pane').locator('input[name="title"]')).toBeFocused()
      await page.goBack()

      await expect(page).toHaveURL(listUrl)
      await expect(menuTrigger).toBeVisible()
      await expect(menuTrigger).toBeFocused()
    })
  }

  test('Table のポインターメニュー編集から戻ると元の行へフォーカスを戻す', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')

    const menuTrigger = page.getByTestId('task-row-actions-wireframe')
    const listUrl = page.url()
    await menuTrigger.click()
    const menu = page.getByTestId('project-task-action-context-menu')
    await menu.getByRole('menuitem', { name: /Work Item を編集/u }).click()

    await expect(page).toHaveURL(/issueId=wireframe/u)
    await expect(page.getByTestId('task-detail-pane').locator('input[name="title"]')).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(menuTrigger).toBeFocused()

    const secondMenuTrigger = page.getByTestId('task-row-actions-seo-research')
    await secondMenuTrigger.click()
    await page.getByTestId('project-task-action-context-menu')
      .getByRole('menuitem', { name: /Work Item を編集/u }).click()
    await expect(page).toHaveURL(/issueId=seo-research/u)
    await expect(page.getByTestId('task-detail-pane').locator('input[name="title"]')).toBeFocused()
    await page.goBack()
    await expect(page).toHaveURL(listUrl)
    await expect(secondMenuTrigger).toBeFocused()
  })

  test('Gantt の bar を Table 再表示後に閉じると新しい bar へフォーカスを戻す', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByTestId('task-detail-close').click()
    await page.getByRole('tab', { name: '期限順', exact: true }).click()

    const originalBar = page.getByTestId('task-gantt-bar-wireframe')
    await originalBar.click()
    await expect(page).toHaveURL(/issueId=wireframe/u)
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: '新しいランディングページのワイヤーフレーム作成',
    })).toBeVisible()
    await originalBar.evaluate((element) => {
      element.setAttribute('data-e2e-origin-marker', 'before-task-view-remount')
    })

    await page.getByRole('tab', { name: 'テーブル', exact: true }).click()
    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    await page.getByRole('tab', { name: '期限順', exact: true }).click()
    const remountedBar = page.getByTestId('task-gantt-bar-wireframe')
    await expect(remountedBar).toBeVisible()
    await expect(remountedBar).not.toHaveAttribute('data-e2e-origin-marker')

    await page.getByTestId('task-detail-close').click()
    await expect(remountedBar).toBeFocused()
  })

  test('通常の詳細表示は遅延した詳細取得後に見出しへフォーカスを移す', async ({ page }) => {
    let releaseDetailRequest: (() => void) | undefined
    let detailRequestSeen: (() => void) | undefined
    const detailRequestStarted = new Promise<void>((resolve) => {
      detailRequestSeen = resolve
    })
    const detailRequestGate = new Promise<void>((resolve) => {
      releaseDetailRequest = resolve
    })
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe(?:\?.*)?$/u, async (route) => {
      if (route.request().method() === 'GET') {
        detailRequestSeen?.()
        await detailRequestGate
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?mode=list')
    const detailResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' && /\/api\/teams\/core-team\/issues\/wireframe(?:\?.*)?$/u.test(response.url()),
    )

    await page.getByTestId('task-open-detail-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/u)
    await detailRequestStarted
    releaseDetailRequest?.()
    const response = await detailResponse
    await response.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))

    const detailPane = page.getByTestId('task-detail-pane')
    await expect(detailPane.getByRole('heading', { name: /ワイヤーフレーム作成/u })).toBeFocused()
    await expect(detailPane.getByRole('heading', { name: /ワイヤーフレーム作成/u })).toBeInViewport()
  })

  test('遅延したコンテキスト編集は一覧外へ移動したフォーカスを奪わない', async ({ page }) => {
    let releaseDetailRequest: (() => void) | undefined
    let detailRequestSeen: (() => void) | undefined
    const detailRequestStarted = new Promise<void>((resolve) => {
      detailRequestSeen = resolve
    })
    const detailRequestGate = new Promise<void>((resolve) => {
      releaseDetailRequest = resolve
    })
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe(?:\?.*)?$/u, async (route) => {
      if (route.request().method() === 'GET') {
        detailRequestSeen?.()
        await detailRequestGate
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?mode=list')
    const detailResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' && /\/api\/teams\/core-team\/issues\/wireframe(?:\?.*)?$/u.test(response.url()),
    )

    await page.getByTestId('task-row-wireframe').click({ button: 'right' })
    await page.getByTestId('project-task-action-context-menu')
      .getByRole('menuitem', { name: /Work Item を編集/u }).click()
    await expect(page).toHaveURL(/issueId=wireframe/u)
    await detailRequestStarted
    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    await searchbox.focus()
    releaseDetailRequest?.()
    const response = await detailResponse
    await response.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))

    await expect(searchbox).toBeFocused()
    await expect(page.getByTestId('task-detail-pane').locator('input[name="title"]')).not.toBeFocused()
  })

  test('プロジェクト切り替え時に bulk 選択を引き継がない', async ({ page }) => {
    await mockCurrentUser(page, 'demo@example.com', 'Demo User', 'workspace-demo')
    await page.goto('/projects/refero/plan?teamId=core-team&mode=list')

    await page.getByRole('checkbox', { name: 'SEO キーワードリサーチ' }).check()
    await expect(page.getByTestId('bulk-selected-count')).toHaveText('1件を選択中')

    await page.getByRole('button', { name: 'ブランド刷新', exact: true }).click()

    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
    await expect(page.getByTestId('bulk-selected-count')).toHaveText('0件を選択中')
  })

  test('dirtyコメントの一括移動は適用前に確認し、非破壊bulk編集は本文を保持する', async ({ page }) => {
    let operationAction: BulkOperationAction = { type: 'move', targetProjectId: 'product-roadmap' }
    let previewCount = 0
    let applyCount = 0
    let holdNextApply = false
    let releaseBulkApply: (() => void) | undefined
    let expectedApplyItemIds = ['wireframe']
    const targetItem = {
      expectedRevision: 3,
      teamId: 'core-team',
      workItemId: 'wireframe',
    }
    const secondTargetItem = {
      expectedRevision: 1,
      teamId: 'core-team',
      workItemId: 'brand-guideline',
    }
    /** Reads the concrete Work Item IDs from a bulk request for response and ownership assertions. */
    const readBulkRequestItemIds = (body: unknown): string[] => {
      if (typeof body !== 'object' || body === null || !('items' in body) || !Array.isArray(body.items)) {
        throw new Error('Bulk request did not contain an items list.')
      }
      return body.items.flatMap((item) => {
        if (typeof item !== 'object' || item === null || !('workItemId' in item) ||
            typeof item.workItemId !== 'string') {
          throw new Error('Bulk request item did not contain a Work Item ID.')
        }
        return [item.workItemId]
      })
    }

    await page.route(/\/api\/bulk-operations\/preview$/u, async (route) => {
      previewCount += 1
      const requestBody = route.request().postDataJSON()
      const requestItemIds = readBulkRequestItemIds(requestBody)
      expect(requestItemIds).toEqual(expectedApplyItemIds)
      if (typeof requestBody !== 'object' || requestBody === null ||
          !('action' in requestBody) || typeof requestBody.action !== 'object' || requestBody.action === null ||
          !('type' in requestBody.action) || typeof requestBody.action.type !== 'string') {
        throw new Error('Bulk preview request did not contain an action.')
      }
      expect(requestBody.action.type).toBe(operationAction.type)
      await route.fulfill({
        json: {
          action: operationAction,
          canApply: true,
          items: requestItemIds.map((workItemId) => ({
            expectedRevision: workItemId === 'wireframe' ? targetItem.expectedRevision : secondTargetItem.expectedRevision,
            teamId: 'core-team',
            workItemId,
            retryable: false,
            status: 'ready',
            undoable: false,
          })),
          operationToken: `preview-${previewCount}`,
        },
      })
    })
    await page.route(/\/api\/bulk-operations$/u, async (route) => {
      applyCount += 1
      const requestAction = operationAction
      const requestBody = route.request().postDataJSON()
      if (
        typeof requestBody !== 'object' || requestBody === null ||
        !('action' in requestBody) || typeof requestBody.action !== 'object' || requestBody.action === null ||
        !('type' in requestBody.action) || typeof requestBody.action.type !== 'string' ||
        !('items' in requestBody) || !Array.isArray(requestBody.items)
      ) {
        throw new Error('Bulk apply request did not contain a typed action and items list.')
      }
      const requestItemIds = readBulkRequestItemIds(requestBody)
      const expectedRequestItemIds = expectedApplyItemIds
      expect(requestBody.action.type).toBe(requestAction.type)
      expect(requestItemIds).toEqual(expectedRequestItemIds)
      const isHeldApply = holdNextApply
      holdNextApply = false
      if (isHeldApply) {
        await new Promise<void>((resolve) => {
          releaseBulkApply = resolve
        })
        await route.fulfill({
          json: { message: 'bulk conflict' },
          status: 409,
        })
        return
      }
      await route.fulfill({
        json: {
          action: requestAction,
          actorMemberKey: 'demo@example.com',
          createdAt: '2026-06-08T00:00:00.000Z',
          id: `bulk-operation-${applyCount}`,
          items: requestItemIds.map((workItemId) => ({
            expectedRevision: workItemId === 'wireframe' ? targetItem.expectedRevision : secondTargetItem.expectedRevision,
            teamId: 'core-team',
            workItemId,
            resultingRevision: 4,
            retryable: false,
            status: 'succeeded',
            undoable: false,
          })),
          revision: applyCount,
          schemaVersion: AUTOMATION_SCHEMA_VERSION,
          status: 'succeeded',
          updatedAt: '2026-06-08T00:00:01.000Z',
          workspaceId: 'workspace-demo',
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await body.fill('一括操作前も残すコメント本文')
    await page.getByTestId('task-row-wireframe').getByRole('checkbox').check()
    await page.getByRole('button', { name: '一括移動', exact: true }).click()
    await page.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('product-roadmap')
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const preview = page.getByRole('region', { name: '一括操作の事前確認' })
    await expect(preview).toBeVisible()

    const declineDialog = page.waitForEvent('dialog')
    const declineClick = preview.getByRole('button', { name: '適用', exact: true }).click()
    const declined = await declineDialog
    expect(declined.message()).toContain('コメントの下書きを破棄')
    await declined.dismiss()
    await declineClick
    await expect(body).toHaveValue('一括操作前も残すコメント本文')
    await expect(preview).toBeVisible()
    expect(applyCount).toBe(0)

    const acceptDialog = page.waitForEvent('dialog')
    const acceptClick = preview.getByRole('button', { name: '適用', exact: true }).click()
    const accepted = await acceptDialog
    expect(accepted.message()).toContain('コメントの下書きを破棄')
    await accepted.accept()
    await acceptClick
    await expect(preview).toHaveCount(0)
    expect(applyCount).toBe(1)
    await expect(page.locator('textarea[name="body"]')).toHaveCount(0)

    await page.getByRole('button', { name: 'プロダクトロードマップ', exact: true }).click()
    await expect(page).toHaveURL('/projects/product-roadmap/plan?teamId=core-team&mode=list')
    await page.getByRole('button', { name: 'Refero', exact: true }).click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
    await page.getByTestId('task-row-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/u)

    operationAction = { type: 'archive', archived: true }
    await page.getByTestId('task-row-wireframe').getByRole('checkbox').check()
    await page.getByRole('button', { name: '一括アーカイブ', exact: true }).click()
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const archivePreview = page.getByRole('region', { name: '一括操作の事前確認' })
    await expect(archivePreview).toBeVisible()
    await body.fill('preview後に追記したアーカイブ保護本文')
    const archiveDeclineDialog = page.waitForEvent('dialog')
    const archiveDeclineClick = archivePreview.getByRole('button', { name: '適用', exact: true }).click()
    const archiveDeclined = await archiveDeclineDialog
    expect(archiveDeclined.message()).toContain('コメントの下書きを破棄')
    await archiveDeclined.dismiss()
    await archiveDeclineClick
    await expect(body).toHaveValue('preview後に追記したアーカイブ保護本文')
    await expect(archivePreview).toBeVisible()
    expect(applyCount).toBe(1)

    const archiveAcceptDialog = page.waitForEvent('dialog')
    const archiveAcceptClick = archivePreview.getByRole('button', { name: '適用', exact: true }).click()
    const archiveAccepted = await archiveAcceptDialog
    expect(archiveAccepted.message()).toContain('コメントの下書きを破棄')
    await archiveAccepted.accept()
    await archiveAcceptClick
    await expect(archivePreview).toHaveCount(0)
    expect(applyCount).toBe(2)

    operationAction = { type: 'edit', patch: { workflowStatusId: 'review' } }
    await page.getByTestId('task-row-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/u)
    await body.fill('非破壊bulk編集では保持する本文')
    await page.getByTestId('task-row-wireframe').getByRole('checkbox').check()
    await page.getByRole('button', { name: '一括編集', exact: true }).click()
    await page.getByRole('textbox', { name: '変更後の値' }).fill('review')
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const editPreview = page.getByRole('region', { name: '一括操作の事前確認' })
    await editPreview.getByRole('button', { name: '適用', exact: true }).click()
    await expect(editPreview).toHaveCount(0)
    await expect(page.locator('textarea[name="body"]')).toHaveValue('非破壊bulk編集では保持する本文')
    expect(applyCount).toBe(3)

    operationAction = { type: 'move', targetProjectId: 'product-roadmap' }
    holdNextApply = true
    expectedApplyItemIds = ['wireframe', 'brand-guideline']
    await page.getByTestId('task-row-wireframe').getByRole('checkbox').check()
    await page.getByTestId('task-row-brand-guideline').getByRole('checkbox').check()
    await page.getByRole('button', { name: '一括移動', exact: true }).click()
    await page.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('product-roadmap')
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const delayedPreview = page.getByRole('region', { name: '一括操作の事前確認' })
    await expect(delayedPreview).toBeVisible()
    const delayedDialog = page.waitForEvent('dialog')
    const delayedApplyClick = delayedPreview.getByRole('button', { name: '適用', exact: true }).click()
    const delayedConfirm = await delayedDialog
    await delayedConfirm.accept()
    await delayedApplyClick

    await expect.poll(() => releaseBulkApply !== undefined).toBe(true)

    const brandNavigationDialog = page.waitForEvent('dialog')
    const brandNavigationClick = page.getByTestId('task-row-brand-guideline').click()
    const brandNavigationConfirm = await brandNavigationDialog
    expect(brandNavigationConfirm.message()).toContain('コメントの下書きを破棄')
    await brandNavigationConfirm.accept()
    await brandNavigationClick
    await expect(page).toHaveURL(/issueId=brand-guideline/u)
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'ブランドガイドラインの更新',
    })).toBeVisible()
    const pendingBrandGuidelineBody = page.locator('textarea[name="body"]')
    await expect(pendingBrandGuidelineBody).toBeDisabled()

    await page.getByTestId('task-row-brand-guideline').click({ button: 'right' })
    await page.getByTestId('project-task-action-context-menu')
      .getByRole('menuitem', { name: /Work Item をアーカイブ/u }).click()
    operationAction = { type: 'archive', archived: true }
    expectedApplyItemIds = ['brand-guideline']
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const secondBulkPreview = page.getByRole('region', { name: '一括操作の事前確認' })
    await expect(secondBulkPreview).toBeVisible()
    const secondApplyResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations',
    )
    await secondBulkPreview.getByRole('button', { name: '適用', exact: true }).click()
    const completedSecondApplyResponse = await secondApplyResponse
    await completedSecondApplyResponse.finished()
    expect(completedSecondApplyResponse.status()).toBe(200)
    await expect.poll(() => applyCount).toBe(5)
    await expect(secondBulkPreview).toHaveCount(0)

    await page.getByTestId('task-row-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/u)
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: '新しいランディングページのワイヤーフレーム作成',
    })).toBeVisible()
    const delayedWireframeBody = page.locator('textarea[name="body"]')
    await expect(delayedWireframeBody).toBeDisabled()
    const firstApplyResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations',
    )
    releaseBulkApply?.()
    const completedFirstApplyResponse = await firstApplyResponse
    await completedFirstApplyResponse.finished()
    expect(completedFirstApplyResponse.status()).toBe(409)
    await expect(delayedWireframeBody).toBeEnabled()
    await expect(page.getByRole('alert').filter({ hasText: 'Work Item の操作を完了できませんでした。' })).toBeVisible()
    expect(applyCount).toBe(5)
  })

  test('一括操作の部分失敗では失敗対象のコメントを保持し、retry成功後だけ破棄する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let retryCount = 0
    const operationAction: BulkOperationAction = { type: 'move', targetProjectId: 'product-roadmap' }
    const operationItems = [
      {
        expectedRevision: 3,
        retryable: true,
        status: 'failed' as const,
        teamId: 'core-team',
        undoable: false,
        workItemId: 'wireframe',
      },
      {
        expectedRevision: 1,
        retryable: false,
        status: 'succeeded' as const,
        teamId: 'core-team',
        undoable: false,
        workItemId: 'brand-guideline',
      },
    ]
    /** Reads and validates the exact item IDs sent by this partial bulk fixture. */
    const readPartialRequestItemIds = (body: unknown): string[] => {
      if (typeof body !== 'object' || body === null || !('items' in body) || !Array.isArray(body.items)) {
        throw new Error('Partial bulk request did not contain items.')
      }
      return body.items.flatMap((item) => {
        if (typeof item !== 'object' || item === null || !('workItemId' in item) ||
            typeof item.workItemId !== 'string') {
          throw new Error('Partial bulk request item did not contain a Work Item ID.')
        }
        return [item.workItemId]
      })
    }
    await page.route(/\/api\/bulk-operations\/preview$/u, async (route) => {
      const requestBody = route.request().postDataJSON()
      expect(readPartialRequestItemIds(requestBody)).toEqual(['wireframe', 'brand-guideline'])
      if (typeof requestBody !== 'object' || requestBody === null ||
          !('action' in requestBody) || typeof requestBody.action !== 'object' ||
          requestBody.action === null || !('type' in requestBody.action) ||
          requestBody.action.type !== operationAction.type) {
        throw new Error('Partial bulk preview action did not match the fixture.')
      }
      await route.fulfill({
        json: {
          action: operationAction,
          canApply: true,
          items: operationItems.map((item) => ({ ...item, status: 'ready' as const })),
          operationToken: 'partial-operation-preview',
        },
      })
    })
    await page.route(/\/api\/bulk-operations$/u, async (route) => {
      const requestBody = route.request().postDataJSON()
      expect(readPartialRequestItemIds(requestBody)).toEqual(['wireframe', 'brand-guideline'])
      if (typeof requestBody !== 'object' || requestBody === null ||
          !('action' in requestBody) || typeof requestBody.action !== 'object' ||
          requestBody.action === null || !('type' in requestBody.action) ||
          requestBody.action.type !== operationAction.type) {
        throw new Error('Partial bulk apply action did not match the fixture.')
      }
      await route.fulfill({
        json: {
          action: operationAction,
          actorMemberKey: 'demo@example.com',
          createdAt: '2026-06-08T00:00:00.000Z',
          id: 'partial-operation',
          items: operationItems,
          revision: 1,
          schemaVersion: AUTOMATION_SCHEMA_VERSION,
          status: 'partial',
          updatedAt: '2026-06-08T00:00:01.000Z',
          workspaceId: 'workspace-demo',
        },
      })
    })
    await page.route(/\/api\/bulk-operations\/partial-operation\/retry$/u, async (route) => {
      retryCount += 1
      await route.fulfill({
        json: {
          action: operationAction,
          actorMemberKey: 'demo@example.com',
          createdAt: '2026-06-08T00:00:00.000Z',
          id: 'partial-operation',
          items: operationItems.map((item) => ({
            ...item,
            resultingRevision: item.workItemId === 'wireframe' ? 4 : undefined,
            retryable: false,
            status: 'succeeded' as const,
          })),
          revision: 2,
          schemaVersion: AUTOMATION_SCHEMA_VERSION,
          status: 'succeeded',
          updatedAt: '2026-06-08T00:00:02.000Z',
          workspaceId: 'workspace-demo',
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await body.fill('部分失敗した対象だけ保持するコメント本文')
    await page.getByTestId('task-row-wireframe').getByRole('checkbox').check()
    await page.getByTestId('task-row-brand-guideline').getByRole('checkbox').check()
    await page.getByRole('button', { name: '一括移動', exact: true }).click()
    await page.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('product-roadmap')
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const preview = page.getByRole('region', { name: '一括操作の事前確認' })
    await expect(preview).toBeVisible()
    const applyDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメントの下書きを破棄')
      await dialog.accept()
    })
    const applyResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations',
    )
    await Promise.all([
      applyDialog,
      preview.getByRole('button', { name: '適用', exact: true }).click(),
    ])
    const completedApplyResponse = await applyResponse
    await completedApplyResponse.finished()
    expect(completedApplyResponse.status()).toBe(200)
    await expect(body).toBeEnabled()
    await expect(body).toHaveValue('部分失敗した対象だけ保持するコメント本文')
    await expect(page.getByTestId('bulk-retry-failed')).toBeVisible()

    const retryDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメントの下書きを破棄')
      await dialog.accept()
    })
    const retryResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations/partial-operation/retry',
    )
    await Promise.all([
      retryDialog,
      page.getByTestId('bulk-retry-failed').click(),
    ])
    const completedRetryResponse = await retryResponse
    await completedRetryResponse.finished()
    expect(completedRetryResponse.status()).toBe(200)
    expect(retryCount).toBe(1)
    await expect(body).toHaveCount(0)
  })

  test('再開時に以前成功した対象の新しいコメント下書きを保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let applyCount = 0
    const operationAction: BulkOperationAction = { type: 'move', targetProjectId: 'product-roadmap' }
    const operationItems = [
      { expectedRevision: 3, retryable: false, status: 'succeeded' as const, teamId: 'core-team', undoable: false, workItemId: 'wireframe' },
      { expectedRevision: 1, retryable: true, status: 'ready' as const, teamId: 'core-team', undoable: false, workItemId: 'brand-guideline' },
    ]
    /** Reads the selected Work Item IDs from the apply/resume request body. */
    const readResumeRequestItemIds = (body: unknown): string[] => {
      if (typeof body !== 'object' || body === null || !('items' in body) || !Array.isArray(body.items)) {
        throw new Error('Resume request did not contain items.')
      }
      return body.items.flatMap((item) => {
        if (typeof item !== 'object' || item === null || !('workItemId' in item) ||
            typeof item.workItemId !== 'string') {
          throw new Error('Resume request item did not contain a Work Item ID.')
        }
        return [item.workItemId]
      })
    }
    await page.route(/\/api\/bulk-operations\/preview$/u, async (route) => {
      const requestBody = route.request().postDataJSON()
      expect(readResumeRequestItemIds(requestBody)).toEqual(['wireframe', 'brand-guideline'])
      await route.fulfill({
        json: {
          action: operationAction,
          canApply: true,
          items: operationItems.map((item) => ({ ...item, status: 'ready' as const })),
          operationToken: 'resume-preview',
        },
      })
    })
    await page.route(/\/api\/bulk-operations$/u, async (route) => {
      applyCount += 1
      const requestBody = route.request().postDataJSON()
      expect(readResumeRequestItemIds(requestBody)).toEqual(['wireframe', 'brand-guideline'])
      await route.fulfill({
        json: {
          action: operationAction,
          actorMemberKey: 'demo@example.com',
          createdAt: '2026-06-08T00:00:00.000Z',
          id: 'resume-operation',
          items: applyCount === 1
            ? operationItems
            : operationItems.map((item) => ({ ...item, retryable: false, status: 'succeeded' as const })),
          revision: applyCount,
          schemaVersion: AUTOMATION_SCHEMA_VERSION,
          status: applyCount === 1 ? 'running' : 'succeeded',
          updatedAt: '2026-06-08T00:00:01.000Z',
          workspaceId: 'workspace-demo',
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await body.fill('再開前のコメント本文')
    await page.getByTestId('task-row-wireframe').getByRole('checkbox').check()
    await page.getByTestId('task-row-brand-guideline').getByRole('checkbox').check()
    await page.getByRole('button', { name: '一括移動', exact: true }).click()
    await page.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('product-roadmap')
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const preview = page.getByRole('region', { name: '一括操作の事前確認' })
    const discardDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメントの下書きを破棄')
      await dialog.accept()
    })
    const firstApplyResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations',
    )
    await Promise.all([discardDialog, preview.getByRole('button', { name: '適用', exact: true }).click()])
    await (await firstApplyResponse).finished()
    await expect(page.getByTestId('bulk-resume')).toBeVisible()

    await page.getByTestId('task-row-wireframe').click()
    await expect(body).toBeVisible()
    await body.fill('成功済み対象へ追記した新しい下書き')
    const resumeResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations',
    )
    await page.getByTestId('bulk-resume').click()
    const completedResumeResponse = await resumeResponse
    await completedResumeResponse.finished()
    expect(completedResumeResponse.status()).toBe(200)
    expect(applyCount).toBe(2)
    await expect(body).toHaveValue('成功済み対象へ追記した新しい下書き')
  })

  test('一括操作の409失敗ではコメント本文を保持し、再試行の成功後だけ破棄する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let applyCount = 0
    let releaseFirstApply: (() => void) | undefined
    const operationAction: BulkOperationAction = { type: 'move', targetProjectId: 'product-roadmap' }
    /** Reads the one Work Item ID sent by this delayed failure fixture. */
    const readSingleBulkRequestItemId = (body: unknown): string => {
      if (typeof body !== 'object' || body === null || !('items' in body) ||
          !Array.isArray(body.items) || body.items.length !== 1) {
        throw new Error('Single-item bulk request did not contain exactly one item.')
      }
      const item = body.items[0]
      if (typeof item !== 'object' || item === null || !('workItemId' in item) ||
          item.workItemId !== 'wireframe') {
        throw new Error('Single-item bulk request targeted the wrong Work Item.')
      }
      return item.workItemId
    }
    await page.route(/\/api\/bulk-operations\/preview$/u, async (route) => {
      const requestBody = route.request().postDataJSON()
      expect(readSingleBulkRequestItemId(requestBody)).toBe('wireframe')
      if (typeof requestBody !== 'object' || requestBody === null ||
          !('action' in requestBody) || typeof requestBody.action !== 'object' ||
          requestBody.action === null || !('type' in requestBody.action) ||
          requestBody.action.type !== operationAction.type) {
        throw new Error('Single-item preview action did not match the fixture.')
      }
      await route.fulfill({
        json: {
          action: operationAction,
          canApply: true,
          items: [{
            expectedRevision: 3,
            retryable: false,
            status: 'ready',
            teamId: 'core-team',
            undoable: false,
            workItemId: 'wireframe',
          }],
          operationToken: 'single-failure-preview',
        },
      })
    })
    await page.route(/\/api\/bulk-operations$/u, async (route) => {
      applyCount += 1
      const requestBody = route.request().postDataJSON()
      expect(readSingleBulkRequestItemId(requestBody)).toBe('wireframe')
      if (typeof requestBody !== 'object' || requestBody === null ||
          !('action' in requestBody) || typeof requestBody.action !== 'object' ||
          requestBody.action === null || !('type' in requestBody.action) ||
          requestBody.action.type !== operationAction.type) {
        throw new Error('Single-item apply action did not match the fixture.')
      }
      if (applyCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstApply = resolve
        })
        await route.fulfill({ json: { message: 'bulk conflict' }, status: 409 })
        return
      }
      await route.fulfill({
        json: {
          action: operationAction,
          actorMemberKey: 'demo@example.com',
          createdAt: '2026-06-08T00:00:00.000Z',
          id: 'single-failure-operation',
          items: [{
            expectedRevision: 3,
            resultingRevision: 4,
            retryable: false,
            status: 'succeeded',
            teamId: 'core-team',
            undoable: false,
            workItemId: 'wireframe',
          }],
          revision: 2,
          schemaVersion: AUTOMATION_SCHEMA_VERSION,
          status: 'succeeded',
          updatedAt: '2026-06-08T00:00:02.000Z',
          workspaceId: 'workspace-demo',
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await body.fill('409失敗後も保持するコメント本文')
    await page.getByTestId('task-row-wireframe').getByRole('checkbox').check()
    await page.getByRole('button', { name: '一括移動', exact: true }).click()
    await page.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('product-roadmap')
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const preview = page.getByRole('region', { name: '一括操作の事前確認' })
    const firstDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメントの下書きを破棄')
      await dialog.accept()
    })
    const firstResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations',
    )
    await Promise.all([firstDialog, preview.getByRole('button', { name: '適用', exact: true }).click()])
    await expect.poll(() => releaseFirstApply !== undefined).toBe(true)
    await expect(body).toBeDisabled()
    await expect(body).toHaveValue('409失敗後も保持するコメント本文')
    releaseFirstApply?.()
    const failedResponse = await firstResponse
    await failedResponse.finished()
    expect(failedResponse.status()).toBe(409)
    await expect(body).toBeEnabled()
    await expect(body).toHaveValue('409失敗後も保持するコメント本文')
    await expect(page.getByRole('alert').filter({ hasText: 'Work Item の操作を完了できませんでした。' })).toBeVisible()
    await page.getByRole('button', { name: '一括移動', exact: true }).click()
    await page.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('product-roadmap')
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    await expect(page.getByRole('region', { name: '一括操作の事前確認' })).toBeVisible()

    const retryDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメントの下書きを破棄')
      await dialog.accept()
    })
    const retryResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/bulk-operations',
    )
    await Promise.all([
      retryDialog,
      page.getByRole('region', { name: '一括操作の事前確認' })
        .getByRole('button', { name: '適用', exact: true }).click(),
    ])
    const completedRetryResponse = await retryResponse
    await completedRetryResponse.finished()
    expect(completedRetryResponse.status()).toBe(200)
    expect(applyCount).toBe(2)
    await expect(body).toHaveCount(0)
  })

  test('Issue #379: Team の Issues の WBS テーブルを表だけ横向きで印刷する', async ({ page }) => {
    await page.goto('/teams/core-team/issues')
    await expect(page.getByTestId('issue-row-wireframe')).toBeVisible()

    await page.evaluate(() => {
      window.print = () => {
        const root = document.querySelector<HTMLElement>('[data-print-root="team-issue-table"]')
        document.body.dataset.e2ePrinted = [
          document.documentElement.dataset.printTarget,
          root?.dataset.printPaper,
          root?.style.getPropertyValue('zoom') ? 'zoomed' : 'unzoomed',
        ].join(',')
      }
    })
    const printButtons = page.getByTestId('team-issue-table-print')
    await printButtons.getByRole('button', { name: 'A4 横で印刷', exact: true }).click()
    await expect(page.locator('body')).toHaveAttribute('data-e2e-printed', 'team-issue-table,a4,zoomed')

    await page.emulateMedia({ media: 'print' })
    await expect(page.getByTestId('issue-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('team-issues-count')).toBeVisible()
    await expect(printButtons).toBeHidden()
    await expect(page.getByRole('searchbox', { name: 'Issue を検索...' })).toBeHidden()

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
    await expect(page.locator('html')).not.toHaveAttribute('data-print-target', /.*/)
    await expect(page.getByRole('searchbox', { name: 'Issue を検索...' })).toBeVisible()
    await page.emulateMedia({ media: 'screen' })
  })

  test('Issue toolbar で検索、ステータス絞り込み、テーブル/ボード切替が動作する', async ({ page }) => {
    await page.goto('/teams/core-team/issues')

    await expect(page.getByTestId('issue-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('team-issues-count')).toContainText('4')

    await page.getByRole('searchbox', { name: 'Issue を検索...' }).fill('SEO')

    await expect(page.getByTestId('issue-row-seo-research')).toBeVisible()
    await expect(page.getByTestId('issue-row-wireframe')).toBeHidden()
    await expect(page.getByTestId('team-issues-count')).toContainText('1')

    const issueSearchbox = page.getByRole('searchbox', { name: 'Issue を検索...' })

    await issueSearchbox.clear()
    await expect(issueSearchbox).toHaveValue('')
    await expect(page.getByTestId('team-issues-count')).toContainText('4')
    await page.getByRole('combobox', { name: 'Issue ステータス' }).selectOption(
      ['core-team', 'default', 'review'].join('\u0000'),
    )

    await expect(page.getByTestId('issue-row-brand-guideline')).toBeVisible()
    await expect(page.getByTestId('issue-row-wireframe')).toBeHidden()
    await expect(page.getByTestId('team-issues-count')).toContainText('1')

    const boardViewButton = page.getByRole('button', { name: 'ボード', exact: true })

    await boardViewButton.click()

    await expect(boardViewButton).toHaveAttribute('aria-pressed', 'true')
    await expect(
      page.getByRole('region', { name: 'ボード' }).getByText('ブランドガイドラインの更新'),
    ).toBeVisible()
  })

  test('Issue #21: 動的 workflow status と custom field で Team Issue を作成・表示できる', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamWorkItemConfigurations: {
        'core-team': teamWorkItemConfigurationFixture,
      },
    })
    await page.goto('/teams/core-team/issues')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('button', { name: '新規 Issue' }).click()
    const createIssueForm = page.getByTestId('create-issue-form')

    await createIssueForm.locator('input[name="title"]').fill('Configurable delivery')
    await createIssueForm.locator('select[name="assignedProjectId"]').selectOption('refero')
    await createIssueForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
    await createIssueForm.locator('select[name="workflowStatusId"]').selectOption('active')
    await createIssueForm.getByLabel('Customer impact').fill(
      'Enterprise-customer-impact',
    )
    await createIssueForm.getByLabel('Story points').fill('8')
    await createIssueForm.getByLabel('Budget').fill('1200000')
    await createIssueForm.getByRole('button', { name: 'Issue を作成' }).click()

    // Creating opens the new Work Item as a page; the list is one step back.
    await expect(page.getByRole('heading', { level: 1, name: 'Configurable delivery' })).toBeVisible()
    await page.getByTestId('work-item-page-back').click()
    const issueRow = page.locator('tr').filter({
      has: page.getByTestId('issue-row-configurable-delivery'),
    })

    await expect(issueRow).toContainText('In progress')
    await expect(issueRow).toContainText(
      'Customer impact: Enterprise-customer-impact',
    )
    await expect(issueRow).toContainText('Story points: 8')
    await page.getByTestId('team-issues-category-filter').selectOption('started')
    await expect(issueRow).toBeVisible()
    await page.getByTestId('team-issues-custom-field-filter').selectOption('customer-impact')
    await page.locator('#team-issues-custom-field-value-filter').fill('enterprise-customer')
    await expect(issueRow).toBeVisible()
    await page.locator('#team-issues-custom-field-value-filter').fill('does-not-match')
    await expect(issueRow).toBeHidden()
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=configurable-delivery')
    await page.getByTestId('project-tasks-category-filter').selectOption('started')
    await page.getByTestId('project-tasks-custom-field-filter').selectOption('story-points')
    await page.locator('#project-tasks-custom-field-value-filter').fill('8')
    await expect(page.getByTestId('task-row-configurable-delivery')).toBeVisible()
    await page.locator('#project-tasks-custom-field-value-filter').fill('5')
    await expect(page.getByTestId('task-row-configurable-delivery')).toBeHidden()
    await page.getByRole('button', { name: 'ブランド刷新', exact: true }).click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
    await expect(page.getByTestId('project-tasks-custom-field-filter')).toHaveValue('')
    await expect(page.getByTestId('tasks-empty')).toBeVisible()
    expect(requestCounts.issueCreates).toBe(1)
    expect(requestCounts.workItemConfigurationReads).toBeGreaterThan(0)
  })

  test('Issue #21: configuration 取得失敗時はエラーを表示し更新を無効化する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      failedWorkItemConfigurationTeamIds: ['core-team'],
      teamIssuesByTeam: {
        'core-team': [createStoredTeamIssue({
          id: 'configuration-failure',
          title: 'Configuration failure',
          workflowStatusId: 'in-progress',
        })],
      },
    })
    await page.goto('/teams/core-team/issues?issueId=configuration-failure')

    // The failed external link and related document reads raise their own alerts on the same page.
    await expect(
      page.getByRole('alert').filter({ hasText: 'Work Item 設定を取得できませんでした。' }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: '新規 Issue' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '変更を保存' })).toBeDisabled()
  })

  test('Issue #21: Team 内 Work Item relation を追加・解除できる', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            id: 'relation-source',
            title: 'Relation source',
            workflowStatusId: 'in-progress',
          }),
          createStoredTeamIssue({
            assignedProjectId: 'product-roadmap',
            id: 'relation-target',
            title: 'Relation target',
            workflowStatusId: 'todo',
          }),
        ],
      },
      workItemRelationsByIssue: {
        [createIssueCollaborationKey('core-team', 'relation-source')]: [
          {
            sourceWorkItemId: 'relation-source',
            targetWorkItemId: 'wireframe',
            type: 'blocks',
            createdAt: '2026-07-12T08:00:00.000Z',
          },
        ],
      },
    })
    await page.goto('/teams/core-team/issues?issueId=relation-source')
    const requestCounts = getMockRequestCounts(page)
    const relationEditor = page.getByTestId('work-item-relations-editor')
    const relationTypeSelect = relationEditor.getByRole('combobox', { name: '関係', exact: true })

    await expect(relationEditor).toBeVisible()
    await relationTypeSelect.selectOption('blocks')
    await expect(
      relationEditor.getByLabel('対象 Work Item').locator('option[value="wireframe"]'),
    ).toHaveCount(0)
    await relationTypeSelect.selectOption('related')
    await expect(
      relationEditor.getByLabel('対象 Work Item').locator('option[value="wireframe"]'),
    ).toHaveCount(1)
    await relationEditor.getByLabel('対象 Work Item').selectOption('relation-target')
    await relationEditor.getByRole('button', { name: '関係を追加' }).click()

    const relationRow = page.getByTestId('work-item-relation-related-relation-target')

    await expect(relationRow).toContainText('関連')
    await expect(relationRow).toContainText('Relation target')
    await expect.poll(() => requestCounts.workItemRelationCreates).toBe(1)

    await relationRow.getByRole('button', { name: 'Relation target との関係を解除' }).click()

    await expect(relationRow).toHaveCount(0)
    await expect(page.getByTestId('work-item-relation-blocks-wireframe')).toBeVisible()
    await expect.poll(() => requestCounts.workItemRelationDeletes).toBe(1)

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=relation-source')
    await expect(
      page.getByTestId('work-item-relations-editor').getByLabel('対象 Work Item'),
    ).toHaveValue('relation-target')
  })

  test('Issue #427: 認証アプリの登録と解除の後に再読み込みが失敗しても、確定した状態と再読み込みボタンを表示する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    let softwareTokenMfaEnabled = false
    let failStatusReads = false
    await page.route('**/api/auth/account-security', async (route) => {
      if (failStatusReads) {
        await route.fulfill({ status: 500, json: { message: 'Temporary failure.' } })
        return
      }
      await route.fulfill({
        json: { mfaRequiredByPolicy: false, passwordManaged: true, softwareTokenMfaEnabled },
      })
    })
    await page.route('**/api/auth/mfa/totp/associate', async (route) => {
      await route.fulfill({ json: { secretCode: 'JBSWY3DPEHPK3PXP', accountName: 'demo@example.com' } })
    })
    await page.route('**/api/auth/mfa/totp/verify', async (route) => {
      softwareTokenMfaEnabled = true
      failStatusReads = true
      await route.fulfill({ json: { softwareTokenMfaEnabled: true } })
    })
    await page.route('**/api/auth/mfa/totp', async (route) => {
      expect(route.request().method()).toBe('DELETE')
      softwareTokenMfaEnabled = false
      failStatusReads = true
      await route.fulfill({ status: 204, body: '' })
    })

    await page.goto('/settings')
    const panel = page.getByTestId('account-security-panel')
    const mfa = panel.getByTestId('account-security-mfa')
    await expect(mfa).toContainText('未登録')

    await mfa.getByRole('button', { name: '認証アプリを登録' }).click()
    await mfa.getByRole('button', { name: '登録を始める' }).click()
    await mfa.getByLabel('2. 認証アプリに表示された6桁のコードを入力します。').fill('123456')
    await mfa.getByRole('button', { name: '登録する' }).click()

    // The reload after registering fails, but the confirmed state stays with a way to reload.
    await expect(mfa).toContainText('登録済み')
    await expect(mfa).toContainText('認証アプリを登録しました。')
    await expect(panel.getByTestId('account-security-reload')).toBeVisible()
    failStatusReads = false
    await panel.getByTestId('account-security-reload').click()
    await expect(panel.getByTestId('account-security-reload')).toHaveCount(0)
    await expect(mfa).toContainText('登録済み')

    await mfa.getByRole('button', { name: '登録を解除' }).click()
    await mfa.getByRole('button', { name: '解除する' }).click()

    await expect(mfa).toContainText('未登録')
    await expect(mfa).toContainText('認証アプリの登録を解除しました。')
    await expect(panel.getByTestId('account-security-reload')).toBeVisible()
    failStatusReads = false
    await panel.getByTestId('account-security-reload').click()
    await expect(panel.getByTestId('account-security-reload')).toHaveCount(0)
    await expect(mfa).toContainText('未登録')
  })

  test('Issue #915: Team の manager でない member には Team の Work Item 設定を読み取り専用で出す', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: workspaceWorkItemConfigurationFixture,
    })
    await page.route(/\/api\/teams\/core-team\/work-item-configuration$/u, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({
        json: {
          configuration: structuredClone(workspaceWorkItemConfigurationFixture),
          inheritedFrom: 'workspace',
          canManage: false,
        },
      })
    })
    await page.goto('/settings')
    const configurationPanel = page.getByTestId('work-item-configuration-panel')

    await page.getByTestId('work-item-configuration-scope').selectOption('team:core-team')
    await expect(page.getByTestId('work-item-configuration-inherited')).toBeVisible()
    await expect(configurationPanel.getByLabel('ワークフロー名')).toBeDisabled()
    await expect(configurationPanel.getByRole('button', { name: '設定を保存' })).toHaveCount(0)
  })

  test('Issue #21: 設定画面で Team scope を選び configuration override を保存できる', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: workspaceWorkItemConfigurationFixture,
    })
    await page.goto('/settings')
    const requestCounts = getMockRequestCounts(page)
    const configurationPanel = page.getByTestId('work-item-configuration-panel')

    await expect(configurationPanel).toBeVisible()
    await page.getByTestId('work-item-configuration-scope').selectOption('team:core-team')
    await expect(page.getByTestId('work-item-configuration-inherited')).toContainText(
      'Workspace の設定を継承しています。',
    )

    await configurationPanel.getByLabel('ワークフロー名').fill('Core team delivery')
    const riskOptionRows = configurationPanel.locator(
      '[data-testid^="custom-field-option-risk-level-"]',
    )

    await configurationPanel
      .getByTestId('custom-field-option-risk-level-high')
      .getByRole('button', { name: 'High を上へ移動' })
      .click()
    await expect(riskOptionRows).toHaveCount(3)
    await expect(riskOptionRows.nth(1)).toHaveAttribute(
      'data-testid',
      'custom-field-option-risk-level-high',
    )
    await configurationPanel
      .getByTestId('workflow-status-backlog')
      .getByRole('button', { name: 'Backlog を削除' })
      .click()
    await configurationPanel
      .getByTestId('custom-field-definition-target-date')
      .getByRole('button', { name: 'Target date を削除' })
      .click()
    const saveRequestPromise = page.waitForRequest((request) =>
      request.method() === 'PUT' &&
      new URL(request.url()).pathname.endsWith(
        '/api/teams/core-team/work-item-configuration',
      ),
    )

    await configurationPanel.getByRole('button', { name: '設定を保存' }).click()

    const savedConfiguration = (await saveRequestPromise).postDataJSON() as WorkItemConfiguration

    expect(savedConfiguration.workflow.initialStatusId).toBe('ready')
    expect(savedConfiguration.workflow.statuses.map((status) => status.sortOrder)).toEqual(
      savedConfiguration.workflow.statuses.map((_, index) => index),
    )
    expect(savedConfiguration.workflow.transitions.every((transition) =>
      transition.fromStatusId !== 'backlog' && transition.toStatusId !== 'backlog',
    )).toBe(true)
    expect(savedConfiguration.customFields.map((field) => field.sortOrder)).toEqual(
      savedConfiguration.customFields.map((_, index) => index),
    )
    await expect.poll(() => requestCounts.workItemConfigurationWrites).toBe(1)
    await expect(page.getByTestId('work-item-configuration-inherited')).toHaveCount(0)
    await expect(configurationPanel.getByLabel('ワークフロー名')).toHaveValue(
      'Core team delivery',
    )
    await expect(configurationPanel.getByTestId('workflow-status-backlog')).toHaveCount(0)
    await expect(
      configurationPanel.getByTestId('custom-field-definition-target-date'),
    ).toHaveCount(0)
    await expect(configurationPanel.getByTestId('custom-field-option-risk-level-high')).toBeVisible()
  })

  test('Task 詳細は競合後の revision 再取得後も競合メッセージを維持する', async ({ page }) => {
    const issueId = 'task-revision-conflict'

    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      revisionConflictIssueKeys: [createIssueCollaborationKey('core-team', issueId)],
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            id: issueId,
            title: 'Task 競合確認',
            workflowStatusId: 'todo',
          }),
        ],
      },
    })
    await page.goto(`/projects/refero/plan?teamId=core-team&issueId=${issueId}`)
    const requestCounts = getMockRequestCounts(page)
    const detailPane = page.getByTestId('task-detail-pane')

    await expect(detailPane.getByRole('button', { name: '変更を保存' })).toBeEnabled()
    await detailPane.locator('select[name="workflowStatusId"]').selectOption('done')
    await detailPane.getByRole('button', { name: '変更を保存' }).click()

    await expect.poll(() => requestCounts.issueUpdates).toBe(1)
    await expect.poll(() => requestCounts.projectIssues.refero).toBeGreaterThanOrEqual(2)
    await expect(detailPane.locator('select[name="workflowStatusId"]')).toHaveValue('review')
    await expect(detailPane.locator('textarea[name="description"]')).toHaveValue(
      '別のメンバーが更新した最新内容です。',
    )
    await expect(detailPane.getByText(workItemConflictMessage)).toBeVisible()
    await expect(page.getByTestId('project-task-error')).toHaveCount(0)
  })

  test('保存 API の失敗は保存エラーを維持し、一覧再試行を表示しない', async ({ page }) => {
    let updateAttempts = 0
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, async () => {
      updateAttempts += 1
      return updateAttempts === 1 ? 'fail' : undefined
    })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const requestCounts = getMockRequestCounts(page)

    await detailPane.locator('select[name="workflowStatusId"]').selectOption('done')
    await detailPane.getByRole('button', { name: '変更を保存' }).click()

    await expect(detailPane).toContainText('変更を保存できませんでした。もう一度お試しください。')
    await expect(page.getByTestId('project-task-error')).toHaveCount(0)
    expect(requestCounts.issueUpdates).toBe(1)

    await detailPane.getByRole('button', { name: '変更を保存' }).click()
    await expect(page.getByTestId('task-action-feedback')).toContainText('変更を保存しました。')
    expect(requestCounts.issueUpdates).toBe(2)
  })

  test('500ms 遅延したステータス保存は一度だけ送信し、完了後に成功表示する', async ({ page }) => {
    let statusCalls = 0
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, async () => {
      statusCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 500))
      return undefined
    })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const requestCounts = getMockRequestCounts(page)
    const detailPane = page.getByTestId('task-detail-pane')

    await detailPane.locator('select[name="workflowStatusId"]').selectOption('done')
    const saveButton = detailPane.getByRole('button', { name: '変更を保存' })
    await saveButton.click()
    await expect(saveButton).toBeDisabled()
    await expect(page.getByTestId('task-action-feedback')).toContainText('変更を保存しました。')
    expect(statusCalls).toBe(1)
    expect(requestCounts.issueUpdates).toBe(1)
  })

  test('Team Issue 詳細は競合後の revision 再取得後も競合メッセージを維持する', async ({ page }) => {
    const issueId = 'team-revision-conflict'

    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      revisionConflictIssueKeys: [createIssueCollaborationKey('core-team', issueId)],
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            id: issueId,
            title: 'Team Issue 競合確認',
            workflowStatusId: 'todo',
          }),
        ],
      },
    })
    await page.goto('/teams/core-team/issues')
    const requestCounts = getMockRequestCounts(page)

    await page.getByTestId(`issue-row-${issueId}`).click()
    // The Work Item opens as its own page, with the description in the body and the status on the right.
    const detail = page.getByTestId('team-issue-detail-pane')
    const statusSelect = detail.locator('select[name="workflowStatusId"]')
    const description = detail.locator('textarea[name="description"]')

    await expect(page.getByRole('button', { name: '変更を保存' })).toBeEnabled()
    await statusSelect.selectOption('done')
    await page.getByRole('button', { name: '変更を保存' }).click()

    await expect.poll(() => requestCounts.issueUpdates).toBe(1)
    await expect.poll(() => requestCounts.issueReads).toBeGreaterThanOrEqual(2)
    await expect(statusSelect).toHaveValue('review')
    await expect(description).toHaveValue('別のメンバーが更新した最新内容です。')
    await expect(page.getByText(workItemConflictMessage)).toBeVisible()
  })

  test('タスク画面で担当者、優先度、期限、並び替え、詳細コメントが動作する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const requestCounts = getMockRequestCounts(page)

    const initialDetailPane = page.getByTestId('task-detail-pane')

    await expect(initialDetailPane).toContainText('新しいランディングページのワイヤーフレーム作成')
    await expect(initialDetailPane.getByRole('button', { name: '変更を保存' })).toBeEnabled()
    await expect(page.getByRole('button', { name: 'コメントを追加' })).toBeVisible()

    await page.getByRole('button', { exact: true, name: '担当者' }).click()
    await page.getByRole('menuitemradio', { name: '佐藤 花子' }).click()

    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('task-row-brand-guideline')).toBeHidden()
    await expect(page.getByTestId('tasks-count')).toContainText('1')

    await page.getByRole('button', { exact: true, name: '担当者' }).click()
    await page.getByRole('menuitemradio', { name: 'すべての担当者' }).click()
    await page.getByRole('button', { exact: true, name: '優先度' }).click()
    await page.getByRole('menuitemradio', { name: '高' }).click()

    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('task-row-seo-research')).toBeHidden()
    await expect(page.getByTestId('tasks-count')).toContainText('1')

    await page.getByRole('button', { exact: true, name: '優先度' }).click()
    await page.getByRole('menuitemradio', { name: 'すべての優先度' }).click()
    // Wait for the URL-owned task-view override to round-trip before applying
    // the next filter; otherwise the next click can race the previous update.
    await expect(page.getByTestId('task-row-seo-research')).toBeVisible()
    await page.getByRole('button', { name: '期限', exact: true }).click()
    await page.getByRole('menuitemradio', { name: '期限切れ' }).click()

    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('task-row-seo-research')).toBeVisible()
    await expect(page.getByTestId('task-row-competitor-report')).toBeHidden()
    await expect(page.getByTestId('tasks-count')).toContainText('3')

    await page.getByRole('button', { name: '期限', exact: true }).click()
    await page.getByRole('menuitemradio', { name: 'すべての期限' }).click()
    await page.getByRole('button', { name: /期限が近い順/ }).click()
    await page.getByRole('menuitemradio', { name: '期限が遠い順' }).click()

    await expect(page.getByTestId('task-row-competitor-report')).toBeVisible()
    await expect(page.getByTestId('task-row-seo-research')).toBeVisible()
    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    await expect(page.getByTestId('task-row-competitor-report')).toHaveAttribute(
      'data-row-index',
      '0',
    )
    await expect(page.getByTestId('task-row-seo-research')).toHaveAttribute('data-row-index', '1')

    await page.goto('/teams/core-team/issues')
    await page.getByRole('button', { name: '新規 Issue' }).click()
    const createIssueForm = page.getByTestId('create-issue-form')

    await createIssueForm.locator('input[name="title"]').fill('Execution detail check')
    await createIssueForm.locator('textarea[name="description"]').fill('詳細説明を保持します。')
    await createIssueForm.locator('select[name="assignedProjectId"]').selectOption('refero')
    await createIssueForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
    await createIssueForm.getByRole('button', { name: 'Issue を作成' }).click()
    // The new Work Item opens as its own page.
    await expect(page.getByRole('heading', { level: 1, name: 'Execution detail check' })).toBeVisible()

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=execution-detail-check')

    await expect(page.getByTestId('task-detail-pane')).toContainText('Execution detail check')
    await expect(page.getByRole('button', { name: '変更を保存' })).toBeEnabled()
    await expect(page.getByTestId('task-detail-pane').locator('textarea[name="description"]')).toHaveValue('詳細説明を保持します。')
    await page.locator('textarea[name="body"]').fill('保存中も残すコメント下書き')
    await page.getByTestId('task-detail-pane').locator('select[name="workflowStatusId"]').selectOption('review')
    await page.getByRole('button', { name: '変更を保存' }).click()
    await expect(page.getByTestId('task-detail-pane').locator('textarea[name="description"]')).toHaveValue('詳細説明を保持します。')
    await expect(page.locator('textarea[name="body"]')).toHaveValue(
      '保存中も残すコメント下書き',
    )
    await page.locator('textarea[name="body"]').fill('')

    await page.getByTestId('task-open-detail-seo-research').click()

    await expect(page).toHaveURL(/issueId=seo-research/)
    await expect(page.getByTestId('task-detail-pane')).toContainText('SEO キーワードリサーチ')
    await expect(page.getByRole('button', { name: '変更を保存' })).toBeEnabled()

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=execution-detail-check')

    await page.locator('textarea[name="body"]').fill('プロジェクト画面から確認します。')
    await page.getByRole('button', { name: 'コメントを追加' }).click()

    await expect(
      page.getByTestId('comment-thread-comment-2').getByText('プロジェクト画面から確認します。'),
    ).toBeVisible()
    expect(requestCounts.issueComments).toBe(1)
  })

  test('コメント保存後の一覧再取得失敗は保存済み本文を再送しない', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(page.getByRole('button', { name: 'コメントを追加' })).toBeVisible()
    const requestCounts = getMockRequestCounts(page)
    let failNextCollaborationRead = true

    await page.route(
      /.*\/api\/teams\/[^/]+\/issues\/[^/]+\/collaboration(?:\?.*)?$/,
      async (route) => {
        if (route.request().method() === 'GET' && requestCounts.issueComments === 1 && failNextCollaborationRead) {
          failNextCollaborationRead = false
          await route.fulfill({ status: 503, json: { message: 'Discussion refresh unavailable.' } })
          return
        }
        await route.fallback()
      },
    )

    await page.locator('textarea[name="body"]').fill('保存後の再取得失敗でも一度だけ保存')
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await expect.poll(() => requestCounts.issueComments).toBe(1)
    await expect(page.getByText('ディスカッションを取得できませんでした。')).toBeVisible()
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')

    // The GitHub activity panel of the same detail has its own reload button.
    await page.getByTestId('issue-conversation-tab').getByRole('button', { name: '再読み込み' }).click()
    await expect(page.getByTestId('comment-thread-comment-2')).toContainText(
      '保存後の再取得失敗でも一度だけ保存',
    )
    expect(requestCounts.issueComments).toBe(1)
  })

  test('コメント POST 500 は本文と mention を保持し、再試行を一度だけ送信する', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    let postCount = 0
    let shouldFail = true
    const requestBodies: string[] = []
    const idempotencyKeys: string[] = []
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      postCount += 1
      requestBodies.push(JSON.stringify(route.request().postDataJSON()))
      idempotencyKeys.push(route.request().headers()['idempotency-key'] ?? '')
      if (shouldFail) {
        await route.fulfill({ status: 500, json: { message: 'Comment save failed.' } })
        return
      }
      await route.fallback()
    })

    const body = page.locator('textarea[name="body"]')
    await body.fill('500でも保持する本文 @')
    const mentionOption = page.getByRole('listbox').getByRole('option', { name: /佐藤 花子/ })
    await expect(mentionOption).toBeVisible()
    await mentionOption.click()
    await body.press('End')
    await body.type('追記')
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await expect(page.getByTestId('issue-collaboration-panel')).toContainText(
      '操作を保存できませんでした。再度実行してください。',
    )
    await expect(body).toHaveValue(/500でも保持する本文.*佐藤 花子.*追記/)
    expect(requestBodies[0]).toContain('sato@example.com')
    expect(idempotencyKeys[0]).not.toBe('')

    shouldFail = false
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await expect.poll(() => postCount).toBe(2)
    await expect(body).toHaveValue('')
    expect(requestBodies[1]).toBe(requestBodies[0])
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0])
    await expect(page.getByTestId('comment-thread-comment-2')).toContainText('500でも保持する本文')
  })

  test('コメントの送信中は同時送信を抑止し、IME の Enter は送信しない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    let postCount = 0
    let releasePost: (() => void) | undefined
    let postArrived: (() => void) | undefined
    const postRelease = new Promise<void>((resolve) => {
      releasePost = resolve
    })
    const postRequest = new Promise<void>((resolve) => {
      postArrived = resolve
    })
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      postCount += 1
      postArrived?.()
      await postRelease
      await route.fallback()
    })

    const body = page.locator('textarea[name="body"]')
    await body.fill('IME と二重送信を確認する本文')
    await body.evaluate((element) => {
      element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      const event = new KeyboardEvent('keydown', {
        bubbles: true,
        cancelable: true,
        key: 'Enter',
      })
      Object.defineProperty(event, 'isComposing', { value: true })
      element.dispatchEvent(event)
      element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    expect(postCount).toBe(0)
    await body.press('Enter')
    await expect(body).toHaveValue(/IME と二重送信を確認する本文\n/)
    expect(postCount).toBe(0)

    const form = body.locator('xpath=ancestor::form')
    await form.evaluate((element) => {
      element.requestSubmit()
      element.requestSubmit()
    })
    await postRequest
    expect(postCount).toBe(1)
    releasePost?.()
    await expect(body).toHaveValue('')
  })

  test('コメント POST 403 は本文を保持し、権限エラーを表示する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    let postCount = 0
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      postCount += 1
      await route.fulfill({ status: 403, json: { message: 'Comment forbidden.' } })
    })

    const body = page.locator('textarea[name="body"]')
    await body.fill('403でも保持するコメント本文')
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await expect(page.getByTestId('issue-collaboration-panel')).toContainText(
      '操作を保存できませんでした。再度実行してください。',
    )
    await expect(body).toHaveValue('403でも保持するコメント本文')
    await expect(page).toHaveURL(/issueId=wireframe/)
    expect(postCount).toBe(1)
  })

  test('コメント編集 409 は元の version で再試行し、明示確認後だけ最新版で保存する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    let canonicalBody = '背景を確認します。'
    let canonicalVersion = 1
    let patchCount = 0
    const expectedVersions: number[] = []
    /** Builds the canonical edit fixture returned by the collaboration mock. */
    const canonicalComment = (): TeamIssueComment => ({
      authorMemberKey: 'demo@example.com',
      acceptedResolutions: [],
      bodyMarkdown: canonicalBody,
      capabilities: { canEdit: true, canDelete: true, canResolve: true, canReply: true, canReact: true, canAttach: true, canPromote: true },
      createdAt: '2026-06-08T01:00:00.000Z',
      id: 'comment-1',
      mentionMemberKeys: [],
      reactions: [],
      rootCommentId: 'comment-1',
      updatedAt: '2026-06-08T01:00:00.000Z',
      version: canonicalVersion,
    })
    await page.route('**/api/teams/core-team/issues/wireframe/collaboration**', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({
        json: {
          capabilities: { canComment: true, canReact: true, canWatch: true },
          comments: [canonicalComment()],
          presence: [],
          watch: { automatic: false, explicit: false, reasons: [], subscribed: false, watcherCount: 0 },
        },
      })
    })
    await page.route('**/api/teams/core-team/issues/wireframe/comments/comment-1', async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback()
        return
      }
      patchCount += 1
      const payload = route.request().postDataJSON()
      const expectedVersion = typeof payload === 'object' && payload !== null &&
        'expectedVersion' in payload && typeof payload.expectedVersion === 'number'
        ? payload.expectedVersion
        : undefined
      const bodyMarkdown = typeof payload === 'object' && payload !== null &&
        'bodyMarkdown' in payload && typeof payload.bodyMarkdown === 'string'
        ? payload.bodyMarkdown
        : undefined
      expectedVersions.push(expectedVersion ?? -1)
      if (expectedVersion === 1) {
        canonicalBody = '別のメンバーが保存した最新本文です。'
        canonicalVersion = 2
        await route.fulfill({ status: 409, json: { message: 'Version conflict.' } })
        return
      }
      canonicalBody = bodyMarkdown ?? canonicalBody
      canonicalVersion = 3
      await route.fulfill({ json: { comment: canonicalComment() } })
    })

    const card = page.getByTestId('comment-thread-comment-1')
    await card.getByRole('button', { name: '編集' }).click()
    const editor = page.getByRole('textbox', { name: 'コメントを編集' })
    await editor.fill('409後も保持する編集本文')
    const saveButton = page.getByRole('button', { name: '編集を保存' })
    await saveButton.click()
    await expect(page.getByText('最新の本文を確認してから、入力した変更を再試行してください。')).toBeVisible()
    await expect(editor).toHaveValue('409後も保持する編集本文')

    await saveButton.click()
    await expect.poll(() => patchCount).toBe(2)
    await expect(editor).toHaveValue('409後も保持する編集本文')
    expect(expectedVersions).toEqual([1, 1])

    await page.getByRole('button', { name: '表示した最新版を確認して編集を続ける' }).click()
    await expect(editor).toHaveValue('409後も保持する編集本文')
    await saveButton.click()
    await expect.poll(() => patchCount).toBe(3)
    await expect(page.getByTestId('comment-thread-comment-1')).toContainText('409後も保持する編集本文')
    expect(expectedVersions).toEqual([1, 1, 2])
  })

  test('旧 Issue のコメント保存完了は A→B→A の新しい下書きを消さない', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    let collaborationReadCount = 0
    await page.route(
      '**/api/teams/core-team/issues/wireframe/collaboration**',
      async (route) => {
        if (route.request().method() === 'GET') collaborationReadCount += 1
        await route.fallback()
      },
    )
    let releaseOldComment: (() => void) | undefined
    let oldCommentArrived: (() => void) | undefined
    const oldCommentRelease = new Promise<void>((resolve) => {
      releaseOldComment = resolve
    })
    const oldCommentRequest = new Promise<void>((resolve) => {
      oldCommentArrived = resolve
    })
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      oldCommentArrived?.()
      await oldCommentRelease
      await route.fallback()
    })

    const oldBody = page.locator('textarea[name="body"]')
    await oldBody.fill('古い Issue A のコメント')
    const oldResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/wireframe/comments',
    )
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await oldCommentRequest

    const leaveDialog = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([
      page.getByTestId('task-open-detail-seo-research').click(),
      leaveDialog,
    ])
    await expect(page).toHaveURL(/issueId=seo-research/)
    // Match the detail heading, not another issue title in the relation controls.
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'SEO キーワードリサーチ', exact: true,
    })).toBeVisible()
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')
    await page.getByTestId('task-open-detail-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/)
    const replacementBody = page.locator('textarea[name="body"]')
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: '新しいランディングページのワイヤーフレーム作成', exact: true,
    })).toBeVisible()
    await expect(replacementBody).toHaveValue('')
    await replacementBody.fill('新しい Issue A のコメント')
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    const readsBeforeStaleCompletion = collaborationReadCount

    releaseOldComment?.()
    const completedOldResponse = await oldResponse
    await completedOldResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    expect(collaborationReadCount).toBe(readsBeforeStaleCompletion)
    await expect(replacementBody).toHaveValue('新しい Issue A のコメント')
  })

  test('旧 Issue のコメント認証失効は A→B→A の新しい下書きとセッションを変更しない', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    let releaseOldComment: (() => void) | undefined
    let oldCommentArrived: (() => void) | undefined
    const oldCommentRelease = new Promise<void>((resolve) => {
      releaseOldComment = resolve
    })
    const oldCommentRequest = new Promise<void>((resolve) => {
      oldCommentArrived = resolve
    })
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      oldCommentArrived?.()
      await oldCommentRelease
      await route.fulfill({
        status: 401,
        json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
      })
    })

    const oldBody = page.locator('textarea[name="body"]')
    await oldBody.fill('古い Issue A の認証失効コメント')
    const oldResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/wireframe/comments',
    )
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await oldCommentRequest

    const leaveDialog = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([
      page.getByTestId('task-open-detail-seo-research').click(),
      leaveDialog,
    ])
    await expect(page).toHaveURL(/issueId=seo-research/)
    // Match the detail heading, not another issue title in the relation controls.
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: 'SEO キーワードリサーチ', exact: true,
    })).toBeVisible()
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')
    await page.getByTestId('task-open-detail-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/)
    const replacementBody = page.locator('textarea[name="body"]')
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: '新しいランディングページのワイヤーフレーム作成', exact: true,
    })).toBeVisible()
    await expect(replacementBody).toHaveValue('')
    await replacementBody.fill('新しい Issue A の認証失効後も残すコメント')

    releaseOldComment?.()
    const completedOldResponse = await oldResponse
    await completedOldResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))

    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(replacementBody).toHaveValue('新しい Issue A の認証失効後も残すコメント')
    await expect(page.getByRole('heading', { name: 'ログイン' })).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('mukuroji.auth')))).toBe(true)
  })

  test('A→B→A の同一本文は新しいスコープで再送できる', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(page.getByTestId('task-detail-pane')).toContainText('新しいランディングページのワイヤーフレーム作成')
    await page.getByRole('tab', { name: /タイムライン/ }).click()
    let postCount = 0
    let releasePosts: (() => void) | undefined
    let firstPostArrived: (() => void) | undefined
    let firstPostCompleted: (() => void) | undefined
    let secondPostCompleted: (() => void) | undefined
    const postsReleased = new Promise<void>((resolve) => {
      releasePosts = resolve
    })
    const firstPost = new Promise<void>((resolve) => {
      firstPostArrived = resolve
    })
    const firstCompletion = new Promise<void>((resolve) => {
      firstPostCompleted = resolve
    })
    const secondCompletion = new Promise<void>((resolve) => {
      secondPostCompleted = resolve
    })
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      postCount += 1
      const requestNumber = postCount
      if (requestNumber === 1) firstPostArrived?.()
      await postsReleased
      if (requestNumber === 1) {
        await route.fulfill({
          status: 401,
          json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
        })
        firstPostCompleted?.()
        return
      }
      await route.fallback()
      secondPostCompleted?.()
    })

    const bodyText = '同じ本文を新しい A で再送するコメント'
    const oldBody = page.locator('textarea[name="body"]')
    await expect(oldBody).toBeVisible()
    await oldBody.fill(bodyText)
    await expect(page.getByRole('button', { name: 'コメントを追加' })).toBeEnabled()
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await firstPost

    const leaveDialog = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    const seoCollaborationResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/seo-research/collaboration',
    )
    await Promise.all([
      page.getByTestId('task-open-detail-seo-research').click(),
      leaveDialog,
      seoCollaborationResponse,
    ])
    await expect(page).toHaveURL(/issueId=seo-research/)
    await expect(page.getByTestId('task-detail-pane')).toContainText('SEO キーワードリサーチ')
    const wireframeCollaborationResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/wireframe/collaboration',
    )
    await Promise.all([
      page.getByTestId('task-open-detail-wireframe').click(),
      wireframeCollaborationResponse,
    ])
    const replacementBody = page.locator('textarea[name="body"]')
    await expect(replacementBody).toBeVisible()
    await expect(replacementBody).toHaveValue('')
    await expect(page.getByTestId('task-detail-pane')).toContainText('新しいランディングページのワイヤーフレーム作成')
    await replacementBody.fill(bodyText)
    await expect(page.getByRole('button', { name: 'コメントを追加' })).toBeEnabled()
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await expect.poll(() => postCount).toBe(2)
    releasePosts?.()

    await firstCompletion
    await secondCompletion
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(replacementBody).toHaveValue('')
    await expect(page.getByRole('heading', { name: 'ログイン' })).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('mukuroji.auth')))).toBe(true)
    expect(postCount).toBe(2)
  })

  test('現在の Issue のコメント認証失効はログインへ戻す', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    let commentRequestCount = 0
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      commentRequestCount += 1
      await route.fulfill({
        status: 401,
        json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
      })
    })

    await page.locator('textarea[name="body"]').fill('現在の Issue の認証失効を確認するコメント')
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await expect(page).toHaveURL(/\/login\?returnTo=.*issueId%3Dwireframe/)
    expect(commentRequestCount).toBe(1)
  })

  test('コメント保存中の同じ Team Issue の Project 再割り当ては保存 owner を失わない', async ({ page }) => {
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    let postCount = 0
    let releaseComment: (() => void) | undefined
    let commentArrived: (() => void) | undefined
    const commentReleased = new Promise<void>((resolve) => {
      releaseComment = resolve
    })
    const commentRequest = new Promise<void>((resolve) => {
      commentArrived = resolve
    })
    await page.route('**/api/teams/core-team/issues/wireframe/comments', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      postCount += 1
      commentArrived?.()
      await commentReleased
      await route.fallback()
    })

    const body = page.locator('textarea[name="body"]')
    await body.fill('Project 再割り当て中も保存するコメント')
    await page.getByRole('button', { name: 'コメントを追加' }).click()
    await commentRequest

    const assignment = page.locator('aside select[name="assignedProjectId"]')
    await expect(assignment).toHaveValue('refero')
    await assignment.selectOption('')
    const updateResponse = page.waitForResponse((response) =>
      response.request().method() === 'PATCH' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues/wireframe',
    )
    await page.getByRole('button', { name: '変更を保存' }).click()
    await (await updateResponse).finished()

    releaseComment?.()
    await expect.poll(() => postCount).toBe(1)
    await expect(body).toHaveValue('')
    await expect(page.getByTestId('comment-thread-comment-2')).toContainText(
      'Project 再割り当て中も保存するコメント',
    )
  })

  test('コメント下書きは同一 Issue のタブ移動を許可し、別 Issue への移動は確認する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await expect(body).toBeVisible()
    await body.fill('移動確認まで保持するコメント下書き')

    const panel = page.getByTestId('issue-collaboration-panel')
    let unexpectedDialogMessage: string | undefined
    /** Records an unexpected leave confirmation while switching internal collaboration tabs. */
    const unexpectedDialogHandler = async (dialog: Dialog) => {
      unexpectedDialogMessage = dialog.message()
      await dialog.dismiss()
    }
    page.on('dialog', unexpectedDialogHandler)
    await panel.getByRole('tab', { name: /判断/ }).click()
    await panel.getByRole('tab', { name: /タイムライン/ }).click()
    await expect(body).toHaveValue('移動確認まで保持するコメント下書き')
    expect(unexpectedDialogMessage).toBeUndefined()
    page.off('dialog', unexpectedDialogHandler)

    let shouldAcceptDiscard = false
    let discardDialogCount = 0

    const firstDialogPromise = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        discardDialogCount += 1
        if (shouldAcceptDiscard) {
          await dialog.accept()
        } else {
          await dialog.dismiss()
        }
        resolve()
      })
    })
    await Promise.all([
      page.getByTestId('task-open-detail-seo-research').click(),
      firstDialogPromise,
    ])
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(body).toHaveValue('移動確認まで保持するコメント下書き')
    expect(discardDialogCount).toBe(1)

    shouldAcceptDiscard = true
    const secondDialogPromise = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        discardDialogCount += 1
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([
      page.getByTestId('task-open-detail-seo-research').click(),
      secondDialogPromise,
    ])
    await expect(page).toHaveURL(/issueId=seo-research/)
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')
    expect(discardDialogCount).toBe(2)
  })

  test('Project のデフォルト詳細で同じ Work Item を選び直しても下書きを確認しない', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&mode=list')
    const body = page.locator('textarea[name="body"]')
    await expect(body).toBeVisible()
    await body.fill('デフォルト詳細のまま保持するコメント下書き')

    let dialogCount = 0
    page.on('dialog', async (dialog) => {
      dialogCount += 1
      await dialog.dismiss()
    })
    await page.getByTestId('task-open-detail-wireframe').click()
    await expect(body).toHaveValue('デフォルト詳細のまま保持するコメント下書き')
    expect(dialogCount).toBe(0)
  })

  test('Issue #935: AI 費用が上限に届いた Work Item を Run 欄に示し、manager が上限を上げられる', async ({ page }) => {
    const saves: unknown[] = []
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
      const state = { workItemId: decodeURIComponent(workItemId), workItemGeneration: agentCostLimitGeneration, hasLimit: true, canManage: true }
      if (route.request().method() === 'PUT') {
        expect(route.request().headers()['idempotency-key']).toBeTruthy()
        saves.push(route.request().postDataJSON())
        await route.fulfill({
          json: {
            ...state,
            revision: 1,
            limited: false,
            amounts: {
              teamLimitMicroUsd: 20_000_000,
              workItemLimitMicroUsd: 40_000_000,
              effectiveLimitMicroUsd: 40_000_000,
              spentMicroUsd: 20_480_000,
              spentIsLowerBound: false,
            },
          },
        })
        return
      }
      if (saves.length > 0) {
        // More usage arrived after the save, so the read after it is newer than its answer.
        await route.fulfill({
          json: {
            ...state,
            revision: 1,
            limited: false,
            amounts: {
              teamLimitMicroUsd: 20_000_000,
              workItemLimitMicroUsd: 40_000_000,
              effectiveLimitMicroUsd: 40_000_000,
              spentMicroUsd: 21_300_000,
              spentIsLowerBound: false,
            },
          },
        })
        return
      }
      await route.fulfill({
        json: {
          ...state,
          revision: 0,
          limited: true,
          // The server read only part of the usage, so the cost shown is a lower bound.
          amounts: { teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 20_000_000, spentMicroUsd: 20_480_000, spentIsLowerBound: true },
        },
      })
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    await expect(costLimit).toContainText('AI 費用が上限に届いたため、agent はこの Work Item に着手・再開・引き継ぎできません。')
    await expect(costLimit).toContainText('費用 $20.48 以上 / 上限 $20.00')
    await costLimit.getByLabel('この Work Item だけの上限(USD)').fill('40')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()

    await expect(costLimit.getByRole('status')).toHaveText('AI 費用の上限を保存しました。')
    expect(saves).toEqual([{ expectedRevision: 0, expectedWorkItemGeneration: agentCostLimitGeneration, limitMicroUsd: 40_000_000 }])
    await expect(costLimit.getByTestId('work-item-agent-cost-limit-reached')).toHaveCount(0)
    await expect(costLimit).toContainText('費用 $21.30 / 上限 $40.00')
    await expect(costLimit.getByRole('button', { name: 'Team の上限に戻す' })).toBeVisible()
  })

  test('Issue #935: 保存中は額を変えられず、競合のあと読み直せないときは読み込めなかったことを表示中の値と並べて示す', async ({ page }) => {
    const amounts = { teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 20_000_000, spentMicroUsd: 20_480_000, spentIsLowerBound: false }
    const loaded = { revision: 0, limited: true, amounts }
    const savedByOther = { revision: 1, limited: false, amounts: { ...amounts, workItemLimitMicroUsd: 30_000_000, effectiveLimitMicroUsd: 30_000_000 } }
    let state: typeof loaded | typeof savedByOther = loaded
    let failReads = false
    let releaseSave = () => {}
    const saveHeld = new Promise<void>((resolve) => { releaseSave = resolve })
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
      if (route.request().method() === 'PUT') {
        await saveHeld
        await route.fulfill({ status: 409, json: { code: 'conflict', message: 'The limit changed.' } })
        return
      }
      await route.fulfill(failReads
        ? { status: 503, json: { message: 'Unavailable.' } }
        : { json: { workItemId: decodeURIComponent(workItemId), workItemGeneration: agentCostLimitGeneration, hasLimit: true, canManage: true, ...state } })
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await input.fill('40')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('button', { name: '保存しています…' })).toBeDisabled()
    await expect(input).not.toBeEditable()

    // Someone else saved first, and reading the latest values fails.
    state = savedByOther
    failReads = true
    releaseSave()
    await expect(costLimit.getByRole('alert').filter({ hasText: 'AI 費用の上限を読み込めませんでした。' })).toBeVisible()
    await expect(costLimit).toContainText('読み込んだあとに上限・Work Item・権限のどれかが変わったため保存できませんでした。最新の値を読み込み直し、確かめてからもう一度保存してください。')
    await expect(costLimit).not.toContainText('最新の値を読み込んだので')
    await expect(costLimit).toContainText('費用 $20.48 / 上限 $20.00')
    await expect(input).toBeEditable()

    failReads = false
    await costLimit.getByRole('button', { name: 'AI 費用の上限を再読み込み' }).click()
    await expect(costLimit.getByText('AI 費用の上限を読み込めませんでした。')).toHaveCount(0)
    await expect(costLimit).toContainText('読み込んだあとに上限・Work Item・権限のどれかが変わったため保存できませんでした。最新の値を読み込んだので、確かめてからもう一度保存してください。')
    await expect(costLimit).toContainText('費用 $20.48 / 上限 $30.00')
    await expect(input).toHaveValue('30')
  })

  test('Issue #935: 競合のあとの読み直し中に再読み込みを押しても、最後の読み直しが終わるまで結果を知らせない', async ({ page }) => {
    const mock = await mockAgentCostLimit(page)
    let failReads = false
    let holdReads = false
    const heldReads: (() => void)[] = []
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (route.request().method() !== 'PUT') {
        if (failReads) {
          await route.fulfill({ status: 503, json: { message: 'Unavailable.' } })
          return
        }
        if (holdReads) await new Promise<void>((resolve) => { heldReads.push(resolve) })
      }
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    const saving = costLimit.getByRole('button', { name: '保存しています…' })
    const conflict = costLimit.getByText('読み込んだあとに上限・Work Item・権限のどれかが変わったため保存できませんでした。')
    await input.fill('40')
    // Someone else saves first, and the reload after the refusal fails, which leaves its retry on display.
    mock.revision = 1
    mock.ownLimitMicroUsd = 30_000_000
    failReads = true
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(conflict).toBeVisible()
    failReads = false
    holdReads = true
    await input.fill('50')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()

    // The first read looks for an archive; the second one reloads the display.
    await expect.poll(() => heldReads.length).toBe(1)
    heldReads[0]?.()
    await expect.poll(() => heldReads.length).toBe(2)
    await costLimit.getByRole('button', { name: 'AI 費用の上限を再読み込み' }).click()
    await expect.poll(() => heldReads.length).toBe(3)
    const replacedRead = page.waitForResponse((response) => response.url().endsWith('/agent-cost-limit'))
    heldReads[1]?.()
    await (await replacedRead).finished()
    await page.waitForTimeout(300)
    await expect(saving).toBeVisible()
    await expect(input).toHaveValue('50')
    await expect(conflict).toHaveCount(0)

    heldReads[2]?.()
    await expect(costLimit).toContainText('最新の値を読み込んだので、確かめてからもう一度保存してください。')
    await expect(input).toHaveValue('30')
  })

  test('Issue #935: 保存の応答が来なくても、期限のあとに同じ保存を確かめるか捨てられる', async ({ page }) => {
    const mock = await mockAgentCostLimit(page)
    const unanswered: { /** Body of the save. */ body: unknown; /** Its Idempotency-Key. */ key: string | undefined }[] = []
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (route.request().method() === 'PUT') {
        unanswered.push({ body: route.request().postDataJSON(), key: route.request().headers()['idempotency-key'] })
        return
      }
      await route.fallback()
    })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const confirm = costLimit.getByRole('button', { name: '保存を確かめる' })
    const discard = costLimit.getByRole('button', { name: '確かめずに編集し直す' })
    await costLimit.getByLabel('この Work Item だけの上限(USD)').fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect.poll(() => unanswered.length).toBe(1)
    await page.clock.runFor(30_000)
    await expect(costLimit.getByRole('alert')).toContainText('保存の結果を受け取れませんでした。')
    await confirm.click()
    await expect.poll(() => unanswered.length).toBe(2)
    await expect(discard).toBeDisabled()
    await page.clock.runFor(30_000)
    await expect(confirm).toBeEnabled()
    expect(unanswered[1]).toEqual(unanswered[0])
    expect(mock.saves).toEqual([])
    await discard.click()
    await expect(costLimit.getByLabel('この Work Item だけの上限(USD)')).toBeEditable()
  })

  test('Issue #935: 競合のあとの読み直しに応答が来なくても、期限のあとに結果と再読み込みを出して操作を戻す', async ({ page }) => {
    const mock = await mockAgentCostLimit(page)
    let refused = false
    let stalls = false
    let readsAfterRefusal = 0
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (route.request().method() === 'PUT') {
        refused = true
        stalls = true
      } else if (refused) {
        readsAfterRefusal += 1
        // The first read after the refusal only looks for an archive. The reload of the display gets no answer.
        if (stalls && readsAfterRefusal === 2) return
      }
      await route.fallback()
    })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await input.fill('60')
    mock.revision = 1
    mock.ownLimitMicroUsd = 30_000_000
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect.poll(() => readsAfterRefusal).toBe(2)
    await page.clock.runFor(20_000)
    await expect(costLimit.getByRole('button', { name: '保存しています…' })).toBeDisabled()
    await page.clock.runFor(10_000)
    await expect(costLimit).toContainText('最新の値を読み込み直し、確かめてからもう一度保存してください。')
    await expect(input).toBeEditable()

    stalls = false
    await costLimit.getByRole('button', { name: 'AI 費用の上限を再読み込み' }).click()
    await expect(costLimit).toContainText('最新の値を読み込んだので、確かめてからもう一度保存してください。')
    await expect(input).toHaveValue('30')
  })

  test('Issue #935: 応答が来ない定期の読み直しが期限で終わっても、あとの読み直しで出した値を失敗にしない', async ({ page }) => {
    await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000 })
    let stallNextRead = false
    let stalledReads = 0
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (stallNextRead && route.request().method() === 'GET') {
        stallNextRead = false
        stalledReads += 1
        return
      }
      await route.fallback()
    })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    await expect(costLimit).toContainText('上限 $50.00')
    stallNextRead = true
    await page.clock.runFor(30_000)
    await expect.poll(() => stalledReads).toBe(1)
    await costLimit.getByLabel('この Work Item だけの上限(USD)').fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit).toContainText('上限 $60.00')
    const aborted = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/agent-cost-limit'))
    await page.clock.runFor(30_000)
    await aborted
    await page.clock.runFor(1_000)
    await expect(costLimit.getByText('AI 費用の上限を読み込めませんでした。')).toHaveCount(0)
    await expect(costLimit).toContainText('上限 $60.00')
  })

  test('Issue #935: 閉じる前に始まった読み直しが期限で終わっても、開き直したあとに読んだ値を失敗にしない', async ({ page }) => {
    await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000 })
    let stallNextRead = false
    let stalledReads = 0
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (stallNextRead && route.request().method() === 'GET') {
        stallNextRead = false
        stalledReads += 1
        return
      }
      await route.fallback()
    })
    await page.clock.install()
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    await expect(costLimit).toContainText('上限 $50.00')
    stallNextRead = true
    await page.clock.runFor(30_000)
    await expect.poll(() => stalledReads).toBe(1)
    await page.getByTestId('task-detail-close').click()
    await expect(costLimit).toHaveCount(0)
    await page.getByTestId('task-open-detail-wireframe').click()
    await costLimit.getByLabel('この Work Item だけの上限(USD)').fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit).toContainText('上限 $60.00')
    const aborted = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/agent-cost-limit'))
    await page.clock.runFor(30_000)
    await aborted
    await page.clock.runFor(1_000)
    await expect(costLimit.getByText('AI 費用の上限を読み込めませんでした。')).toHaveCount(0)
    await expect(costLimit).toContainText('上限 $60.00')
  })

  test('Issue #935: Run 欄を開いたままでも、AI 費用が上限に届いたことを読み直して示す', async ({ page }) => {
    let spentMicroUsd = 18_750_000
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
      await route.fulfill({
        json: {
          workItemId: decodeURIComponent(workItemId),
          workItemGeneration: agentCostLimitGeneration,
          revision: 0,
          limited: spentMicroUsd >= 20_000_000,
          hasLimit: true,
          canManage: true,
          amounts: { teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 20_000_000, spentMicroUsd, spentIsLowerBound: false },
        },
      })
    })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    await expect(costLimit).toContainText('費用 $18.75 / 上限 $20.00')
    await expect(costLimit.getByTestId('work-item-agent-cost-limit-reached')).toHaveCount(0)

    // An agent's run reaches the limit while the Work Item stays open.
    spentMicroUsd = 20_480_000
    await page.clock.runFor(30_000)
    await expect(costLimit.getByTestId('work-item-agent-cost-limit-reached')).toBeVisible()
    await expect(costLimit).toContainText('費用 $20.48 / 上限 $20.00')
  })

  test('Issue #935: Project がアーカイブされた Work Item では、読み直しても保存を断られた理由と入力した額を残す', async ({ page }) => {
    let reads = 0
    const amounts = {
      teamLimitMicroUsd: 20_000_000,
      workItemLimitMicroUsd: 30_000_000,
      effectiveLimitMicroUsd: 30_000_000,
      spentMicroUsd: 18_750_000,
      spentIsLowerBound: false,
    }
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
      if (route.request().method() === 'PUT') {
        // The Work Item's Project was archived, which the save sees in its strongly consistent check.
        await route.fulfill({ status: 404, json: { code: 'ProjectNotFound', message: 'Project was not found.' } })
        return
      }
      reads += 1
      // A system administrator reads the Work Item of an archived Project, and still as its manager.
      await route.fulfill({
        json: { workItemId: decodeURIComponent(workItemId), workItemGeneration: agentCostLimitGeneration, revision: 1, limited: false, hasLimit: true, canManage: true, amounts },
      })
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await expect(input).toHaveValue('30')
    await input.fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()

    await expect(costLimit.getByRole('alert')).toHaveText(
      'この Work Item の Project または Team がアーカイブされたため、上限を保存できません。アーカイブから復元すると、また保存できます。',
    )
    await expect(costLimit).not.toContainText('この Work Item を読み込めなくなりました。')
    // The display is read again after the save, which still grants the manager the editor.
    await expect.poll(() => reads).toBe(2)
    await expect(input).toHaveValue('60')
    await expect(costLimit.getByRole('button', { name: '上限を保存' })).toBeEnabled()
  })

  test('Issue #935: 同じ ID で作り直された Work Item の上限を読んだら、費用も上限も出さず、表示中の Work Item からは編集させない', async ({ page }) => {
    const successor = { ...agentCostLimitGeneration, key: 'CORE-2' }
    const amounts = { teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 20_000_000, spentMicroUsd: 18_750_000, spentIsLowerBound: false }
    let recreated = false
    const saves: unknown[] = []
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
      if (route.request().method() === 'PUT') {
        saves.push(route.request().postDataJSON())
        await route.fulfill({ status: 409, json: { code: 'conflict', message: 'The Work Item was deleted and created again.' } })
        return
      }
      await route.fulfill({
        json: {
          workItemId: decodeURIComponent(workItemId),
          workItemGeneration: recreated ? successor : agentCostLimitGeneration,
          revision: 0,
          limited: false,
          hasLimit: true,
          canManage: true,
          amounts: recreated ? { ...amounts, spentMicroUsd: 0 } : amounts,
        },
      })
    })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await expect(costLimit).toContainText('費用 $18.75 / 上限 $20.00')
    await input.fill('60')
    // The periodic read shows the successor, whose limit has the same revision, under the open form.
    recreated = true
    await page.clock.runFor(30_000)
    await expect(costLimit).toContainText('この画面に表示中の Work Item のものではないため、表示していません。')
    await expect(costLimit).not.toContainText('$')
    await expect(input).toHaveCount(0)
    await expect(costLimit.getByRole('button')).toHaveCount(0)
    expect(saves).toEqual([])
  })

  test('Issue #935: 詳細も作り直された Work Item に替わったら、前の Work Item に入力した額を保存させず、入力し直した額を保存する', async ({ page }) => {
    const successor = { createdAt: '2026-06-02T00:00:00.000Z' }
    const mock = await mockAgentCostLimit(page)
    await page.clock.install()
    const detailUrl = /\/api\/teams\/core-team\/issues\/wireframe$/
    const detailResponse = page.waitForResponse(detailUrl)
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const detail: { /** Work Item as the page first shows it. */ issue: TeamIssue } = await (await detailResponse).json()

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    const save = costLimit.getByRole('button', { name: '上限を保存' })
    await expect(costLimit).toContainText('費用 $18.75 / 上限 $20.00')
    await input.fill('60')
    // The Work Item is created again under the open form; the limit is read before the detail.
    mock.workItemGeneration = successor
    await page.clock.runFor(30_000)
    await expect(costLimit).toContainText('ページを再読み込みしてください。')
    await expect(input).toHaveCount(0)
    await page.route(detailUrl, (route) => route.fulfill({ json: { ...detail, issue: { ...detail.issue, ...successor } } }))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))

    await expect(costLimit.getByRole('status')).toHaveText(
      'この Work Item は削除されて同じ ID で作り直されたため、入力した額を取り消しました。表示中の上限を確かめて、必要なら入力し直してください。',
    )
    await expect(input).toHaveValue('')
    await expect(save).toBeDisabled()
    expect(mock.saves).toEqual([])

    await input.fill('70')
    await expect(costLimit.getByRole('status')).toHaveCount(0)
    await save.click()
    await expect(costLimit).toContainText('上限 $70.00')
    expect(mock.saves.map(({ body }) => body)).toEqual([
      { expectedRevision: 0, expectedWorkItemGeneration: successor, limitMicroUsd: 70_000_000 },
    ])
  })

  test('Issue #935: key がなくても作成時刻が違う Work Item には、上限の保存を適用しない', async ({ page }) => {
    const mock = await mockAgentCostLimit(page)
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await expect(costLimit).toContainText('費用 $18.75 / 上限 $20.00')
    await input.fill('60')
    mock.workItemGeneration = { ...agentCostLimitGeneration, createdAt: '2026-06-02T00:00:00.000Z' }
    await costLimit.getByRole('button', { name: '上限を保存' }).click()

    await expect(costLimit.getByRole('alert')).toHaveText('読み込んだあとに Work Item が削除されて作り直されたため、上限を保存できませんでした。')
    await expect(costLimit).toContainText('ページを再読み込みしてください。')
    await expect(input).toHaveCount(0)
    expect(mock.saves.map(({ body }) => body)).toEqual([
      { expectedRevision: 0, expectedWorkItemGeneration: agentCostLimitGeneration, limitMicroUsd: 60_000_000 },
    ])
    expect(mock.revision).toBe(0)
    expect(mock.ownLimitMicroUsd).toBeUndefined()
  })

  test('Issue #935: 保存の結果は読み直しを待たずに知らせ、保存前に始まった読み取りが遅れて届いても表示を戻さない', async ({ page }) => {
    await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000 })
    /** Reads held back, in the order they started; each entry answers its read. */
    const heldReads: (() => Promise<void>)[] = []
    let holding = false
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (!holding || route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      // The first held read started before the save, so it answers with the limit from before it.
      const beforeSave = heldReads.length === 0
      heldReads.push(async () => {
        if (!beforeSave) {
          await route.fallback()
          return
        }
        const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
        await route.fulfill({
          json: {
            workItemId: decodeURIComponent(workItemId),
            workItemGeneration: agentCostLimitGeneration,
            revision: 1,
            limited: false,
            hasLimit: true,
            canManage: true,
            amounts: {
              workItemLimitMicroUsd: 50_000_000, teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 50_000_000,
              spentMicroUsd: 18_750_000, spentIsLowerBound: false,
            },
          },
        })
        await (await route.request().response())?.finished()
      })
    })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await expect(costLimit).toContainText('上限 $50.00')
    holding = true
    await page.clock.runFor(30_000)
    await expect.poll(() => heldReads.length).toBe(1)
    await input.fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()

    // The save is reported, and the form usable again, while both reads are still held.
    await expect(costLimit.getByRole('status')).toHaveText('AI 費用の上限を保存しました。')
    await expect(input).toBeEditable()
    await expect(costLimit.getByRole('button', { name: 'Team の上限に戻す' })).toBeEnabled()
    await expect.poll(() => heldReads.length).toBe(2)
    await expect(costLimit).toContainText('上限 $50.00')
    const [answerOlder, answerNewer] = heldReads
    await answerNewer?.()
    await expect(costLimit).toContainText('上限 $60.00')
    await answerOlder?.()
    // Lets the page handle the late answer before the display is checked.
    await page.clock.runFor(1_000)
    await expect(costLimit).toContainText('上限 $60.00')
    await expect(input).toHaveValue('60')
  })

  for (const { title, change, shown, message } of [
    {
      title: '別の人が上限を変えたこと',
      change: { revision: 2, ownLimitMicroUsd: 80_000_000 },
      shown: '費用 $18.75 / 上限 $80.00',
      message: '読み込んだあとに上限・Work Item・権限のどれかが変わったため保存できませんでした。最新の値を読み込んだので、確かめてからもう一度保存してください。',
    },
    {
      title: 'Team の上限が外されたこと',
      change: { revision: 2, teamLimitMicroUsd: undefined },
      shown: 'この Work Item だけの上限 $50.00 は、Team が上限を設定するまで効きません。',
      message: 'Team が Work Item ごとの上限を設定していないため、この Work Item だけの上限は保存できません。先に Team のエージェント設定で上限を設定してください。',
    },
  ]) test(`Issue #935: 保存が断られた理由が${title}なら、読み直しが終わってから知らせる`, async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000 })
    let displayReads = 0
    let refused = false
    let releaseRead = () => {}
    const readHeld = new Promise<void>((resolve) => { releaseRead = resolve })
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (route.request().method() === 'PUT') refused = true
      else if (refused) {
        displayReads += 1
        // The first read after the refusal only looks for an archive; the second one is for the display.
        if (displayReads === 2) await readHeld
      }
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await expect(costLimit).toContainText('上限 $50.00')
    await input.fill('60')
    Object.assign(mock, change)
    await costLimit.getByRole('button', { name: '上限を保存' }).click()

    await expect.poll(() => displayReads).toBe(2)
    await expect(costLimit.getByRole('button', { name: '保存しています…' })).toBeDisabled()
    await expect(input).not.toBeEditable()
    await expect(costLimit).toContainText('費用 $18.75 / 上限 $50.00')
    await expect(costLimit.getByRole('alert')).toHaveCount(0)

    releaseRead()
    await expect(costLimit.getByRole('alert')).toHaveText(message)
    await expect(costLimit).toContainText(shown)
  })

  for (const { title, removal, meanwhile, status, shown } of [
    { title: '上限の保存', removal: false, status: 'AI 費用の上限を保存しました。', shown: '上限 $60.00' },
    { title: '「Team の上限に戻す」', removal: true, status: 'AI 費用の上限を保存しました。', shown: '上限 $20.00' },
    { title: '上限の保存（別の人がそのあとに上限を変更）', removal: false, meanwhile: 'changed', status: 'この保存は済みましたが、そのあとに上限が変更されています', shown: '上限 $80.00' },
    { title: '「Team の上限に戻す」（別の人がそのあとに上限を変更）', removal: true, meanwhile: 'changed', status: 'この保存は済みましたが、そのあとに上限が変更されています', shown: '上限 $80.00' },
    { title: '「Team の上限に戻す」（作り直された Work Item で上限を変更）', removal: true, meanwhile: 'recreated', status: 'この保存は、削除される前の Work Item に適用されました。', shown: 'この画面に表示中の Work Item のものではないため、表示していません。' },
  ]) test(`Issue #935: 応答を失った${title}は、表示が変わっても同じ要求で確かめる`, async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000, loseNextSave: 'after' })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await expect(costLimit).toContainText('上限 $50.00')
    await input.fill('60')
    await costLimit.getByRole('button', { name: removal ? 'Team の上限に戻す' : '上限を保存' }).click()
    await expect(costLimit.getByRole('alert')).toContainText(removal
      ? 'Team の上限に戻す保存の結果を受け取れませんでした。'
      : 'この Work Item だけの上限を $60.00 にする保存の結果を受け取れませんでした。')
    if (meanwhile !== undefined) {
      if (meanwhile === 'recreated') mock.workItemGeneration = { ...agentCostLimitGeneration, key: 'CORE-2' }
      mock.revision += 1
      mock.ownLimitMicroUsd = 80_000_000
      await page.clock.runFor(30_000)
    }
    await expect(costLimit).toContainText(shown)
    // Whatever limit is shown by now, no other save can start from it.
    await expect(input).toHaveCount(0)
    await expect(costLimit.getByRole('button')).toHaveText(['保存を確かめる', '確かめずに編集し直す'])
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()

    await expect(costLimit.getByRole('status')).toContainText(status)
    await expect(costLimit).toContainText(shown)
    // The recreated Work Item is not the one on display, so its limit is neither shown nor offered for editing.
    if (meanwhile === 'recreated') {
      await expect(costLimit).not.toContainText('$')
      await expect(input).toHaveCount(0)
    } else await expect(input).toHaveValue(meanwhile !== undefined ? '80' : removal ? '' : '60')
    await expect(costLimit.getByRole('button', { name: '保存を確かめる' })).toHaveCount(0)
    expect(mock.saves).toHaveLength(2)
    expect(mock.saves[0]?.key).toBeTruthy()
    expect(mock.saves[0]?.body).toEqual({
      expectedRevision: 1, expectedWorkItemGeneration: agentCostLimitGeneration, limitMicroUsd: removal ? null : 60_000_000,
    })
    expect(mock.saves[1]).toEqual(mock.saves[0])
  })

  test('Issue #935: 応答を失った保存の送り直しが競合で断られたら、最初の保存が後から適用されうることを知らせ、適用されれば読み直して示す', async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000, loseNextSave: 'before' })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await input.fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('alert')).toContainText('保存の結果を受け取れませんでした。')
    // Only the resend is refused; the reads that follow it answer.
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (route.request().method() === 'PUT') await route.fulfill({ status: 409, json: { code: 'conflict', message: 'The Agent settings changed.' } })
      else await route.fallback()
    })
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()

    await expect(costLimit.getByRole('alert').filter({ hasText: '最初に送った保存がこのあと適用されることがあります。' })).toBeVisible()
    await expect(costLimit).not.toContainText('保存できませんでした')
    await expect(costLimit.getByRole('button', { name: '保存を確かめる' })).toHaveCount(0)
    await expect(input).toHaveValue('50')

    // The first send commits only now, and the periodic read shows it.
    mock.revision = 2
    mock.ownLimitMicroUsd = 60_000_000
    await page.clock.runFor(30_000)
    await expect(costLimit).toContainText('上限 $60.00')
    await expect(input).toHaveValue('60')
  })

  test('Issue #935: 応答を失った保存の送り直しが断られ、アーカイブも分かったら、最初の保存が適用されうることを知らせ、復元後に読み直して示す', async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000, loseNextSave: 'before' })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await input.fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('alert')).toContainText('保存の結果を受け取れませんでした。')
    let archived = true
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (!archived) await route.fallback()
      else if (route.request().method() === 'PUT') await route.fulfill({ status: 409, json: { code: 'conflict', message: 'The Work Item changed during the save.' } })
      else await route.fulfill({ status: 404, json: { code: 'TeamNotFound', message: 'Team was not found.' } })
    })
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()

    await expect(costLimit.getByRole('alert').filter({ hasText: '最初に送った保存がすでに適用されているか、復元したあとに適用されることがあります。' })).toBeVisible()
    await expect(costLimit).not.toContainText('上限を保存できません')
    await expect(costLimit.getByRole('button', { name: '保存を確かめる' })).toHaveCount(0)
    await expect(input).toHaveValue('60')

    // The first send commits after the restore, and reading again shows it instead of saving over it.
    archived = false
    mock.revision = 2
    mock.ownLimitMicroUsd = 60_000_000
    const savesBeforeReload = mock.saves.length
    await costLimit.getByRole('button', { name: 'AI 費用の上限を再読み込み' }).click()
    await expect(costLimit).toContainText('上限 $60.00')
    await expect(costLimit.getByRole('button', { name: '上限を保存' })).toBeDisabled()
    expect(mock.saves).toHaveLength(savesBeforeReload)

    // The kept amount still belongs to the edit begun at revision 1, so its save cannot overwrite the first
    // send; the edit after that refusal starts from the limit read again.
    for (const { expectedRevision, role, message, value } of [
      { expectedRevision: 1, role: 'alert', message: '最新の値を読み込んだので、確かめてからもう一度保存してください。', value: '60' },
      { expectedRevision: 2, role: 'status', message: 'AI 費用の上限を保存しました。', value: '70' },
    ] as const) {
      await input.fill('70')
      await costLimit.getByRole('button', { name: '上限を保存' }).click()
      await expect(costLimit.getByRole(role)).toContainText(message)
      await expect(input).toHaveValue(value)
      expect(mock.saves.at(-1)?.body).toEqual({
        expectedRevision, expectedWorkItemGeneration: agentCostLimitGeneration, limitMicroUsd: 70_000_000,
      })
    }
    expect(mock.saves).toHaveLength(savesBeforeReload + 2)
  })

  test('Issue #935: 応答を失った保存の送り直しが断られ、表示の読み直しだけでアーカイブと分かっても、入力した額を残す', async ({ page }) => {
    await mockAgentCostLimit(page, { revision: 1, ownLimitMicroUsd: 50_000_000, loseNextSave: 'before' })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await input.fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('alert')).toContainText('保存の結果を受け取れませんでした。')
    // The archive commits after the read that looks for it, so only the reload of the display finds it.
    let reads = 0
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (route.request().method() === 'PUT') {
        await route.fulfill({ status: 409, json: { code: 'conflict', message: 'The Work Item changed during the save.' } })
        return
      }
      reads += 1
      if (reads === 1) await route.fallback()
      else await route.fulfill({ status: 404, json: { code: 'TeamNotFound', message: 'Team was not found.' } })
    })
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()

    await expect(costLimit.getByRole('alert').filter({ hasText: '最初に送った保存がすでに適用されているか、復元したあとに適用されることがあります。' })).toBeVisible()
    expect(reads).toBe(2)
    await expect(costLimit.getByRole('button', { name: '保存を確かめる' })).toHaveCount(0)
    await expect(input).toHaveValue('60')
  })

  test('Issue #935: 応答を失った保存は、Team の上限が外されたあとも確かめられる', async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { loseNextSave: 'after' })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    await costLimit.getByLabel('この Work Item だけの上限(USD)').fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('alert')).toContainText('保存の結果を受け取れませんでした。')
    delete mock.teamLimitMicroUsd
    await page.clock.runFor(30_000)
    await expect(costLimit).toContainText('Team は Work Item ごとの AI 費用の上限を設定していません。')
    await expect(costLimit.getByRole('button')).toHaveText(['保存を確かめる', '確かめずに編集し直す'])
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()

    await expect(costLimit.getByRole('status')).toHaveText('AI 費用の上限を保存しました。')
    await expect(costLimit.getByRole('button')).toHaveText(['Team の上限に戻す'])
    expect(mock.saves).toHaveLength(2)
    expect(mock.saves[1]).toEqual(mock.saves[0])
  })

  for (const { title, refusal, reason } of [
    { title: '権限がなく', refusal: { status: 403, json: { code: 'WorkItemAgentCostLimitForbidden', message: 'Forbidden.' } }, reason: '上限を変える権限がいまはないため、まだ確かめられません。' },
    { title: 'Work Item が見つからず', refusal: { status: 404, json: { code: 'not_found', message: 'Work Item was not found.' } }, reason: '削除されたか、見られなくなったため、まだ確かめられません。' },
    { title: 'アーカイブされていて', refusal: { status: 404, json: { code: 'TeamNotFound', message: 'Team was not found.' } }, reason: 'アーカイブされたため、まだ確かめられません。' },
    { title: '古い API に無効な内容として断られ', refusal: { status: 400, json: { code: 'validation_failed', message: 'expectedWorkItemGeneration is not supported.' } }, reason: 'サーバーがこの保存の内容を無効として断ったため、まだ確かめられません。' },
  ]) test(`Issue #935: 応答を失った保存は、${title}確かめられなくても持ち続け、断られなくなってから確かめられる`, async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { loseNextSave: 'after' })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const unknown = costLimit.getByRole('alert').filter({ hasText: '保存の結果を受け取れませんでした。' })
    await costLimit.getByLabel('この Work Item だけの上限(USD)').fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(unknown).toBeVisible()
    mock.refusal = refusal
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()

    await expect(unknown).toContainText(reason)
    await expect(costLimit.getByRole('button', { name: '確かめずに編集し直す' })).toBeEnabled()
    await expect(costLimit.getByRole('textbox')).toHaveCount(0)
    delete mock.refusal
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()

    await expect(costLimit.getByRole('status')).toHaveText('AI 費用の上限を保存しました。')
    await expect(costLimit.getByRole('alert')).toHaveCount(0)
    await expect(costLimit.getByLabel('この Work Item だけの上限(USD)')).toHaveValue('60')
    expect(mock.saves).toHaveLength(3)
    expect(mock.saves[1]).toEqual(mock.saves[0])
    expect(mock.saves[2]).toEqual(mock.saves[0])
  })

  test('Issue #935: 断られた理由を調べる読み取りが返らなくても、応答を失った保存を確かめ直すか捨てられる', async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { loseNextSave: 'after' })
    let stallNextRead = false
    let stalledReads = 0
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      if (route.request().method() === 'PUT') stallNextRead = mock.refusal !== undefined
      else if (stallNextRead) {
        // The first read after the refusal only looks for an archive. It never gets an answer.
        stallNextRead = false
        stalledReads += 1
        return
      }
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const unknown = costLimit.getByRole('alert').filter({ hasText: '保存の結果を受け取れませんでした。' })
    await costLimit.getByLabel('この Work Item だけの上限(USD)').fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(unknown).toBeVisible()
    mock.refusal = { status: 403, json: { code: 'WorkItemAgentCostLimitForbidden', message: 'Forbidden.' } }
    await costLimit.getByRole('button', { name: '保存を確かめる' }).click()
    await expect.poll(() => stalledReads).toBe(1)

    await expect(unknown).toContainText('上限を変える権限がいまはないため、まだ確かめられません。', { timeout: 10_000 })
    await expect(costLimit.getByRole('button', { name: '保存を確かめる' })).toBeEnabled()
    await costLimit.getByRole('button', { name: '確かめずに編集し直す' }).click()
    await expect(costLimit.getByLabel('この Work Item だけの上限(USD)')).toBeEditable()
  })

  test('Issue #935: 応答を失った保存を確かめずに編集し直すと、表示中の状態から新しい保存を送る', async ({ page }) => {
    const mock = await mockAgentCostLimit(page, { loseNextSave: 'before' })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await input.fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('alert')).toContainText('保存の結果を受け取れませんでした。')
    // The save never arrived, and another manager set a limit since.
    mock.revision = 1
    mock.ownLimitMicroUsd = 80_000_000
    await page.clock.runFor(30_000)
    await expect(costLimit).toContainText('上限 $80.00')
    await costLimit.getByRole('button', { name: '確かめずに編集し直す' }).click()

    await expect(costLimit.getByRole('alert')).toHaveCount(0)
    await expect(input).toHaveValue('80')
    expect(mock.saves).toHaveLength(1)
    await input.fill('60')
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('status')).toHaveText('AI 費用の上限を保存しました。')
    await expect(costLimit).toContainText('上限 $60.00')
    expect(mock.saves).toHaveLength(2)
    expect(mock.saves[1]?.key).not.toBe(mock.saves[0]?.key)
    expect(mock.saves[1]?.body).toEqual({ expectedRevision: 1, expectedWorkItemGeneration: agentCostLimitGeneration, limitMicroUsd: 60_000_000 })
  })

  // The save finds the archive itself, or the archive commits after the save was validated and refuses its
  // commit as a conflict, which only a read made to explain it names. The display is read again after both,
  // and its failure stops the periodic reads.
  for (const refusedSave of [
    { title: '404', status: 404, json: { code: 'TeamNotFound', message: 'Team was not found.' }, failedReads: 1 },
    { title: '保存中のアーカイブによる 409', status: 409, json: { code: 'conflict', message: 'The Work Item changed during the save.' }, failedReads: 2 },
  ]) test(`Issue #935: アーカイブで保存を断られ（${refusedSave.title}）、読み直しも失敗しても、入力を残して再読み込みを勧めず、復元後に保存できる`, async ({ page }) => {
    const amounts = { teamLimitMicroUsd: 20_000_000, effectiveLimitMicroUsd: 20_000_000, spentMicroUsd: 18_750_000, spentIsLowerBound: false }
    let archived = false
    let failedReads = 0
    let saved = false
    await page.route(/.*\/api\/teams\/[^/]+\/work-items\/[^/]+\/agent-cost-limit$/, async (route) => {
      const [, workItemId = ''] = /\/work-items\/([^/]+)\/agent-cost-limit$/u.exec(new URL(route.request().url()).pathname) ?? []
      const saving = route.request().method() === 'PUT'
      if (archived) {
        if (saving) {
          await route.fulfill({ status: refusedSave.status, json: refusedSave.json })
          return
        }
        failedReads += 1
        await route.fulfill({ status: 404, json: { code: 'TeamNotFound', message: 'Team was not found.' } })
        return
      }
      saved ||= saving
      await route.fulfill({
        json: {
          workItemId: decodeURIComponent(workItemId),
          workItemGeneration: agentCostLimitGeneration,
          revision: saved ? 1 : 0,
          limited: false,
          hasLimit: true,
          canManage: true,
          amounts: saved ? { ...amounts, workItemLimitMicroUsd: 70_000_000, effectiveLimitMicroUsd: 70_000_000 } : amounts,
        },
      })
    })
    await page.clock.install()
    await page.goto('/teams/core-team/issues?issueId=wireframe')

    const costLimit = page.getByTestId('work-item-agent-cost-limit')
    const input = costLimit.getByLabel('この Work Item だけの上限(USD)')
    await expect(costLimit).toContainText('費用 $18.75 / 上限 $20.00')
    await input.fill('60')
    archived = true
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    const refusal = costLimit.getByRole('alert')
    await expect(refusal).toContainText('アーカイブされたため、上限を保存できません。')
    await expect(input).toHaveValue('60')

    await page.clock.runFor(30_000)
    await expect.poll(() => failedReads).toBe(refusedSave.failedReads)
    await expect(refusal).toHaveCount(1)
    await expect(refusal).toContainText('アーカイブから復元すると、また保存できます。')
    await expect(costLimit.getByRole('button', { name: 'AI 費用の上限を再読み込み' })).toHaveCount(0)

    // The refusal does not depend on the amount, so typing another one keeps the guidance.
    await input.fill('70')
    await expect(refusal).toContainText('アーカイブから復元すると、また保存できます。')
    archived = false
    await costLimit.getByRole('button', { name: '上限を保存' }).click()
    await expect(costLimit.getByRole('status')).toHaveText('AI 費用の上限を保存しました。')
    await expect(costLimit.getByRole('alert')).toHaveCount(0)
    await expect(input).toHaveValue('70')
  })

  test('Team Issue の未知 detail query はコメント下書きを確かめてから見つからない表示にする', async ({ page }) => {
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await expect(body).toBeVisible()
    await body.fill('未知 detail query の前に確かめるコメント下書き')

    const historyState = await page.evaluate(() => window.history.state)
    /** Moves the history to a Work Item the Team does not have, as a pasted or stale link would. */
    const openUnknownWorkItem = () => page.evaluate(({ state }) => {
      window.history.pushState({
        ...state,
        idx: (typeof state?.idx === 'number' ? state.idx : 0) + 1,
        key: 'unknown-team-detail-owner',
      }, '', '/teams/core-team/issues?issueId=unknown-detail')
      window.dispatchEvent(new PopStateEvent('popstate'))
    }, { state: historyState })

    // Another Work Item is never shown in its place, so leaving the draft asks first.
    const keptDraft = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('コメント')
        await dialog.dismiss()
        resolve()
      })
    })
    await Promise.all([openUnknownWorkItem(), keptDraft])
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(body).toHaveValue('未知 detail query の前に確かめるコメント下書き')

    const leftDraft = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([openUnknownWorkItem(), leftDraft])
    await expect(page).toHaveURL(/issueId=unknown-detail/)
    await expect(page.getByText('この Work Item は見つからないか、表示する権限がありません。')).toBeVisible()

    await page.getByTestId('work-item-page-back').click()
    await expect(page).toHaveURL(/\/teams\/core-team\/issues$/)
    await expect(page.getByTestId('issue-row-seo-research')).toBeVisible()
  })

  test('Activityを除去する種別変更はコメント下書きを確認後まで保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamWorkItemConfigurations: { 'core-team': activityOptionalTypeConfiguration },
    })
    let previewRequests = 0
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/work-item-type-preview$/u, async (route) => {
      previewRequests += 1
      const requestBody = route.request().postDataJSON()
      const targetWorkItemTypeId = typeof requestBody === 'object' &&
        requestBody !== null &&
        'targetWorkItemTypeId' in requestBody &&
        typeof requestBody.targetWorkItemTypeId === 'string'
        ? requestBody.targetWorkItemTypeId
        : ''
      await route.fulfill({
        json: {
          approvalCompletionTransitionConflict: false,
          currentWorkflowStatusId: 'active',
          currentWorkItemTypeId: 'default',
          expectedRevision: 1,
          lostCustomFieldIds: [],
          missingRequiredCustomFieldDefinitions: [],
          missingRequiredCustomFieldIds: [],
          requiresResolution: false,
          targetInitialWorkflowStatusId: 'todo',
          targetWorkItemTypeId,
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const detailPane = page.getByTestId('task-detail-pane')
    const commentBody = page.locator('textarea[name="body"]')
    const typeSelect = detailPane.getByRole('combobox', { name: 'Work Item Type' })
    await commentBody.fill('種別変更確認まで保持するコメント')
    let unexpectedDialogCount = 0
    /** Records an unexpected discard confirmation while selecting an Activity-preserving type. */
    const unexpectedDialogHandler = async (dialog: Dialog) => {
      unexpectedDialogCount += 1
      await dialog.dismiss()
    }
    page.on('dialog', unexpectedDialogHandler)

    await typeSelect.selectOption('activity-brief')
    await expect(typeSelect).toHaveValue('activity-brief')
    await expect(commentBody).toHaveValue('種別変更確認まで保持するコメント')
    expect(previewRequests).toBe(1)
    expect(unexpectedDialogCount).toBe(0)
    page.off('dialog', unexpectedDialogHandler)

    const declinedDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメント')
      await dialog.dismiss()
    })
    await Promise.all([typeSelect.selectOption('brief'), declinedDialog])
    await expect(typeSelect).toHaveValue('activity-brief')
    await expect(commentBody).toHaveValue('種別変更確認まで保持するコメント')
    expect(previewRequests).toBe(1)

    const acceptedDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメント')
      await dialog.accept()
    })
    await Promise.all([typeSelect.selectOption('brief'), acceptedDialog])
    await expect(typeSelect).toHaveValue('brief')
    await expect.poll(() => previewRequests).toBe(2)
    await expect(commentBody).toHaveCount(0)
    page.on('dialog', unexpectedDialogHandler)

    await typeSelect.selectOption('default')
    await expect(typeSelect).toHaveValue('default')
    await expect.poll(() => previewRequests).toBe(2)
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')
    await page.getByLabel('メインサイドバー').getByRole('button', {
      name: 'ブランド刷新',
      exact: true,
    }).click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
    expect(unexpectedDialogCount).toBe(0)
    page.off('dialog', unexpectedDialogHandler)
  })

  test('作成とコメントの下書きを同時に離れると一度だけまとめて確認する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('作成と同時に保持するコメント下書き')
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const createForm = page.getByTestId('create-task-form')
    const createTitle = createForm.locator('input[name="title"]')
    await createTitle.fill('同時に保持する作成下書き')

    const firstDialogPromise = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('タスク')
        expect(dialog.message()).toContain('コメント')
        await dialog.dismiss()
        resolve()
      })
    })
    await Promise.all([
      page.getByLabel('メインサイドバー').getByRole('button', {
        name: 'ブランド刷新',
        exact: true,
      }).click(),
      firstDialogPromise,
    ])
    await expect(page).toHaveURL(/\/projects\/refero\/plan\?teamId=core-team&issueId=wireframe/)
    await expect(createTitle).toHaveValue('同時に保持する作成下書き')
    await expect(commentBody).toHaveValue('作成と同時に保持するコメント下書き')

    const secondDialogPromise = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([
      page.getByLabel('メインサイドバー').getByRole('button', {
        name: 'ブランド刷新',
        exact: true,
      }).click(),
      secondDialogPromise,
    ])
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
  })

  test('Issue #340 #873: 概要タブで憲章を保存し、ふりかえりを確かめてからプロジェクトを終結できる', async ({ page }) => {
    let charterState = {
      teamId: 'core-team',
      projectId: 'refero',
      lifecycleState: 'active',
      charter: { tags: [] as string[], repositoryUrls: [] as string[] } as Record<string, unknown>,
      revision: 0,
    }
    const charterUpdates: unknown[] = []
    const lifecycleTransitions: unknown[] = []
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      expect(route.request().headers().authorization).toBe('Bearer test-access-token')
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON() as {
          expectedRevision: number
          charter: { code?: string; purpose?: string }
        }
        charterUpdates.push(body)
        charterState = {
          ...charterState,
          charter: { code: body.charter.code?.toUpperCase(), purpose: body.charter.purpose, tags: [], repositoryUrls: [] },
          revision: body.expectedRevision + 1,
        }
      }
      await route.fulfill({ json: charterState })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/lifecycle$/, async (route) => {
      expect(route.request().method()).toBe('POST')
      const body = route.request().postDataJSON() as { expectedRevision: number; state: string }
      lifecycleTransitions.push(body)
      charterState = { ...charterState, lifecycleState: body.state, revision: body.expectedRevision + 1 }
      await route.fulfill({ json: charterState })
    })

    await page.goto('/projects/refero/overview?teamId=core-team')
    const panel = page.getByTestId('project-charter-panel')
    await expect(panel).toContainText('プロジェクト憲章')

    await page.getByTestId('project-charter-code').fill('ops-1')
    await page.getByTestId('project-charter-purpose').fill('問い合わせ対応を一元化する')
    await expect(page.getByTestId('project-charter-owner').locator('option', { hasText: '佐藤 花子' }))
      .toHaveCount(1)
    await expect(page.getByTestId('project-charter-purpose')).toHaveValue('問い合わせ対応を一元化する')
    await page.getByTestId('project-lifecycle-on-hold').click()
    await expect(page.getByTestId('project-charter-lifecycle')).toHaveText('保留')
    await expect(page.getByTestId('project-charter-code')).toHaveValue('ops-1')
    await expect(page.getByTestId('project-charter-stale-draft')).toHaveCount(0)
    await page.getByTestId('project-charter-save').click()
    await expect(page.getByTestId('project-charter-message')).toContainText('憲章を保存しました')
    expect(charterUpdates).toEqual([{
      expectedRevision: 1,
      charter: { code: 'ops-1', purpose: '問い合わせ対応を一元化する', tags: [], repositoryUrls: [] },
    }])
    await expect(page.getByTestId('project-charter-code')).toHaveValue('OPS-1')

    // Closing goes through the closure screen, where the retrospective is checked first (ADR 0130).
    let retrospective: Record<string, unknown> | null = null
    const retrospectiveSaves: unknown[] = []
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      if (route.request().method() === 'PUT') {
        const body = readMockRetrospectiveSave(route.request().postDataJSON())
        retrospectiveSaves.push(body)
        retrospective = {
          teamId: 'core-team',
          projectId: 'refero',
          status: body.retrospective.confirmed ? 'confirmed' : 'draft',
          summary: body.retrospective.summary,
          lessons: body.retrospective.lessons.map((lesson) => ({ ...lesson, evidence: [] })),
          // The server stores every row it was sent, with the Work Item title copied in.
          unfinishedWorkItems: body.retrospective.unfinishedWorkItems.map((item) => ({ ...item, title: 'Work Item' })),
          revision: body.expectedRevision + 1,
          updatedAt: '2026-12-03T00:00:00.000Z',
          ...(body.retrospective.confirmed
            ? { confirmedAt: '2026-12-03T00:00:00.000Z', confirmedBy: { userId: 'demo@example.com', displayName: 'Demo User' } }
            : {}),
        }
      }
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective, viewer: { canEdit: true } } })
    })
    await page.getByTestId('project-lifecycle-closed').click()
    await expect(page).toHaveURL(/\/projects\/refero\/closure\?teamId=core-team$/u)
    const closure = page.getByTestId('project-closure')
    await expect(closure).toContainText('終結とふりかえり')
    await expect(page.getByTestId('project-closure-unreviewed-note')).toBeVisible()
    await page.getByTestId('project-closure-add-change').click()
    await page.getByTestId('project-closure-lesson').locator('textarea').fill('窓口の洗い出しを最初の週に終える')
    await page.getByTestId('project-closure-summary-input').fill('窓口を 1 つにまとめた')
    // Unsaved edits hold the close until they are saved.
    await expect(page.getByTestId('project-closure-close')).toBeDisabled()
    await page.getByTestId('project-closure-confirm').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('確認済みにしました。')
    await expect(page.getByTestId('project-closure-status')).toContainText('Demo User')
    expect(retrospectiveSaves).toEqual([expect.objectContaining({
      expectedRevision: 0,
      retrospective: expect.objectContaining({
        summary: '窓口を 1 つにまとめた',
        lessons: [{ kind: 'change', text: '窓口の洗い出しを最初の週に終える', evidence: [] }],
        confirmed: true,
      }),
    })])
    expect(lifecycleTransitions).toEqual([{ expectedRevision: 0, state: 'on-hold' }])
    // Closing asks once more; cancelling sends nothing.
    await page.getByTestId('project-closure-close').click()
    await expect(page.getByTestId('project-closure-close-confirmation')).toContainText('プロジェクトを終結しますか？')
    // The confirmation takes the focus, and cancelling gives it back to the button that opened it.
    await expect(page.getByTestId('project-closure-close-cancel')).toBeFocused()
    await page.getByTestId('project-closure-close-cancel').click()
    await expect(page.getByTestId('project-closure-close-confirmation')).toHaveCount(0)
    await expect(page.getByTestId('project-closure-close')).toBeFocused()
    expect(lifecycleTransitions).toEqual([{ expectedRevision: 0, state: 'on-hold' }])
    await page.getByTestId('project-closure-close').click()
    await page.getByTestId('project-closure-close-confirm').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('プロジェクトを終結しました。')
    expect(lifecycleTransitions).toEqual([
      { expectedRevision: 0, state: 'on-hold' },
      { expectedRevision: 2, state: 'closed' },
    ])
    // Tags edited after closing save against the charter revision the close produced.
    await page.getByTestId('project-closure-tags').fill('問い合わせ')
    await page.getByTestId('project-closure-save-draft').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('下書きを保存しました。')
    expect(charterUpdates[1]).toEqual(expect.objectContaining({
      expectedRevision: 3,
      charter: expect.objectContaining({ tags: ['問い合わせ'] }),
    }))
  })

  test('Issue #873: Work Item を読めない manager にも終結画面と再読み込みを出す', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      await route.fulfill({
        json: { teamId: 'core-team', projectId: 'refero', lifecycleState: 'active', charter: { tags: [], repositoryUrls: [] }, revision: 1 },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective: null, viewer: { canEdit: true } } })
    })
    // The caller manages the Project but may not read its Work Items, from the first read on.
    await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } })
    })

    await page.goto('/projects/refero/closure?teamId=core-team')
    await expect(page.getByTestId('project-closure')).toBeVisible()
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toBeVisible()
    await expect(page.getByTestId('project-closure-unfinished-item')).toHaveCount(0)
    // Reading again after another refusal keeps the form on screen.
    await page.getByTestId('project-closure-add-change').click()
    const reread = page.waitForResponse((response) => /\/api\/projects\/refero\/issues(?:\?.*)?$/u.test(response.url())
      && response.request().method() === 'GET')
    await page.getByTestId('project-closure-work-items-reload').click()
    expect((await reread).status()).toBe(403)
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toBeVisible()
    await expect(page.getByTestId('project-closure-lesson')).toHaveCount(1)
  })

  test('Issue #873: 終結画面の読み込みで session が切れていたらログインへ移る', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      await route.fulfill({
        json: { teamId: 'core-team', projectId: 'refero', lifecycleState: 'active', charter: { tags: [], repositoryUrls: [] }, revision: 1 },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective: null, viewer: { canEdit: true } } })
    })
    // The Work Items read finds the session expired. The screen withholds the list, and the
    // session guard still sees the 401 and asks the caller to sign in again.
    await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 401, json: { code: 'Unauthorized', message: 'Unauthorized' } })
    })

    await page.goto('/projects/refero/closure?teamId=core-team')
    await expect(page).toHaveURL(/\/login\?returnTo=/u)
  })

  test('Issue #873: 終結画面でタグや ふりかえりの競合のあとに最新の内容を読み込み、入力を残したまま保存し直す', async ({ page }) => {
    let charterState: {
      teamId: string
      projectId: string
      lifecycleState: string
      charter: { tags: string[]; repositoryUrls: string[] }
      revision: number
    } = {
      teamId: 'core-team',
      projectId: 'refero',
      lifecycleState: 'active',
      charter: { tags: [], repositoryUrls: [] },
      revision: 1,
    }
    const charterUpdates: { expectedRevision: number; charter: { tags: string[] } }[] = []
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      if (route.request().method() === 'PUT') {
        const body = readMockCharterTagsUpdate(route.request().postDataJSON())
        charterUpdates.push(body)
        if (body.expectedRevision !== charterState.revision) {
          await route.fulfill({ status: 409, json: { error: 'Conflict', message: 'The charter changed.' } })
          return
        }
        charterState = { ...charterState, charter: { ...charterState.charter, tags: body.charter.tags }, revision: charterState.revision + 1 }
      }
      await route.fulfill({ json: charterState })
    })
    let retrospective: Record<string, unknown> | null = null
    const retrospectiveSaves: SaveProjectRetrospectiveRequest[] = []
    let retrospectiveRead: 'ok' | 'refused' | 'unavailable' = 'ok'
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      if (retrospectiveRead === 'refused') {
        await route.fulfill({ status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } })
        return
      }
      if (retrospectiveRead === 'unavailable') {
        await route.fulfill({ status: 503, json: { error: 'ServiceUnavailable', message: 'Try again.' } })
        return
      }
      if (route.request().method() === 'PUT') {
        const body = readMockRetrospectiveSave(route.request().postDataJSON())
        retrospectiveSaves.push(body)
        const revision = typeof retrospective?.revision === 'number' ? retrospective.revision : 0
        if (body.expectedRevision !== revision) {
          await route.fulfill({ status: 409, json: { error: 'Conflict', message: 'The retrospective changed.' } })
          return
        }
        retrospective = {
          teamId: 'core-team',
          projectId: 'refero',
          status: 'draft',
          summary: body.retrospective.summary,
          lessons: [],
          // The server stores every row it was sent, with the Work Item title copied in.
          unfinishedWorkItems: body.retrospective.unfinishedWorkItems.map((item) => ({ ...item, title: 'Work Item' })),
          revision: revision + 1,
          updatedAt: '2026-12-05T00:00:00.000Z',
        }
      }
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective, viewer: { canEdit: true } } })
    })

    await page.goto('/projects/refero/closure?teamId=core-team')
    await expect(page.getByTestId('project-closure')).toBeVisible()
    await page.getByTestId('project-closure-summary-input').fill('窓口を 1 つにまとめた')
    await page.getByTestId('project-closure-tags').fill('問い合わせ')
    // Another manager changes the tags after this screen read them.
    charterState = { ...charterState, charter: { ...charterState.charter, tags: ['サポート'] }, revision: 2 }
    await page.getByTestId('project-closure-save-draft').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('タグは別の人が先に変更したため保存できませんでした')
    expect(retrospectiveSaves).toHaveLength(1)

    await page.getByTestId('project-closure-load-latest').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('タグ「サポート」')
    await expect(page.getByTestId('project-closure-tags')).toHaveValue('問い合わせ')
    await page.getByTestId('project-closure-save-draft').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('下書きを保存しました。')
    // Only the tags are sent again, on the latest charter revision; the retrospective stays as saved.
    expect(retrospectiveSaves).toHaveLength(1)
    expect(charterUpdates.map((update) => [update.expectedRevision, update.charter.tags])).toEqual([[1, ['問い合わせ']], [2, ['問い合わせ']]])

    // Another manager saves the retrospective first, with a decision on a row this form does not
    // have; the screen loads it and saves on top of it without dropping that decision.
    const otherRow = { workItemId: 'other-row', title: '別の人が決めた仕事', disposition: 'cancelled' }
    const earlierRows: unknown[] = Array.isArray(retrospective?.unfinishedWorkItems) ? retrospective.unfinishedWorkItems : []
    retrospective = { ...retrospective, summary: '別の人のまとめ', unfinishedWorkItems: [...earlierRows, otherRow], revision: 2 }
    await page.getByTestId('project-closure-summary-input').fill('窓口を 1 つにまとめ、FAQ を作った')
    await page.getByTestId('project-closure-save-draft').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('最新の内容を読み込んでから')
    // A failed read is not shown as the latest revision.
    retrospectiveRead = 'unavailable'
    await page.getByTestId('project-closure-load-latest').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('最新の内容を読み込めませんでした。')
    await expect(page.getByTestId('project-closure-latest')).toHaveCount(0)
    retrospectiveRead = 'ok'
    await page.getByTestId('project-closure-load-latest').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('ふりかえりの版 2')
    // The latest saved content is shown next to the form, which keeps what was typed.
    await expect(page.getByTestId('project-closure-latest-summary')).toHaveText('別の人のまとめ')
    // Each row shows its own saved decision, including the row the other manager added.
    await expect(page.getByTestId('project-closure-latest-unfinished').getByRole('listitem').filter({ hasText: otherRow.title }))
      .toHaveText(`${otherRow.title}: やめる`)
    await expect(page.getByTestId('project-closure-latest-unfinished')).toContainText('このまま残す')
    await expect(page.getByTestId('project-closure-summary-input')).toHaveValue('窓口を 1 つにまとめ、FAQ を作った')
    await page.getByTestId('project-closure-save-draft').click()
    await expect(page.getByTestId('project-closure-message')).toContainText('下書きを保存しました。')
    expect(retrospectiveSaves.map((save) => [save.expectedRevision, save.retrospective.summary])).toEqual([
      [0, '窓口を 1 つにまとめた'],
      [1, '窓口を 1 つにまとめ、FAQ を作った'],
      [2, '窓口を 1 つにまとめ、FAQ を作った'],
    ])
    expect(retrospectiveSaves[2]?.retrospective.unfinishedWorkItems).toContainEqual({ workItemId: 'other-row', disposition: 'cancelled' })
    await expect(page.getByTestId('project-closure-latest')).toHaveCount(0)

    // A later read that is refused replaces the retrospective read earlier.
    retrospectiveRead = 'refused'
    // SWR skips a reconnect revalidation within 2 s of the last one.
    await page.waitForTimeout(2_100)
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await expect(page.getByTestId('project-closure-denied')).toBeVisible()
    await expect(page.getByTestId('project-closure')).toHaveCount(0)
    // A transient failure after the refusal keeps the refusal instead of the earlier read.
    retrospectiveRead = 'unavailable'
    const failedAfterRefusal = page.waitForResponse((response) => response.url().endsWith('/retrospective') && response.status() === 503)
    await page.getByTestId('project-closure-denied-reload').click()
    await failedAfterRefusal
    await expect(page.getByTestId('project-closure-denied')).toBeVisible()
    await expect(page.getByTestId('project-closure')).toHaveCount(0)
    // Leaving and coming back in the same app does not show the earlier read while reads fail.
    await page.evaluate(() => {
      window.history.pushState({}, '', '/projects/refero/overview?teamId=core-team')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(page).toHaveURL(/\/projects\/refero\/overview/u)
    // SWR skips a read within two seconds of the last one.
    await page.waitForTimeout(2_100)
    const failedOnReturn = page.waitForResponse((response) => response.url().endsWith('/retrospective') && response.status() === 503)
    await page.goBack()
    await failedOnReturn
    await expect(page.getByTestId('project-closure')).toHaveCount(0)
    // Once a read succeeds the screen comes back.
    retrospectiveRead = 'ok'
    await page.getByRole('button', { name: '再読み込み' }).first().click()
    await expect(page.getByTestId('project-closure')).toBeVisible()
    await expect(page.getByTestId('project-closure-denied')).toHaveCount(0)
  })

  test('Issue #873: 保存前に処置を選んだ行が Work Item を読めなくなって隠れても、終結は保存を待つ', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      await route.fulfill({
        json: { teamId: 'core-team', projectId: 'refero', lifecycleState: 'active', charter: { tags: [], repositoryUrls: [] }, revision: 1 },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective: null, viewer: { canEdit: true } } })
    })
    let refused = false
    await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/, async (route) => {
      if (!refused || route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } })
    })

    await page.goto('/projects/refero/closure?teamId=core-team')
    const rows = page.getByTestId('project-closure-unfinished-item')
    await expect.poll(() => rows.count()).toBeGreaterThan(0)
    // Rows listed from the Work Items and left open do not hold the close.
    await expect(page.getByTestId('project-closure-close')).toBeEnabled()
    await rows.first().locator('select').first().selectOption('cancelled')
    await expect(page.getByTestId('project-closure-close')).toBeDisabled()

    refused = true
    const refusedRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/projects/refero/issues'
      && response.status() === 403)
    // SWR skips a reconnect read within two seconds of the last one.
    await page.waitForTimeout(2_100)
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await refusedRead
    await expect(rows).toHaveCount(0)
    // The decision on the hidden row is not saved yet, so closing still waits until it is discarded.
    await expect(page.getByTestId('project-closure-close')).toBeDisabled()
    await expect(page.getByTestId('project-closure-hidden-decision')).toBeVisible()
    await page.getByTestId('project-closure-discard-hidden').click()
    await expect(page.getByTestId('project-closure-hidden-decision')).toHaveCount(0)
    await expect(page.getByTestId('project-closure-close')).toBeEnabled()
  })

  for (const log of ['raid-log', 'decision-log'] as const) {
    test(`Issue #873: 終結画面で ${log} を読めなくなったら次に読めるまで根拠と下書きに使わず、一時的な失敗では前の記録を残す`, async ({ page }) => {
      await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
        await route.fulfill({
          json: { teamId: 'core-team', projectId: 'refero', lifecycleState: 'active', charter: { tags: [], repositoryUrls: [] }, revision: 1 },
        })
      })
      await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
        await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective: null, viewer: { canEdit: true } } })
      })
      const logs = {
        'raid-log': [{
          id: 'risk-vendor',
          kind: 'risk',
          title: 'ベンダー納期の遅れ',
          probability: 4,
          impact: 5,
          status: 'open',
          revision: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
          updatedAt: '2026-06-01T00:00:00.000Z',
        }],
        'decision-log': [{
          id: 'decision-weekly',
          title: '毎週リリースする',
          content: '週に 1 回出す',
          status: 'active',
          decidedAt: '2026-11-03T00:00:00.000Z',
          origin: 'project',
          recordedByMemberId: 'pm@example.com',
          revision: 1,
          createdAt: '2026-11-03T00:00:00.000Z',
          updatedAt: '2026-11-03T00:00:00.000Z',
        }],
      }
      const label = log === 'raid-log' ? 'ベンダー納期の遅れ' : '毎週リリースする'
      const otherLabel = log === 'raid-log' ? '毎週リリースする' : 'ベンダー納期の遅れ'
      let read: 'ok' | 'refused' | 'unavailable' = 'ok'
      const logPath = `/api/teams/core-team/projects/refero/${log}`
      // Both logs hold one record; the one under test fails as `read` says.
      await page.route((url) => /^\/api\/teams\/core-team\/projects\/refero\/(?:raid|decision)-log$/u.test(url.pathname), async (route) => {
        const pathname = new URL(route.request().url()).pathname
        const failure = pathname === logPath ? read : 'ok'
        const entries = pathname.endsWith('/raid-log') ? logs['raid-log'] : logs['decision-log']
        await route.fulfill(failure === 'ok'
          ? { json: { teamId: 'core-team', projectId: 'refero', entries, viewer: { canEdit: true } } }
          : failure === 'refused'
            ? { status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } }
            : { status: 503, json: { error: 'ServiceUnavailable', message: 'Try again.' } })
      })
      /**
       * Waits for the next read of the log to answer with the status.
       *
       * @param status - Expected status.
       * @returns The response promise.
       */
      const nextRead = (status: number) => page.waitForResponse((response) => new URL(response.url()).pathname === logPath
        && response.request().method() === 'GET' && response.status() === status)

      await page.goto('/projects/refero/closure?teamId=core-team')
      const draft = page.getByTestId('project-closure-draft')
      await expect(draft).toBeEnabled()
      // A lesson offers both logs' records as evidence.
      await page.getByTestId('project-closure-add-change').click()
      const evidence = page.getByTestId('project-closure-lesson').getByRole('combobox', { name: '根拠を追加' })
      await expect(evidence).toContainText(label)
      await expect(evidence).toContainText(otherLabel)

      // A transient failure before any refusal keeps the log read earlier.
      read = 'unavailable'
      const unavailable = nextRead(503)
      // SWR skips a reconnect read within two seconds of the last one.
      await page.waitForTimeout(2_100)
      await page.context().setOffline(true)
      await page.context().setOffline(false)
      await unavailable
      await expect(page.getByTestId('project-closure-records-reload')).toBeVisible()
      await expect(draft).toBeEnabled()
      await expect(evidence).toContainText(label)

      // A refusal withholds the log, and a transient failure after it does not bring it back.
      read = 'refused'
      const refusedRead = nextRead(403)
      await page.getByTestId('project-closure-records-reload').click()
      await refusedRead
      await expect(draft).toBeDisabled()
      await expect(evidence).not.toContainText(label)
      await expect(evidence).toContainText(otherLabel)
      read = 'unavailable'
      const unavailableAfter = nextRead(503)
      await page.getByTestId('project-closure-records-reload').click()
      await unavailableAfter
      await expect(draft).toBeDisabled()
      await expect(evidence).not.toContainText(label)

      // Leaving and coming back in the same app does not offer the earlier read while reads fail.
      await page.evaluate(() => {
        window.history.pushState({}, '', '/projects/refero/overview?teamId=core-team')
        window.dispatchEvent(new PopStateEvent('popstate'))
      })
      await expect(page).toHaveURL(/\/projects\/refero\/overview/u)
      // The closure screen is gone, so its unsaved lesson is gone too.
      await expect(page.getByTestId('project-closure')).toHaveCount(0)
      await page.goBack()
      await expect(page.getByTestId('project-closure')).toBeVisible()
      // Reads still fail (the overview may read the risk log too), so the earlier read stays withheld.
      await expect(draft).toBeDisabled()
      await expect(page.getByTestId('project-closure-lesson')).toHaveCount(0)
      await page.getByTestId('project-closure-add-change').click()
      await expect(evidence).toContainText(otherLabel)
      await expect(evidence).not.toContainText(label)

      // A successful read brings the log back.
      read = 'ok'
      const okRead = nextRead(200)
      await page.getByTestId('project-closure-records-reload').click()
      await okRead
      await expect(draft).toBeEnabled()
      await expect(evidence).toContainText(label)
      await expect(page.getByTestId('project-closure-records-reload')).toHaveCount(0)
    })
  }

  test('Issue #873: 概要で risk ログを読めなくなったあとに終結画面を開くと、一時的な失敗でも前の記録を根拠に出さない', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      await route.fulfill({
        json: { teamId: 'core-team', projectId: 'refero', lifecycleState: 'active', charter: { tags: [], repositoryUrls: [] }, revision: 1 },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective: null, viewer: { canEdit: true } } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [], viewer: { canEdit: true } } })
    })
    let read: 'ok' | 'refused' | 'unavailable' = 'ok'
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill(read === 'ok'
        ? {
          json: {
            teamId: 'core-team',
            projectId: 'refero',
            entries: [{
              id: 'risk-vendor',
              kind: 'risk',
              title: 'ベンダー納期の遅れ',
              probability: 4,
              impact: 5,
              status: 'open',
              revision: 1,
              createdAt: '2026-06-01T00:00:00.000Z',
              updatedAt: '2026-06-01T00:00:00.000Z',
            }],
            viewer: { canEdit: true },
          },
        }
        : read === 'refused'
          ? { status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } }
          : { status: 503, json: { error: 'ServiceUnavailable', message: 'Try again.' } })
    })
    /**
     * Waits for the next read of the risk log to answer with the status.
     *
     * @param status - Expected status.
     * @returns The response promise.
     */
    const nextRead = (status: number) => page.waitForResponse((response) => new URL(response.url()).pathname === '/api/teams/core-team/projects/refero/raid-log'
      && response.request().method() === 'GET' && response.status() === status)

    /**
     * Moves to another screen of the app without reloading it, so the SWR cache stays.
     *
     * @param path - Path to open.
     */
    const openInApp = async (path: string) => {
      await page.evaluate((target) => {
        window.history.pushState({}, '', target)
        window.dispatchEvent(new PopStateEvent('popstate'))
      }, path)
    }

    // The closure screen reads the risk log first.
    const firstRead = nextRead(200)
    await page.goto('/projects/refero/closure?teamId=core-team')
    await firstRead
    await expect(page.getByTestId('project-closure-draft')).toBeEnabled()

    // The overview reads it again and is refused; it keeps the earlier read in the cache.
    read = 'refused'
    const refusedRead = nextRead(403)
    // SWR skips a read within two seconds of the last one of the same key.
    await page.waitForTimeout(2_100)
    await openInApp('/projects/refero/overview?teamId=core-team')
    await refusedRead
    await expect(page.getByTestId('project-closure')).toHaveCount(0)

    // The closure screen opened again finds the refusal in the cache, then its own read fails for
    // a while.
    await openInApp('/projects/refero/closure?teamId=core-team')
    await expect(page.getByTestId('project-closure')).toBeVisible()
    await expect(page.getByTestId('project-closure-records-reload')).toBeVisible()
    read = 'unavailable'
    const unavailable = nextRead(503)
    // SWR skips a read within two seconds of the last one of the same key.
    await page.waitForTimeout(2_100)
    await page.getByTestId('project-closure-records-reload').click()
    await unavailable
    await expect(page.getByTestId('project-closure-records-reload')).toBeVisible()
    await expect(page.getByTestId('project-closure-draft')).toBeDisabled()
    await page.getByTestId('project-closure-add-change').click()
    const evidence = page.getByTestId('project-closure-lesson').getByRole('combobox', { name: '根拠を追加' })
    await expect(evidence).not.toContainText('ベンダー納期の遅れ')

    // A successful read brings the log back.
    read = 'ok'
    const okRead = nextRead(200)
    await page.getByTestId('project-closure-records-reload').click()
    await okRead
    await expect(page.getByTestId('project-closure-draft')).toBeEnabled()
    await expect(evidence).toContainText('ベンダー納期の遅れ')
  })

  test('Issue #873: 概要で risk ログを読めなかったあとでも、読めるようになっていれば終結画面はそのまま記録を出す', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      await route.fulfill({
        json: { teamId: 'core-team', projectId: 'refero', lifecycleState: 'active', charter: { tags: [], repositoryUrls: [] }, revision: 1 },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', retrospective: null, viewer: { canEdit: true } } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/decision-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [], viewer: { canEdit: true } } })
    })
    let refused = true
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill(refused
        ? { status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } }
        : {
          json: {
            teamId: 'core-team',
            projectId: 'refero',
            entries: [{
              id: 'risk-vendor',
              kind: 'risk',
              title: 'ベンダー納期の遅れ',
              probability: 4,
              impact: 5,
              status: 'open',
              revision: 1,
              createdAt: '2026-06-01T00:00:00.000Z',
              updatedAt: '2026-06-01T00:00:00.000Z',
            }],
            viewer: { canEdit: true },
          },
        })
    })

    // The overview's read of the risk log is refused, so the cache holds the refusal and no log.
    const refusedRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/teams/core-team/projects/refero/raid-log'
      && response.status() === 403)
    await page.goto('/projects/refero/overview?teamId=core-team')
    await refusedRead

    // Access comes back; the closure screen opened in the same app shows the log without a reload.
    refused = false
    // SWR skips a read within two seconds of the last one of the same key.
    await page.waitForTimeout(2_100)
    await page.evaluate(() => {
      window.history.pushState({}, '', '/projects/refero/closure?teamId=core-team')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(page.getByTestId('project-closure')).toBeVisible()
    await expect(page.getByTestId('project-closure-draft')).toBeEnabled()
    await expect(page.getByTestId('project-closure-records-reload')).toHaveCount(0)
    await page.getByTestId('project-closure-add-change').click()
    const evidence = page.getByTestId('project-closure-lesson').getByRole('combobox', { name: '根拠を追加' })
    await expect(evidence).toContainText('ベンダー納期の遅れ')
  })

  test('Issue #873: 終結画面で Work Item を読めなくなったら保存していない行を外し、一時的な失敗では前の一覧と再読み込みを出す', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/charter$/, async (route) => {
      await route.fulfill({
        json: {
          teamId: 'core-team',
          projectId: 'refero',
          lifecycleState: 'active',
          charter: { tags: [], repositoryUrls: [] },
          revision: 1,
        },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/retrospective$/, async (route) => {
      await route.fulfill({
        json: {
          teamId: 'core-team',
          projectId: 'refero',
          retrospective: {
            teamId: 'core-team',
            projectId: 'refero',
            status: 'draft',
            summary: '途中まで書いた',
            lessons: [],
            unfinishedWorkItems: [{ workItemId: 'saved-work-item', title: '保存した行', disposition: 'left-open' }],
            revision: 1,
            updatedAt: '2026-12-03T00:00:00.000Z',
          },
          viewer: { canEdit: true },
        },
      })
    })
    // The first read is the Project's own Work Items; later reads are refused as if access was
    // lost, or fail for a while as if the service were unavailable.
    let readMode: 'ok' | 'refused' | 'unavailable' = 'ok'
    await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/, async (route) => {
      if (readMode === 'ok' || route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      if (readMode === 'unavailable') {
        await route.fulfill({ status: 503, json: { error: 'ServiceUnavailable', message: 'Try again.' } })
        return
      }
      await route.fulfill({ status: 403, json: { error: 'Forbidden', message: 'Forbidden.' } })
    })
    /** Waits for the next read of the Work Items to answer with the given status. */
    const nextRead = (status: number) => page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/projects/refero/issues' && response.status() === status)

    await page.goto('/projects/refero/closure?teamId=core-team')
    const rows = page.getByTestId('project-closure-unfinished-item')
    await expect(rows.filter({ hasText: '保存した行' })).toHaveCount(1)
    // Unfinished Work Items the retrospective has not saved yet get rows of their own.
    await expect.poll(() => rows.count()).toBeGreaterThan(1)
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toHaveCount(0)
    // A decision on an unsaved row must outlive the time the row is hidden.
    const unsavedRow = rows.filter({ hasNotText: '保存した行' }).first()
    const unsavedTitle = (await unsavedRow.locator('span').first().textContent()) ?? ''
    await unsavedRow.locator('select').first().selectOption('cancelled')
    // The saved row's Work Item is no longer among the Project's Work Items, so its saved decision
    // is shown read-only with the reason.
    const savedRow = rows.filter({ hasText: '保存した行' })
    const savedSelect = savedRow.locator('select').first()
    await expect(savedSelect).toBeDisabled()
    await expect(savedRow.getByTestId('project-closure-unfinished-locked')).toBeVisible()

    // The same screen reads the Work Items again (here on reconnect) and is refused this time.
    readMode = 'refused'
    // SWR skips a reconnect read within two seconds of the last one.
    await page.waitForTimeout(2_100)
    const refused = nextRead(403)
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await refused
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toBeVisible()
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('保存した行')
    // While access is lost the saved row stays locked under the shared notice.
    await expect(savedSelect).toHaveValue('left-open')
    await expect(savedSelect).toBeDisabled()
    await expect(savedRow.getByTestId('project-closure-unfinished-locked')).toHaveCount(0)
    // With a saved retrospective too, the hidden decision holds the close.
    await expect(page.getByTestId('project-closure-hidden-decision')).toBeVisible()
    await expect(page.getByTestId('project-closure-close')).toBeDisabled()
    // Editing the shown form while the row is hidden keeps the hidden row's decision.
    await page.getByTestId('project-closure-add-change').click()

    // A transient failure after the refusal does not bring back the list read before it.
    readMode = 'unavailable'
    const failedAfterRefusal = nextRead(503)
    await page.getByTestId('project-closure-work-items-reload').click()
    await failedAfterRefusal
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toBeVisible()
    await expect(page.getByTestId('project-closure-work-items-stale')).toHaveCount(0)
    await expect(rows).toHaveCount(1)

    // Reading again once access is back brings the unsaved rows back, with their decisions.
    readMode = 'ok'
    await page.getByTestId('project-closure-work-items-reload').click()
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toHaveCount(0)
    await expect.poll(() => rows.count()).toBeGreaterThan(1)
    await expect(rows.filter({ hasText: '保存した行' })).toHaveCount(1)
    await expect(rows.filter({ hasText: unsavedTitle }).first().locator('select').first()).toHaveValue('cancelled')
    await expect(page.getByTestId('project-closure-lesson')).toHaveCount(1)

    // A transient failure after a successful read keeps the list and says it may be out of date.
    readMode = 'unavailable'
    await page.waitForTimeout(2_100)
    const failedAfterRead = nextRead(503)
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await failedAfterRead
    await expect(page.getByTestId('project-closure-work-items-stale')).toBeVisible()
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toHaveCount(0)
    await expect.poll(() => rows.count()).toBeGreaterThan(1)
    readMode = 'ok'
    await page.getByTestId('project-closure-work-items-stale-reload').click()
    await expect(page.getByTestId('project-closure-work-items-stale')).toHaveCount(0)
    await expect(rows.filter({ hasText: unsavedTitle }).first().locator('select').first()).toHaveValue('cancelled')

    // After a refusal and a transient failure, leaving the screen and coming back in the same app
    // does not show the list read before the refusal while the new read fails.
    readMode = 'refused'
    await page.waitForTimeout(2_100)
    const refusedAgain = nextRead(403)
    await page.context().setOffline(true)
    await page.context().setOffline(false)
    await refusedAgain
    await expect(rows).toHaveCount(1)
    readMode = 'unavailable'
    const failedAgain = nextRead(503)
    await page.getByTestId('project-closure-work-items-reload').click()
    await failedAgain
    await page.getByTestId('project-closure').getByRole('link').first().click()
    await expect(page.getByTestId('project-closure')).toHaveCount(0)
    const failedOnReturn = nextRead(503)
    await page.goBack()
    await failedOnReturn
    await expect(page.getByTestId('project-closure-work-items-unavailable')).toBeVisible()
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText('保存した行')
  })

  for (const landing of ['after-return', 'while-away'] as const) {
    test(`Issue #340: 保存中に別 Project を開いて戻り、続けた編集は旧保存の完了で消えない (${landing})`, async ({ page }) => {
      const charterStates: Record<string, Record<string, unknown>> = {
        refero: {
          teamId: 'core-team',
          projectId: 'refero',
          lifecycleState: 'active',
          charter: { tags: [], repositoryUrls: [] },
          revision: 0,
        },
        'shared-launch': {
          teamId: 'core-team',
          projectId: 'shared-launch',
          lifecycleState: 'active',
          charter: { tags: [], repositoryUrls: [] },
          revision: 0,
        },
      }
      let releaseSave: () => void = () => undefined
      const saveReleased = new Promise<void>((resolve) => {
        releaseSave = resolve
      })
      await page.route(/.*\/api\/teams\/core-team\/projects\/(refero|shared-launch)\/charter$/, async (route) => {
        const projectId = /projects\/([^/]+)\/charter$/u.exec(route.request().url())?.[1] ?? ''
        if (route.request().method() === 'PUT') {
          // The first Project's save stays in flight until the Project was shown again and edited.
          await saveReleased
          const body = route.request().postDataJSON() as { expectedRevision: number; charter: Record<string, unknown> }
          charterStates[projectId] = {
            ...charterStates[projectId],
            charter: { ...body.charter, tags: [], repositoryUrls: [] },
            revision: body.expectedRevision + 1,
          }
        }
        await route.fulfill({ json: charterStates[projectId] })
      })
      let historyEntry = 0
      /**
       * Shows another Project in the same page, the way the sidebar does, so the page stays mounted.
       *
       * @param path - Project route to show.
       * @returns A promise that resolves once the charter of that Project is shown.
       */
      const showProject = async (path: string) => {
        historyEntry += 1
        await page.evaluate(({ nextPath, entry }) => {
          const currentState = window.history.state as { idx?: number } | null
          window.history.pushState({
            ...currentState,
            idx: (typeof currentState?.idx === 'number' ? currentState.idx : 0) + 1,
            key: `charter-project-${entry}`,
          }, '', nextPath)
          window.dispatchEvent(new PopStateEvent('popstate'))
        }, { nextPath: path, entry: historyEntry })
        await expect(page).toHaveURL(path)
        await expect(page.getByTestId('project-charter-panel')).toContainText('プロジェクト憲章')
      }

      await page.goto('/projects/refero/overview?teamId=core-team')
      const purpose = page.getByTestId('project-charter-purpose')
      await purpose.fill('保存中の目的')
      const savedResponse = page.waitForResponse((response) =>
        response.request().method() === 'PUT' && response.url().endsWith('/projects/refero/charter'))
      await page.getByTestId('project-charter-save').click()

      if (landing === 'while-away') {
        // The edit typed during the save must outlive a save that lands while another Project is shown.
        await purpose.fill('保存中に続けた編集')
        await showProject('/projects/shared-launch/overview?teamId=core-team')
        await expect(purpose).toHaveValue('')
        // Reads the save refreshes afterwards, such as the Project directory, answer slowly, the
        // way a busy runner does, so the Project is shown again before they finish.
        await page.route(/\/api\//u, async (route) => {
          if (route.request().method() === 'GET' && !route.request().url().includes('/charter')) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 1_500)
            })
          }
          await route.fallback()
        })
        releaseSave()
        await savedResponse
        await showProject('/projects/refero/overview?teamId=core-team')
        await expect(purpose).toHaveValue('保存中に続けた編集')
        // The kept edit moved onto the revision that save committed.
        await expect(page.getByTestId('project-charter-stale-draft')).toHaveCount(0)
        return
      }

      await showProject('/projects/shared-launch/overview?teamId=core-team')
      await expect(purpose).toHaveValue('')
      await showProject('/projects/refero/overview?teamId=core-team')
      await expect(purpose).toHaveValue('保存中の目的')
      await purpose.fill('戻って続けた編集')

      releaseSave()
      await savedResponse
      // The first save landed, so the newer edit is now based on an older revision.
      await expect(page.getByTestId('project-charter-stale-draft')).toBeVisible()
      await expect(purpose).toHaveValue('戻って続けた編集')
    })
  }

  test('Issue #344: 記録タブで担当者と関連 Work Item を付けて登録し、CSV を書き出せる', async ({ page }) => {
    const created: unknown[] = []
    let entries: Record<string, unknown>[] = []
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log(\/entries)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as { entry: Record<string, unknown> }
        created.push(body)
        const entry = {
          ...body.entry,
          id: 'issue-build',
          revision: 1,
          createdAt: '2026-06-01T00:00:00.000Z',
          updatedAt: '2026-06-01T00:00:00.000Z',
        }
        entries = [entry]
        await route.fulfill({ status: 201, json: { teamId: 'core-team', projectId: 'refero', entry } })
        return
      }
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries, viewer: { canEdit: true } } })
    })

    await page.goto('/projects/refero/records?teamId=core-team')
    const panel = page.getByTestId('project-raid-log')
    await panel.getByTestId('project-raid-log-add').click()
    await panel.getByTestId('project-raid-log-kind').selectOption('issue')
    await panel.getByTestId('project-raid-log-title-input').fill('ビルドサーバー停止')
    const owner = panel.getByTestId('project-raid-log-owner')
    const ownerValue = await owner.locator('option').nth(1).getAttribute('value')
    const ownerLabel = (await owner.locator('option').nth(1).textContent()) ?? ''
    await owner.selectOption(ownerValue ?? '')
    const related = panel.getByTestId('project-raid-log-related-add')
    const relatedValue = await related.locator('option').nth(1).getAttribute('value')
    const relatedLabel = (await related.locator('option').nth(1).textContent()) ?? ''
    await related.selectOption(relatedValue ?? '')
    await expect(panel.getByTestId('project-raid-log-related-selected')).toContainText(relatedLabel)
    await panel.getByTestId('project-raid-log-save').click()

    await expect(panel.getByTestId('project-raid-log-entry-owner')).toHaveText(`担当: ${ownerLabel}`)
    await expect(panel.getByTestId('project-raid-log-entry-work-items')).toHaveText(`関連: ${relatedLabel}`)
    expect(created).toEqual([{
      entry: {
        kind: 'issue',
        title: 'ビルドサーバー停止',
        impact: 3,
        ownerMemberId: ownerValue,
        relatedWorkItemIds: [relatedValue],
        status: 'open',
      },
    }])

    const download = page.waitForEvent('download')
    await panel.getByTestId('project-raid-log-export').click()
    expect((await download).suggestedFilename()).toMatch(/^project-raid-log-\d{4}-\d{2}-\d{2}\.csv$/)
  })

  test('Issue #344: 変更要求を承認すると日程を反映してベースラインを差し替え、承認を記録する', async ({ page }) => {
    const decisions: unknown[] = []
    const captures: unknown[] = []
    const request = {
      id: 'cr-launch',
      kind: 'change-request',
      title: 'リリース日の延期',
      impact: 4,
      relatedWorkItemIds: ['wireframe'],
      scheduleChanges: [{ workItemId: 'wireframe', operation: { type: 'move', targetDate: '2026-12-10' } }],
      status: 'open',
      revision: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }
    let entries: Record<string, unknown>[] = [request]
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries, viewer: { canEdit: true, canDecide: true } } })
    })
    const holds: unknown[] = []
    let heldRevision = request.revision
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log\/entries\/cr-launch\/approval-hold$/, async (route) => {
      const body: unknown = route.request().postDataJSON()
      holds.push(body)
      heldRevision += 1
      const entry = {
        ...request,
        revision: heldRevision,
        approvalHold: { heldByMemberId: 'demo@example.com', heldAt: '2026-06-02T00:00:00.000Z', expiresAt: '2026-06-02T00:10:00.000Z' },
      }
      entries = [entry]
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entry } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log\/entries\/cr-launch\/decision$/, async (route) => {
      const body: unknown = route.request().postDataJSON()
      decisions.push(body)
      const entry = {
        ...request,
        status: 'closed',
        revision: heldRevision + 1,
        updatedAt: '2026-06-02T00:00:00.000Z',
        closedAt: '2026-06-02T00:00:00.000Z',
        decision: { outcome: 'approved', decidedAt: '2026-06-02T00:00:00.000Z', decidedByMemberId: 'demo@example.com', baselineId: 'baseline-cr' },
      }
      entries = [entry]
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entry } })
    })
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/schedule-baseline$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      captures.push(route.request().postDataJSON())
      await route.fulfill({
        status: 201,
        json: {
          teamId: 'core-team',
          projectId: 'refero',
          baseline: { id: 'baseline-cr', revision: 1, name: '変更要求: リリース日の延期', capturedAt: '2026-06-02T00:00:00.000Z', entries: [] },
          activeBaselineId: 'baseline-cr',
          savedBaselines: [{ id: 'baseline-cr', name: '変更要求: リリース日の延期', capturedAt: '2026-06-02T00:00:00.000Z', entryCount: 0 }],
        },
      })
    })

    await page.goto('/projects/refero/records?teamId=core-team')
    const requestCounts = getMockRequestCounts(page)
    const panel = page.getByTestId('project-raid-log')
    await expect(panel.getByTestId('project-raid-log-entry-schedule')).toContainText('2026-12-10 へ移動')
    await panel.getByTestId('project-raid-log-approve').click()
    await expect(panel.getByTestId('project-raid-log-decide-baseline')).toBeChecked()
    await panel.getByTestId('project-raid-log-approve-confirm').click()

    await expect.poll(() => decisions.length).toBe(1)
    expect(requestCounts.scheduleConfirms).toBe(1)
    expect(captures).toEqual([{ name: '変更要求: リリース日の延期' }])
    // The hold is taken first and renewed before the baseline capture.
    expect(holds).toEqual([{ expectedRevision: 1 }, { expectedRevision: 2 }])
    expect(decisions).toEqual([{ expectedRevision: 3, outcome: 'approved', baselineId: 'baseline-cr' }])
    await panel.getByLabel('クローズ済みも表示').check()
    await expect(panel.getByTestId('project-raid-log-decision')).toContainText('承認')
    await expect(panel.getByTestId('project-raid-log-decision')).toContainText('（ベースラインを差し替え）')
  })

  test('タスク split-pane の作成フォームと詳細ペインが長いラベルでも崩れない', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 860 })
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')

    await expect(page.getByTestId('task-detail-pane')).toContainText('新しいランディングページのワイヤーフレーム作成')
    await page.getByRole('button', { name: '新規タスク' }).click()
    await page.getByTestId('create-task-form').locator('input[name="title"]').fill(
      '長いラベルでも split pane と詳細プロパティが重ならないことを確認するタスク',
    )

    await expectTaskSplitPaneLayoutToStayInsideColumns(page)

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByTestId('create-task-form')).toBeVisible()
    await expect(page.getByTestId('task-detail-pane')).toBeVisible()
    await expectTaskSplitPaneLayoutToStayInsideColumns(page)
  })

  for (const viewport of [
    { height: 900, name: 'desktop', width: 1440 },
    { height: 844, name: 'mobile', width: 390 },
  ]) {
    for (const navigation of ['close', 'back'] as const) {
      test(`フィルター外になった詳細から一覧の検索欄へ戻る (${viewport.name}, ${navigation})`, async ({ page }) => {
        await mockAuthenticatedTaskPage(page, referoTaskFixtures)
        await page.setViewportSize(viewport)
        await page.goto('/projects/refero/plan?teamId=core-team&mode=list')

        const searchbox = page.getByRole('searchbox', { name: '検索...' })
        await searchbox.fill('ワイヤーフレーム')
        await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
        await expect(page.getByTestId('tasks-count')).toContainText('1')
        const listUrl = page.url()
        await page.getByTestId('task-open-detail-wireframe').click()
        await expect(page).toHaveURL(/issueId=wireframe/u)
        const detailUrl = page.url()

        const requestCounts = getMockRequestCounts(page)
        const detailPane = page.getByTestId('task-detail-pane')
        await detailPane.locator('input[name="title"]').fill('filter-mismatch-after-save')
        await detailPane.getByRole('button', { name: '変更を保存', exact: true }).click()
        await expect.poll(() => requestCounts.issueUpdates).toBe(1)
        await expect(page.getByTestId('task-row-wireframe')).toHaveCount(0)

        if (navigation === 'close') {
          await page.getByTestId('task-detail-close').click()
        } else {
          await page.goBack()
        }

        await expect(page).toHaveURL(navigation === 'close' ? detailUrl : listUrl)
        await expect(searchbox).toBeVisible()
        await expect(searchbox).toBeFocused()
        await expect(searchbox).toHaveValue('ワイヤーフレーム')
        await expect(searchbox).toBeInViewport()
      })
    }
  }

  test('タブ切り替えとサイドバーの折りたたみが動作する', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')

    await page.getByRole('tab', { name: 'ボード' }).click()

    await expect(page.getByRole('tab', { name: 'ボード' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await expect(page.getByText('ボードビュー')).toBeVisible()

    await page.getByRole('tab', { name: '期限順' }).click()
    await expect(page.getByText('期限順リスト')).toBeVisible()

    await page.getByRole('button', { name: 'サイドバーを折りたたむ' }).click()

    await expect(page.getByLabel('メインサイドバー')).toHaveAttribute('data-collapsed', 'true')
    await expect(page.getByRole('button', { name: 'サイドバーを展開する' })).toBeVisible()
  })

  test('サイドバーと main 領域のスクロール境界がずれない', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 640 })
    await page.goto('/home')

    await expectDesktopAppShellScrollsInsideMain(page)

    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('tasks-heading')).toBeVisible()

    await expectDesktopAppShellScrollsInsideMain(page)

    await page.goto('/teams/core-team/issues')
    await expect(page.getByTestId('team-issues-heading')).toBeVisible()
    await page.getByTestId('issue-row-wireframe').click()

    await expectDesktopAppShellScrollsInsideMain(page)
  })

  test('モバイルサイドバーは viewport 内に収まり body をスクロールさせない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/home')

    await page.getByRole('navigation', { name: '下のタブ' }).getByRole('button', { name: 'メニュー' }).click()

    const drawer = page.getByRole('dialog', { name: 'モバイルサイドバー' })
    const sidebar = page.locator('aside[aria-label="メインサイドバー"]:visible')

    await expect(drawer).toBeVisible()
    await expect(sidebar).toBeVisible()

    const drawerState = await sidebar.evaluate((element) => {
      const rect = element.getBoundingClientRect()

      return {
        bodyOverflow: window.getComputedStyle(document.body).overflow,
        height: rect.height,
        top: rect.top,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
        width: rect.width,
      }
    })

    expect(drawerState.bodyOverflow).toBe('hidden')
    expect(Math.abs(drawerState.top)).toBeLessThanOrEqual(1)
    expect(Math.abs(drawerState.height - drawerState.viewportHeight)).toBeLessThanOrEqual(1)
    expect(drawerState.width).toBeLessThanOrEqual(drawerState.viewportWidth - 32)

    const manageQuickAccessButton = sidebar.getByRole('button', {
      name: 'クイックアクセスを管理',
    })

    await manageQuickAccessButton.click()
    const quickAccessDialog = page.getByRole('dialog', {
      name: 'クイックアクセスを管理',
    })

    await expect(quickAccessDialog).toBeVisible()
    await expect(quickAccessDialog.getByRole('button', { name: '閉じる' })).toBeFocused()
    await quickAccessDialog.getByRole('button', { name: '閉じる' }).click()
    await expect(quickAccessDialog).toHaveCount(0)
    await expect(drawer).toBeVisible()
    await expect(manageQuickAccessButton).toBeFocused()

    await page.mouse.move(180, 620)
    await page.mouse.wheel(0, 700)

    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
  })

  test('390px 幅で Task と Issue の主要操作が viewport 内で使える', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(page.getByTestId('tasks-heading')).toBeVisible()
    await page.getByTestId('task-open-detail-brand-guideline').click()
    await expect(page.getByTestId('task-detail-pane')).toContainText('ブランドガイドラインの更新')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

    await page.goto('/teams/core-team/issues')
    await expect(page.getByTestId('team-issues-heading')).toBeVisible()
    await page.getByRole('button', { name: 'ボード' }).click()
    await expect(page.getByRole('button', { name: 'ボード' })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: '新規 Issue' }).click()
    await expect(page.getByTestId('create-issue-form')).toBeVisible()

    const hasDocumentOverflow = await page.evaluate(() =>
      document.documentElement.scrollWidth > window.innerWidth + 1,
    )

    expect(hasDocumentOverflow).toBe(false)
  })

  test('DB の Quick Access と現在の Team をサイドバーに表示し、選択したプロジェクトのタスクへ遷移する', async ({
    page,
  }) => {
    await page.goto('/teams/core-team/overview')
    const requestCounts = getMockRequestCounts(page)
    const sidebar = page.getByLabel('メインサイドバー')

    await expect(sidebar.getByRole('button', { name: 'コアチーム', exact: true })).toBeVisible()
    await expect(sidebar.getByRole('button', { name: 'デザインチーム', exact: true })).toHaveCount(0)
    await expect(sidebar.getByRole('button', { name: '共通ローンチ', exact: true })).toHaveCount(2)
    expect(requestCounts.projectDirectory).toBe(1)
    await expect.poll(() => requestCounts.workspaceWorkItems).toBe(1)
    expect(requestCounts.projectIssues).toEqual({})

    await sidebar.getByRole('button', { name: 'ブランド刷新', exact: true }).click()

    // Opening a Project from outside its Work Item list starts at its overview (#341).
    await expect(page).toHaveURL('/projects/brand-refresh/overview?teamId=design-team')
    // The plan tab shows the plan of the Project (#866).
    await page.getByTestId('project-tab-plan').click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team')
    await expect(page.getByTestId('plan')).toBeVisible()
    expect(requestCounts.projectDirectory).toBe(1)
  })

  test('チーム所有 Issue を作成し、プロジェクトへ割り当ててコメントできる', async ({ page }) => {
    await page.goto('/home')
    const requestCounts = getMockRequestCounts(page)

    // The sidebar's Tasks opens the plan (#866); the Team's Work Item list stays at its own URL.
    await page.getByLabel('メインサイドバー').getByRole('button', { name: 'タスク', exact: true }).first().click()
    await expect(page).toHaveURL('/teams/core-team/tasks')
    await page.goto('/teams/core-team/issues')
    await expect(page.getByTestId('team-issues-heading')).toHaveText('コアチーム')
    await expect(page.getByTestId('issue-row-wireframe')).toBeVisible()

    await page.getByTestId('issue-row-wireframe').click()
    await expect(page.getByRole('button', { name: '変更を保存' })).toBeEnabled()
    await expect(page.getByRole('button', { name: 'コメントを追加' })).toBeVisible()
    expect(requestCounts.issueUpdates).toBe(0)

    // The Work Item opened as its own page, so the list and its create button are one step back.
    await page.getByTestId('work-item-page-back').click()
    await page.getByRole('button', { name: '新規 Issue' }).click()
    const createIssueForm = page.getByTestId('create-issue-form')
    await expectTeamIssueCreateFormInsideViewport(page)
    await page.setViewportSize({ width: 1800, height: 900 })
    await expectTeamIssueCreateFormInsideViewport(page)
    await createIssueForm.locator('input[name="title"]').fill('割当待ち Issue')
    await createIssueForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
    await createIssueForm.locator('input[name="dueDate"]').fill('')
    await createIssueForm.getByRole('button', { name: 'Issue を作成' }).click()

    // The new Work Item opens as its own page.
    await expect(page.getByRole('heading', { level: 1, name: '割当待ち Issue' })).toBeVisible()
    expect(requestCounts.issueCreates).toBe(1)

    const aside = page.getByTestId('work-item-page-aside')
    await expect(aside.locator('output')).toContainText('未計画')
    await aside.locator('select[name="assignedProjectId"]').selectOption('refero')
    await page.getByRole('button', { name: '変更を保存' }).click()

    await expect.poll(() => requestCounts.issueUpdates).toBe(1)

    await page.locator('textarea[name="body"]').fill('プロジェクト側で着手します。')
    await page.getByRole('button', { name: 'コメントを追加' }).click()

    await expect(
      page.getByTestId('comment-thread-comment-2').getByText('プロジェクト側で着手します。'),
    ).toBeVisible()
    expect(requestCounts.issueComments).toBe(1)

    await page.goto('/projects/refero/plan?teamId=core-team&mode=list')

    await expect(page.getByTestId('task-row-割当待ち-issue')).toContainText('割当待ち Issue')
  })

  test('Team Issue のコメント下書きは内部タブを保持し、Work Item を離れるときだけ確認する', async ({ page }) => {
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await expect(body).toBeVisible()
    await body.fill('Team Issue で遷移前まで保持する下書き')

    const panel = page.getByTestId('issue-collaboration-panel')
    let unexpectedTabDialog = 0
    /** Fails the Team tab round-trip if an internal tab unexpectedly opens a discard prompt. */
    const unexpectedTabDialogHandler = async (dialog: Dialog) => {
      unexpectedTabDialog += 1
      await dialog.dismiss()
    }
    page.on('dialog', unexpectedTabDialogHandler)
    await panel.getByRole('tab', { name: /判断/ }).click()
    await panel.getByRole('tab', { name: /タイムライン/ }).click()
    await expect(body).toHaveValue('Team Issue で遷移前まで保持する下書き')
    expect(unexpectedTabDialog).toBe(0)
    page.off('dialog', unexpectedTabDialogHandler)

    // Going back to the list leaves this Work Item, so the draft asks first.
    const firstDialogPromise = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.dismiss()
        resolve()
      })
    })
    await Promise.all([
      page.getByTestId('work-item-page-back').click(),
      firstDialogPromise,
    ])
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(body).toHaveValue('Team Issue で遷移前まで保持する下書き')

    const secondDialogPromise = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([
      page.getByTestId('work-item-page-back').click(),
      secondDialogPromise,
    ])
    await expect(page).toHaveURL(/\/teams\/core-team\/issues$/)
    await page.getByTestId('issue-row-seo-research').click()
    await expect(page).toHaveURL(/issueId=seo-research/)
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')

    let unexpectedReturnDialog = 0
    /** Dismisses and records an unexpected prompt while returning to the original Team Issue. */
    const returnDialogHandler = async (dialog: Dialog) => {
      unexpectedReturnDialog += 1
      await dialog.dismiss()
    }
    page.on('dialog', returnDialogHandler)
    await page.getByTestId('work-item-page-back').click()
    await page.getByTestId('issue-row-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')
    expect(unexpectedReturnDialog).toBe(0)
    page.off('dialog', returnDialogHandler)
  })

  test('Team Issue の canonical 編集失敗でもコメント下書きと詳細を保持する', async ({ page }) => {
    let shouldFailUpdate = true
    let successfulUpdateCount = 0
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, async () => {
      if (shouldFailUpdate) {
        shouldFailUpdate = false
        return 'fail'
      }
      successfulUpdateCount += 1
      return undefined
    })
    await page.goto('/teams/core-team/issues?issueId=seo-research')
    await page.getByRole('tab', { name: /タイムライン/ }).click()
    let unexpectedDialogCount = 0
    /** Records an unexpected discard prompt during a canonical Team Issue retry. */
    const unexpectedDialogHandler = async (dialog: Dialog) => {
      unexpectedDialogCount += 1
      await dialog.dismiss()
    }
    page.on('dialog', unexpectedDialogHandler)

    const body = page.locator('textarea[name="body"]')
    await body.fill('Team Issue 編集失敗後も保持するコメント')

    const detailPane = page.getByTestId('team-issue-detail-pane')
    await expect(detailPane.locator('select[name="workflowStatusId"]')).toBeVisible()
    await detailPane.locator('select[name="workflowStatusId"]').selectOption('review')
    await detailPane.getByRole('button', { name: '変更を保存' }).click()

    await expect(body).toHaveValue('Team Issue 編集失敗後も保持するコメント')
    await expect(detailPane).toContainText('issues.error.update')
    await expect(detailPane.getByRole('button', { name: '変更を保存' })).toBeVisible()

    await detailPane.getByRole('button', { name: '変更を保存' }).click()
    const requestCounts = getMockRequestCounts(page)
    await expect.poll(() => requestCounts.issueUpdates).toBe(2)
    await expect.poll(() => successfulUpdateCount).toBe(1)
    await expect(body).toHaveValue('Team Issue 編集失敗後も保持するコメント')
    await expect(detailPane.locator('select[name="workflowStatusId"]')).toHaveValue('review')
    expect(unexpectedDialogCount).toBe(0)
    page.off('dialog', unexpectedDialogHandler)
  })

  test('Team Issue の Activity を除去する種別変更はコメント下書きを確認する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamWorkItemConfigurations: { 'core-team': activityOptionalTypeConfiguration },
    })
    let previewRequests = 0
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/work-item-type-preview$/u, async (route) => {
      previewRequests += 1
      const requestBody: unknown = route.request().postDataJSON()
      const targetWorkItemTypeId = typeof requestBody === 'object' && requestBody !== null &&
        'targetWorkItemTypeId' in requestBody && typeof requestBody.targetWorkItemTypeId === 'string'
        ? requestBody.targetWorkItemTypeId
        : ''
      await route.fulfill({
        json: {
          approvalCompletionTransitionConflict: false,
          currentWorkflowStatusId: 'active',
          currentWorkItemTypeId: 'default',
          expectedRevision: 1,
          lostCustomFieldIds: [],
          missingRequiredCustomFieldDefinitions: [],
          missingRequiredCustomFieldIds: [],
          requiresResolution: false,
          targetInitialWorkflowStatusId: 'todo',
          targetWorkItemTypeId,
        },
      })
    })

    await page.goto('/teams/core-team/issues?issueId=wireframe')
    await page.getByRole('tab', { name: /タイムライン/ }).click()
    const detailPane = page.getByTestId('team-issue-detail-pane')
    const body = page.locator('textarea[name="body"]')
    const typeSelect = detailPane.getByRole('combobox', { name: 'Work Item Type' })
    await body.fill('Team Issue 種別変更確認まで保持するコメント')

    let unexpectedDialogCount = 0
    /** Records an unexpected discard prompt while selecting an Activity-preserving type or leaving the page. */
    const unexpectedDialogHandler = async (dialog: Dialog) => {
      unexpectedDialogCount += 1
      await dialog.dismiss()
    }
    page.on('dialog', unexpectedDialogHandler)

    await typeSelect.selectOption('activity-brief')
    await expect(typeSelect).toHaveValue('activity-brief')
    await expect(body).toHaveValue('Team Issue 種別変更確認まで保持するコメント')
    expect(previewRequests).toBe(1)
    expect(unexpectedDialogCount).toBe(0)
    page.off('dialog', unexpectedDialogHandler)

    const declinedDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメント')
      await dialog.dismiss()
    })
    await Promise.all([typeSelect.selectOption('brief'), declinedDialog])
    await expect(typeSelect).toHaveValue('activity-brief')
    await expect(body).toHaveValue('Team Issue 種別変更確認まで保持するコメント')
    expect(previewRequests).toBe(1)

    const acceptedDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメント')
      await dialog.accept()
    })
    await Promise.all([typeSelect.selectOption('brief'), acceptedDialog])
    await expect(typeSelect).toHaveValue('brief')
    await expect.poll(() => previewRequests).toBe(2)
    await expect(body).toHaveCount(0)

    page.on('dialog', unexpectedDialogHandler)
    await typeSelect.selectOption('default')
    await expect(typeSelect).toHaveValue('default')
    await expect.poll(() => previewRequests).toBe(2)
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')
    await page.getByLabel('メインサイドバー').getByRole('button', {
      name: 'ブランド刷新',
      exact: true,
    }).click()
    // Opening a Project from outside its Work Item list starts at its overview (#341).
    await expect(page).toHaveURL('/projects/brand-refresh/overview?teamId=design-team')
    await page.getByTestId('project-tab-plan').click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team')
    expect(unexpectedDialogCount).toBe(0)
    page.off('dialog', unexpectedDialogHandler)
  })

  test('Team Issue の旧詳細失敗は新しい Issue の詳細を閉じない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    let releaseUpdate: (() => void) | undefined
    let markUpdateStarted: (() => void) | undefined
    const updateStarted = new Promise<void>((resolve) => {
      markUpdateStarted = resolve
    })
    await page.route(/\/api\/teams\/core-team\/issues\/seo-research$/u, async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback()
        return
      }
      markUpdateStarted?.()
      await new Promise<void>((resolve) => {
        releaseUpdate = resolve
      })
      await route.fulfill({
        status: 500,
        json: { message: 'issues.error.update' },
      })
    })

    await page.goto('/teams/core-team/issues?issueId=seo-research')
    await page.getByRole('tab', { name: /タイムライン/ }).click()
    const detailPane = page.getByTestId('team-issue-detail-pane')
    await detailPane.locator('select[name="workflowStatusId"]').selectOption('review')
    await detailPane.getByRole('button', { name: '変更を保存' }).click()
    await updateStarted

    // Another Work Item opens from the list while the first save is still pending.
    await page.getByTestId('work-item-page-back').click()
    await page.getByTestId('issue-row-brand-guideline').click()
    await expect(page).toHaveURL(/issueId=brand-guideline/)
    const oldUpdateResponse = page.waitForResponse((response) =>
      response.request().method() === 'PATCH' &&
      response.url().endsWith('/api/teams/core-team/issues/seo-research') &&
      response.status() === 500,
    )
    releaseUpdate?.()
    const settledResponse = await oldUpdateResponse
    await settledResponse.finished()
    await expect(page.getByTestId('team-issue-detail-pane')).toContainText('ブランドガイドライン')
    await expect(page).toHaveURL(/issueId=brand-guideline/)
  })

  test('Team Issue の Relation 失敗でもコメント下書きと詳細を保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)
    let shouldFailRelation = true
    let relationRequestCount = 0
    await page.route('**/api/teams/core-team/issues/seo-research/relations', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      relationRequestCount += 1
      if (shouldFailRelation) {
        shouldFailRelation = false
        await route.fulfill({
          status: 409,
          json: { code: 'WorkItemRelationGraphConflict', message: 'Relation changed.' },
        })
        return
      }
      await route.fallback()
    })

    await page.goto('/teams/core-team/issues?issueId=seo-research')
    await page.getByRole('tab', { name: /タイムライン/ }).click()
    let unexpectedDialogCount = 0
    /** Records an unexpected discard prompt during a canonical Team Issue relation retry. */
    const unexpectedDialogHandler = async (dialog: Dialog) => {
      unexpectedDialogCount += 1
      await dialog.dismiss()
    }
    page.on('dialog', unexpectedDialogHandler)
    const body = page.locator('textarea[name="body"]')
    await body.fill('Team Issue Relation 失敗後も保持するコメント')

    const relationEditor = page.getByTestId('work-item-relations-editor')
    await expect(relationEditor).toBeVisible()
    await relationEditor.getByRole('combobox', { name: '関係', exact: true }).selectOption('related')
    await relationEditor.getByLabel('対象 Work Item').selectOption('brand-guideline')
    await relationEditor.getByRole('button', { name: '関係を追加' }).click()
    await expect.poll(() => relationRequestCount).toBe(1)
    await expect(body).toHaveValue('Team Issue Relation 失敗後も保持するコメント')
    await expect(relationEditor).toContainText('Relation changed.')
    await expect(relationEditor).toBeVisible()

    await relationEditor.getByRole('button', { name: '関係を追加' }).click()
    await expect.poll(() => relationRequestCount).toBe(2)
    await expect(body).toHaveValue('Team Issue Relation 失敗後も保持するコメント')
    await expect(page.getByTestId('work-item-relation-related-brand-guideline')).toBeVisible()
    expect(unexpectedDialogCount).toBe(0)
    page.off('dialog', unexpectedDialogHandler)
  })

  test('スマホ幅の Work Item ページは保存を止めた入力欄のある部分を開く', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })
    const title = page.getByTestId('team-issue-detail-pane').locator('input[name="title"]')

    await views.getByRole('button', { name: '詳細' }).click()
    await title.fill('')
    await views.getByRole('button', { name: '条件' }).click()
    await expect(title).toBeHidden()
    await page.getByRole('button', { name: '変更を保存' }).click()

    // The required title sits in Details, so the save opens that part and focuses it instead of doing nothing.
    await expect(views.getByRole('button', { name: '詳細' })).toHaveAttribute('aria-pressed', 'true')
    await expect(title).toBeFocused()
    expect(getMockRequestCounts(page).issueUpdates).toBe(0)
  })

  test('スマホ幅の Work Item ページは空の受け入れ条件で保存を止めたとき条件を開く', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })

    await views.getByRole('button', { name: '条件' }).click()
    await page.getByRole('button', { name: '受け入れ条件を編集' }).click()
    await page.getByRole('button', { name: '条件を追加' }).click()
    await views.getByRole('button', { name: '詳細' }).click()
    await page.getByRole('button', { name: '変更を保存' }).click()

    // The criteria are checked by the page rather than the browser, so the part opens to show why.
    await expect(views.getByRole('button', { name: '条件' })).toHaveAttribute('aria-pressed', 'true')
    expect(getMockRequestCounts(page).issueUpdates).toBe(0)
  })

  test('一覧の行のウォッチは Work Item のページを開いてウォッチのボタンに移る', async ({ page }) => {
    await page.goto('/teams/core-team/issues')
    await page.getByTestId('team-issue-row-actions-seo-research').click()
    await page.getByTestId('team-issue-action-context-menu')
      .getByRole('menuitem', { name: /ウォッチ/u }).click()

    await expect(page).toHaveURL(/issueId=seo-research/)
    await expect(page.getByTestId('issue-watch-toggle')).toBeFocused()
  })

  test('Activity のない種別でも、一覧の行のウォッチは Work Item のページのウォッチのボタンに移る', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamWorkItemConfigurations: {
        'core-team': {
          ...teamWorkItemConfigurationFixture,
          workItemTypes: [{
            ...DEFAULT_WORK_ITEM_TYPE,
            detailSections: DEFAULT_WORK_ITEM_TYPE.detailSections.filter((section) => section !== 'activity'),
          }],
        },
      },
    })
    await page.goto('/teams/core-team/issues')
    await page.getByTestId('team-issue-row-actions-seo-research').click()
    await page.getByTestId('team-issue-action-context-menu')
      .getByRole('menuitem', { name: /ウォッチ/u }).click()

    await expect(page).toHaveURL(/issueId=seo-research/)
    // The type has no timeline, so the page header carries the watch button.
    await expect(page.getByTestId('issue-watch-toggle')).toBeFocused()
  })

  test('Brief の生成中は Work Item のページから一覧に戻らない', async ({ page }) => {
    await page.route('**/api/ai-assistance/preferences/me', (route) => route.fulfill({ json: aiAssistancePreferenceFixture }))
    await page.route('**/api/ai-assistance/policy', (route) => route.fulfill({ json: aiAssistancePolicyFixture }))
    // The generation never answers, so the Brief stays in progress for the rest of the test.
    await page.route('**/api/ai-assistance/generations', () => new Promise<void>(() => undefined))
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    await page.getByRole('tab', { name: /^Brief/u }).click()
    await page.getByRole('button', { name: 'Brief を生成' }).click()
    await expect(page.getByRole('button', { name: 'Brief 生成を中止' })).toBeVisible()

    const backLink = page.getByTestId('work-item-page-back')
    await expect(backLink).toBeDisabled()
    // A click that still reaches the link must not leave the Work Item while its Brief runs.
    await backLink.click({ force: true })
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(backLink).toBeVisible()
  })

  test('Activity のない種別のページでウォッチに失敗したら、ボタンの横に理由を出す', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamWorkItemConfigurations: {
        'core-team': {
          ...teamWorkItemConfigurationFixture,
          workItemTypes: [{
            ...DEFAULT_WORK_ITEM_TYPE,
            detailSections: DEFAULT_WORK_ITEM_TYPE.detailSections.filter((section) => section !== 'activity'),
          }],
        },
      },
    })
    await page.route(/\/api\/teams\/core-team\/issues\/seo-research\/watch$/u, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 500, json: { message: 'Watch failed.' } })
    })
    await page.goto('/teams/core-team/issues?issueId=seo-research')
    await page.getByTestId('issue-watch-toggle').click()

    await expect(page.getByRole('alert').filter({ hasText: '操作を保存できませんでした' })).toBeVisible()
  })

  test('設定の読み込みが遅くても、作成フォームは Team の最初の種別で開く', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamWorkItemConfigurations: {
        'core-team': {
          ...teamWorkItemConfigurationFixture,
          workItemTypes: [
            { ...DEFAULT_WORK_ITEM_TYPE, id: 'story', name: 'Story' },
            DEFAULT_WORK_ITEM_TYPE,
          ],
        },
      },
    })
    let releaseConfiguration: () => void = () => undefined
    const configurationGate = new Promise<void>((resolve) => {
      releaseConfiguration = resolve
    })
    await page.route(/\/api\/teams\/core-team\/work-item-configuration$/u, async (route) => {
      await configurationGate
      await route.fallback()
    })
    await page.goto('/teams/core-team/issues?create=1')
    await expect(page.getByText('Issue を確認しています。')).toBeVisible()
    releaseConfiguration()

    await expect(page.getByTestId('create-issue-work-item-type')).toHaveValue('story')
  })

  test('スマホ幅で一覧の行から Work Item を編集すると詳細を開いて入力欄に移る', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues')
    await page.getByTestId('team-issue-row-actions-seo-research').click()
    await page.getByTestId('team-issue-action-context-menu')
      .getByRole('menuitem', { name: /Work Item を編集/u }).click()

    await expect(page).toHaveURL(/issueId=seo-research/)
    const views = page.getByRole('group', { name: '表示する内容' })
    await expect(views.getByRole('button', { name: '詳細' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('team-issue-detail-pane').locator(':focus')).toBeVisible()
  })

  test('スマホ幅の Work Item ページで関連ドキュメントを判断にすると時系列を開く', async ({ page }) => {
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/wireframe\/context-items(?:\?.*)?$/,
      async (route) => {
        if (route.request().method() !== 'GET') {
          await route.fallback()
          return
        }
        await route.fulfill({
          json: {
            schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
            items: [],
            capabilities: { canCreate: true, canEdit: true, canReplace: true, canAcceptResolution: true },
          },
        })
      },
    )
    await page.route(/.*\/api\/document-backlinks(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        json: {
          backlinks: [
            {
              documentId: 'document-onboarding-research',
              documentTitle: 'オンボーディング調査',
              relation: {
                id: 'relation-wireframe-research',
                source: { kind: 'document' },
                target: { kind: 'work-item', workItemId: 'wireframe' },
                createdByUserId: 'demo@example.com',
                createdAt: '2026-08-09T00:30:00.000Z',
              },
            },
          ],
        },
      })
    })
    await page.route(
      /.*\/api\/documents\/document-onboarding-research$/,
      async (route) => {
        await route.fulfill({
          json: {
            document: {
              id: 'document-onboarding-research',
              title: 'オンボーディング調査',
              kind: 'page',
              revision: 7,
              createdAt: '2026-08-09T00:20:00.000Z',
              blocks: [
                {
                  id: 'research-summary',
                  type: 'paragraph',
                  text: '初回利用者は次に何をすべきかを最初の画面で判断できる必要があります。',
                },
              ],
            },
          },
        })
      },
    )

    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })
    await views.getByRole('button', { name: '詳細' }).click()
    await page.getByTestId(
      'related-document-promote-document-onboarding-research-relation-wireframe-research',
    ).click()

    await expect(views.getByRole('button', { name: '時系列' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('textbox', { name: '短いタイトル' })).toBeFocused()
  })

  test('Work Item のページを見て一覧に戻っても、一括操作の途中の選択が残る', async ({ page }) => {
    await page.goto('/teams/core-team/issues')
    await page.getByRole('checkbox', { name: 'SEO キーワードリサーチ' }).check()
    const toolbar = page.getByTestId('bulk-operation-toolbar')
    await toolbar.getByRole('button', { name: '一括編集' }).click()
    await toolbar.getByLabel('項目').selectOption('priority')

    await page.getByTestId('issue-row-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/)
    await page.getByTestId('work-item-page-back').click()

    // The list stayed mounted under the page, so the half-made bulk edit is still there.
    await expect(toolbar.getByLabel('項目')).toHaveValue('priority')
  })

  test('一覧の絞り込みに合わない Work Item のページでもコマンドで編集できる', async ({ page }) => {
    await page.goto('/teams/core-team/issues')
    await page.getByTestId('team-issues-category-filter').selectOption('completed')
    await expect(page.getByTestId('issue-row-wireframe')).toBeHidden()
    // A notification link opens the Work Item while the hidden list keeps its filter.
    await page.evaluate(() => {
      const url = new URL(window.location.href)
      url.searchParams.set('issueId', 'wireframe')
      window.history.pushState({}, '', url)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/ワイヤーフレーム/u)

    await page.keyboard.press('ControlOrMeta+K')
    const commandMenu = page.getByRole('dialog', { name: 'Workspace command menu' })
    await commandMenu.getByRole('combobox').fill('Work Item を編集')
    const editCommand = commandMenu.getByRole('option', { name: /^Work Item を編集/u })
    await expect(editCommand).toBeEnabled()
    await editCommand.click()
    await expect(page.getByTestId('team-issue-detail-pane').locator(':focus')).toBeVisible()
  })

  test('Work Item のページのコマンドは、一覧で選んだ項目ではなく開いている項目に効く', async ({ page }) => {
    const watchedIssueIds: string[] = []
    page.on('request', (request) => {
      const match = /\/api\/teams\/core-team\/issues\/([^/]+)\/watch$/u.exec(request.url())
      if (match?.[1] && request.method() !== 'GET') watchedIssueIds.push(match[1])
    })
    await page.goto('/teams/core-team/issues')
    await page.getByRole('checkbox', { name: 'SEO キーワードリサーチ' }).check()
    await page.getByTestId('issue-row-wireframe').click()
    await expect(page).toHaveURL(/issueId=wireframe/)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/ワイヤーフレーム/u)

    await page.keyboard.press('ControlOrMeta+K')
    const commandMenu = page.getByRole('dialog', { name: 'Workspace command menu' })
    await commandMenu.getByRole('combobox').fill('ウォッチを切り替え')
    await commandMenu.getByRole('option', { name: /Work Item のウォッチを切り替え/u }).click()

    // The checked list row stays hidden under the page, so the command must not reach it.
    await expect.poll(() => watchedIssueIds).toEqual(['wireframe'])
    await expect(page).toHaveURL(/issueId=wireframe/)
  })

  test('スマホ幅の Work Item ページは前の保存エラーではなく今回の保存エラーの部分を開く', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })
    const pane = page.getByTestId('team-issue-detail-pane')

    await views.getByRole('button', { name: '条件' }).click()
    await page.getByRole('button', { name: '受け入れ条件を編集' }).click()
    await page.getByRole('button', { name: '条件を追加' }).click()
    await page.getByRole('button', { name: '変更を保存' }).click()
    await expect(views.getByRole('button', { name: '条件' })).toHaveAttribute('aria-pressed', 'true')
    await pane.locator('[data-work-item-page-part="criteria"] textarea').last().fill('保存の前に画面を確かめる')

    await views.getByRole('button', { name: '詳細' }).click()
    await pane.getByRole('button', { name: 'Contributor を編集' }).click()
    await pane.getByRole('button', { name: 'Contributor を追加' }).click()
    await views.getByRole('button', { name: '時系列' }).click()
    await page.getByRole('button', { name: '変更を保存' }).click()

    // The Contributor row without a member stops this save, so Details opens rather than the earlier Criteria.
    await expect(views.getByRole('button', { name: '詳細' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('スマホ幅の Work Item ページは種別変更の確認が足りない保存で詳細を開く', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workspaceWorkItemConfiguration: {
        ...defaultWorkItemConfiguration,
        workItemTypes: [DEFAULT_WORK_ITEM_TYPE, { ...DEFAULT_WORK_ITEM_TYPE, id: 'compact', name: 'Compact' }],
      },
    })
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/work-item-type-preview$/u, (route) => route.fulfill({
      json: {
        approvalCompletionTransitionConflict: false,
        currentWorkflowStatusId: 'active',
        currentWorkItemTypeId: DEFAULT_WORK_ITEM_TYPE.id,
        expectedRevision: 1,
        lostCustomFieldIds: ['legacy-field'],
        missingRequiredCustomFieldDefinitions: [],
        missingRequiredCustomFieldIds: [],
        requiresResolution: true,
        targetInitialWorkflowStatusId: 'todo',
        targetWorkItemTypeId: 'compact',
      },
    }))
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })
    const pane = page.getByTestId('team-issue-detail-pane')

    await views.getByRole('button', { name: '詳細' }).click()
    await pane.getByRole('combobox', { name: 'Work Item Type' }).selectOption('compact')
    const preview = pane.getByTestId('team-issue-detail-work-item-type-preview')
    await expect(preview.getByRole('checkbox', { name: 'legacy-field' })).toBeVisible()
    await views.getByRole('button', { name: '時系列' }).click()
    await page.getByRole('button', { name: '変更を保存' }).click()

    // The unchecked acknowledgement stops the save, so Details opens to show it.
    await expect(views.getByRole('button', { name: '詳細' })).toHaveAttribute('aria-pressed', 'true')
    await expect(preview.getByRole('checkbox', { name: 'legacy-field' })).toBeVisible()
  })

  test('Work Item ページで複製の作成に失敗したら、ページに理由を出す', async ({ page }) => {
    await page.route(/\/api\/teams\/core-team\/issues$/u, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await route.fulfill({ status: 503, json: { code: 'Unavailable', message: 'Unavailable.' } })
    })
    await page.goto('/teams/core-team/issues?issueId=seo-research')
    await page.getByTestId('team-issue-duplicate').click()
    const form = page.getByTestId('create-issue-form')
    const createRequest = page.waitForRequest((request) =>
      request.method() === 'POST' && new URL(request.url()).pathname === '/api/teams/core-team/issues')
    await form.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
    await form.getByRole('button', { name: 'Issue を作成' }).click()
    await createRequest

    // The list under the page is hidden, so the failure has to show on the page itself.
    await expect(page.getByTestId('work-item-page-action-error')).toBeVisible()
  })

  test('スマホ幅の Work Item ページは完了 Gate に止められた保存で条件を開く', async ({ page }) => {
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe$/u, async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback()
        return
      }
      await route.fulfill({
        status: 409,
        json: { code: 'WorkItemCompletionGateNotSatisfied', message: 'Completion gate is not satisfied.' },
      })
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })
    await expect(views.getByRole('button', { name: '時系列' })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: '変更を保存' }).click()

    await expect(views.getByRole('button', { name: '条件' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('スマホ幅の Work Item ページは詳細を読めなくても、完了 Gate に止められた保存で条件を開く', async ({ page }) => {
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe$/u, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 503, json: { message: 'Detail is unavailable.' } })
        return
      }
      if (route.request().method() !== 'PATCH') {
        await route.fallback()
        return
      }
      await route.fulfill({
        status: 409,
        json: { code: 'WorkItemCompletionGateNotSatisfied', message: 'Completion gate is not satisfied.' },
      })
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })
    await expect(views.getByRole('button', { name: '時系列' })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: '変更を保存' }).click()

    // The detail read failure stays on the page, and the save rejection still opens the criteria.
    await expect(views.getByRole('button', { name: '条件' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('スマホ幅で一覧の行から編集した Work Item が完了 Gate に止められても、ページを閉じずに条件を開く', async ({ page }) => {
    await page.route(/\/api\/teams\/core-team\/issues\/seo-research$/u, async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.fallback()
        return
      }
      await route.fulfill({
        status: 409,
        json: { code: 'WorkItemCompletionGateNotSatisfied', message: 'Completion gate is not satisfied.' },
      })
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues')
    await page.getByTestId('team-issue-row-actions-seo-research').click()
    await page.getByTestId('team-issue-action-context-menu')
      .getByRole('menuitem', { name: /Work Item を編集/u }).click()
    await expect(page).toHaveURL(/issueId=seo-research/)
    await page.getByRole('button', { name: '変更を保存' }).click()

    const views = page.getByRole('group', { name: '表示する内容' })
    await expect(views.getByRole('button', { name: '条件' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page).toHaveURL(/issueId=seo-research/)
    await expect(page.getByRole('alert').filter({ hasText: '完了 Gate の条件を満たしていない' })).toHaveCount(1)
  })

  test('スマホ幅の Work Item ページは通知のコメントへ移ると時系列を開く', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const views = page.getByRole('group', { name: '表示する内容' })
    await views.getByRole('button', { name: '詳細' }).click()

    // A notification link moves to a comment of the same Work Item without reloading the page.
    await page.evaluate(() => {
      window.history.pushState({}, '', '/teams/core-team/issues?issueId=wireframe&commentId=reply-1&rootCommentId=root-1')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(views.getByRole('button', { name: '時系列' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('Work Item ページの右側の欄で依存関係の編集欄が欄からはみ出さない', async ({ page }) => {
    const dependency = {
      id: 'dependency-page-column',
      predecessor: { teamId: 'core-team', workItemId: 'wireframe' },
      successor: { teamId: 'core-team', workItemId: 'brand-guideline' },
      type: 'finish-to-start',
      lagDays: 1,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    } satisfies WorkItemScheduleDependency
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      workItemScheduleDependencies: [dependency],
    })
    await page.setViewportSize({ width: 1050, height: 900 })
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const aside = page.getByTestId('work-item-page-aside')
    const row = aside.getByTestId(`work-item-dependency-${dependency.id}`)
    await expect(row).toBeVisible()
    const asideBox = await aside.boundingBox()
    if (!asideBox) throw new Error('Expected the aside to have a box.')
    // The 320px column stacks the fields, so the form and each of its controls end inside it.
    const controlRightEdges = await row.locator('form').first().locator('form, input, select, button')
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().right))
    expect(controlRightEdges.length).toBeGreaterThan(1)
    for (const right of controlRightEdges) {
      expect(right).toBeLessThanOrEqual(asideBox.x + asideBox.width + 1)
    }
  })

  test('ページで複製して直した下書きは一覧に戻っても消えない', async ({ page }) => {
    await page.goto('/teams/core-team/issues?issueId=seo-research')
    await page.getByTestId('team-issue-duplicate').click()
    const title = page.getByTestId('create-issue-form').locator('input[name="title"]')
    await title.fill('kept-duplicate-draft')

    await page.getByTestId('work-item-page-back').click()
    await expect(page.getByTestId('issue-row-seo-research')).toBeVisible()
    await expect(title).toHaveValue('kept-duplicate-draft')
  })

  test('Team Issue の単一期限 editor は range schedule を暗黙に変更しない', async ({ page }) => {
    const rangedIssue = createStoredTeamIssue({
      dueDate: '2026-08-07',
      id: 'ranged-team-issue',
      schedule: {
        calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY,
        durationDays: 5,
        endDate: '2026-08-07',
        mode: 'date-range',
        startDate: '2026-08-03',
      },
      title: 'Range schedule を維持する Issue',
    })
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: { 'core-team': [rangedIssue] },
    })
    await page.goto('/teams/core-team/issues')
    const requestCounts = getMockRequestCounts(page)

    await page.getByTestId('issue-row-ranged-team-issue').click()
    const detailPane = page.getByTestId('team-issue-detail-pane')
    const scheduleOutput = page.getByTestId('work-item-page-group-schedule').locator('output').first()

    await expect(scheduleOutput).toContainText('期間: 2026-08-03 – 2026-08-07')
    await detailPane.locator('input[name="title"]').fill('Range schedule を維持した Issue')
    await detailPane.getByRole('button', { name: '変更を保存' }).click()

    await expect.poll(() => requestCounts.issueUpdates).toBe(1)
    await expect(scheduleOutput).toContainText('期間: 2026-08-03 – 2026-08-07')
  })

  test('成果物を API body 経由せず upload し、annotation と approval を保存できる', async ({ page }) => {
    const proofingIssue = createStoredTeamIssue({
      assignedProjectId: 'refero',
      id: 'proofing-issue',
      source: 'dynamodb',
      teamId: 'core-team',
      title: '成果物レビュー',
    })
    const files: FileAttachment[] = []
    const approvals: ApprovalRequest[] = []
    const annotations: FileAnnotation[] = []
    let objectPutCount = 0
    let startAnnotationSave: (() => void) | undefined
    let releaseAnnotationSave: (() => void) | undefined
    const annotationSaveStarted = new Promise<void>((resolve) => {
      startAnnotationSave = resolve
    })
    const annotationSaveHold = new Promise<void>((resolve) => {
      releaseAnnotationSave = resolve
    })
    let startPreviewAccess: (() => void) | undefined
    let releasePreviewAccess: (() => void) | undefined
    const previewAccessStarted = new Promise<void>((resolve) => {
      startPreviewAccess = resolve
    })
    const previewAccessHold = new Promise<void>((resolve) => {
      releasePreviewAccess = resolve
    })
    let previewAccessRequestCount = 0
    let workItemUploadSessionCount = 0
    const version: FileVersion = {
      contentType: 'image/png',
      createdAt: '2026-07-12T03:00:00.000Z',
      createdByMemberKey: 'demo@example.com',
      fileName: 'proof.png',
      id: 'version-proof-1',
      number: 1,
      previewKind: 'image',
      scanStatus: 'pending',
      sizeBytes: 5,
    }
    const blockedVersion: FileVersion = {
      ...version,
      createdAt: '2026-07-12T03:05:00.000Z',
      fileName: 'proof-blocked.png',
      id: 'version-proof-blocked',
      number: 2,
      scanStatus: 'blocked',
    }
    const file: FileAttachment = {
      capabilities: {
        canAnnotate: true,
        canDelete: true,
        canDownload: true,
        canRequestApproval: true,
        canUploadVersion: true,
      },
      createdAt: '2026-07-12T03:00:00.000Z',
      currentVersion: version,
      id: 'file-proof-1',
      name: 'proof.png',
      targetId: proofingIssue.id,
      targetType: 'work-item',
      updatedAt: '2026-07-12T03:00:00.000Z',
      versionCount: 1,
      versions: [version],
    }
    const failedUploadVersion: FileVersion = {
      ...version,
      fileName: 'later-failure.png',
      id: 'version-upload-failure',
      scanStatus: 'pending',
    }
    const failedUploadFile: FileAttachment = {
      ...file,
      currentVersion: failedUploadVersion,
      id: 'file-upload-failure',
      name: failedUploadVersion.fileName,
      versions: [failedUploadVersion],
    }
    const commentVersion: FileVersion = {
      ...version,
      fileName: 'comment-proof.png',
      id: 'version-comment-proof-1',
    }
    const commentFile: FileAttachment = {
      ...file,
      currentVersion: commentVersion,
      id: 'file-comment-proof-1',
      name: 'comment-proof.png',
      targetId: 'comment-1',
      targetType: 'comment',
      versions: [commentVersion],
    }

    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: { 'core-team': [proofingIssue] },
    })

    await page.route('**/api/teams/core-team/issues/proofing-issue/files', async (route) => {
      await route.fulfill({
        status: 200,
        json: {
          approvals,
          capabilities: { canGrantGuestAccess: true, canRequestApproval: true, canUpload: true },
          files,
        },
      })
    })
    await page.route('**/api/teams/core-team/issues/proofing-issue/files/uploads', async (route) => {
      workItemUploadSessionCount += 1
      if (workItemUploadSessionCount > 1) {
        files.push(failedUploadFile)
        await route.fulfill({
          status: 200,
          json: {
            file: failedUploadFile,
            upload: {
              expiresAt: '2026-07-12T04:00:00.000Z',
              headers: { 'Content-Type': 'image/png' },
              maxSizeBytes: 1_000,
              method: 'PUT',
              url: '/mock-object/failed-upload',
            },
            version: failedUploadVersion,
          },
        })
        return
      }

      await route.fulfill({
        status: 200,
        json: {
          file,
          upload: {
            expiresAt: '2026-07-12T04:00:00.000Z',
            headers: { 'Content-Type': 'image/png' },
            maxSizeBytes: 1_000,
            method: 'PUT',
            url: '/mock-object/proof-upload',
          },
          version,
        },
      })
    })
    await page.route('**/mock-object/proof-upload', async (route) => {
      expect(route.request().method()).toBe('PUT')
      expect(route.request().headers()).not.toHaveProperty('authorization')
      objectPutCount += 1
      await route.fulfill({ status: 200, body: '' })
    })
    await page.route('**/mock-object/failed-upload', async (route) => {
      expect(route.request().method()).toBe('PUT')
      await route.fulfill({ status: 500, body: 'Object upload failed.' })
    })
    await page.route(
      '**/api/teams/core-team/issues/proofing-issue/comments/comment-1/files/uploads',
      async (route) => {
        expect(route.request().postDataJSON()).toMatchObject({ guestAccess: true })
        await route.fulfill({
          status: 200,
          json: {
            file: commentFile,
            upload: {
              expiresAt: '2026-07-12T04:00:00.000Z',
              headers: { 'Content-Type': 'image/png' },
              maxSizeBytes: 1_000,
              method: 'PUT',
              url: '/mock-object/comment-proof-upload',
            },
            version: commentVersion,
          },
        })
      },
    )
    await page.route('**/mock-object/comment-proof-upload', async (route) => {
      expect(route.request().method()).toBe('PUT')
      expect(route.request().headers()).not.toHaveProperty('authorization')
      objectPutCount += 1
      await route.fulfill({ status: 200, body: '' })
    })
    await page.route(
      '**/api/teams/core-team/issues/proofing-issue/files/file-proof-1/versions/version-proof-1/complete',
      async (route) => {
        const availableVersion = { ...version, scanStatus: 'available' as const }
        file.currentVersion = availableVersion
        file.versionCount = 2
        file.versions = [availableVersion, blockedVersion]
        if (!files.some((candidate) => candidate.id === file.id)) {
          files.push(file)
        }
        await route.fulfill({ status: 200, json: { file, version: availableVersion } })
      },
    )
    await page.route(
      '**/api/teams/core-team/issues/proofing-issue/files/file-comment-proof-1/versions/version-comment-proof-1/complete',
      async (route) => {
        const availableVersion = { ...commentVersion, scanStatus: 'available' as const }
        commentFile.currentVersion = availableVersion
        commentFile.versions = [availableVersion]
        if (!files.some((candidate) => candidate.id === commentFile.id)) {
          files.push(commentFile)
        }
        await route.fulfill({ status: 200, json: { file: commentFile, version: availableVersion } })
      },
    )
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/proofing-issue\/files\/file-proof-1\/versions\/version-proof-1\/access\?.*/,
      async (route) => {
        previewAccessRequestCount += 1
        if (previewAccessRequestCount === 1) {
          startPreviewAccess?.()
          await previewAccessHold
        }
        await route.fulfill({
          status: 200,
          json: { expiresAt: '2026-07-12T04:00:00.000Z', url: '/mock-preview/proof.svg' },
        })
      },
    )
    await page.route('**/mock-preview/proof.svg', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450"><rect width="800" height="450" fill="#d9f8ed"/></svg>',
      })
    })
    await page.route(
      '**/api/teams/core-team/issues/proofing-issue/files/file-proof-1/versions/version-proof-1/annotations',
      async (route) => {
        if (route.request().method() === 'POST') {
          if (annotations.length > 0) {
            await route.fulfill({ status: 500, json: { message: 'Annotation save failed.' } })
            return
          }

          startAnnotationSave?.()
          await annotationSaveHold
          const body = route.request().postDataJSON() as {
            anchor: FileAnnotation['anchor']
            bodyMarkdown: string
          }
          const annotation = {
            anchor: body.anchor,
            authorMemberKey: 'demo@example.com',
            bodyMarkdown: body.bodyMarkdown,
            capabilities: { canResolve: true },
            createdAt: '2026-07-12T03:10:00.000Z',
            fileId: file.id,
            id: 'annotation-proof-1',
            versionId: version.id,
          } satisfies FileAnnotation
          annotations.push(annotation)
          await route.fulfill({ status: 200, json: { annotation } })
          return
        }

        await route.fulfill({ status: 200, json: { annotations } })
      },
    )
    // The picker offers the members the approval API lists, not the Workspace member list.
    await page.route('**/api/teams/core-team/issues/proofing-issue/approvals/reviewer-candidates', async (route) => {
      await route.fulfill({
        status: 200,
        json: { reviewers: [{ memberKey: 'demo@example.com', email: 'demo@example.com', name: 'Demo User' }] },
      })
    })
    await page.route('**/api/teams/core-team/issues/proofing-issue/approvals', async (route) => {
      const body = route.request().postDataJSON() as {
        dueAt: string
        fileId: string
        reviewerMemberKeys: string[]
        versionId: string
      }
      const approval = {
        capabilities: { canCancel: false, canDecide: true },
        createdAt: '2026-07-12T03:20:00.000Z',
        dueAt: body.dueAt,
        fileId: body.fileId,
        id: `approval-proof-${approvals.length + 1}`,
        subjectType: 'file-version' as const,
        requestedByMemberKey: 'demo@example.com',
        requestedByKind: 'member' as const,
        reviewers: body.reviewerMemberKeys.map((memberKey) => ({ memberKey, status: 'pending' as const })),
        revision: 1,
        status: 'pending' as const,
        updatedAt: '2026-07-12T03:20:00.000Z',
        versionId: body.versionId,
      } satisfies ApprovalRequest
      approvals.push(approval)
      await route.fulfill({ status: 200, json: { approval } })
    })
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/proofing-issue\/approvals\/approval-proof-\d+\/decisions$/,
      async (route) => {
        const approvalId = route.request().url().match(/\/approvals\/([^/]+)\/decisions$/)?.[1]
        const approvalIndex = approvals.findIndex((approval) => approval.id === approvalId)
        const current = approvals[approvalIndex]
        if (!current || approvalIndex < 0) {
          await route.fulfill({ status: 404, json: { message: 'Approval not found.' } })
          return
        }

        const body = route.request().postDataJSON() as {
          decision?: string
          expectedRevision?: number
        }

        expect(body.decision).toBe('approve')
        expect(body.expectedRevision).toBe(current.revision)

        approvals[approvalIndex] = {
          ...current,
          completedAt: '2026-07-12T03:30:00.000Z',
          reviewers: current.reviewers.map((reviewer) => ({
            ...reviewer,
            decidedAt: '2026-07-12T03:30:00.000Z',
            status: 'approved',
          })),
          revision: 2,
          status: 'approved',
          updatedAt: '2026-07-12T03:30:00.000Z',
        }
        await route.fulfill({ status: 200, json: { approval: approvals[approvalIndex] } })
      },
    )
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/proofing-issue\/approvals\/approval-proof-\d+\/cancel$/,
      async (route) => {
        const approvalId = route.request().url().match(/\/approvals\/([^/]+)\/cancel$/)?.[1]
        const approvalIndex = approvals.findIndex((approval) => approval.id === approvalId)
        const current = approvals[approvalIndex]
        const body = route.request().postDataJSON() as { expectedRevision: number }
        if (!current || approvalIndex < 0) {
          await route.fulfill({ status: 404, json: { message: 'Approval not found.' } })
          return
        }

        expect(body.expectedRevision).toBe(current.revision)
        approvals[approvalIndex] = {
          ...current,
          completedAt: '2026-07-12T03:25:00.000Z',
          revision: current.revision + 1,
          status: 'cancelled',
          updatedAt: '2026-07-12T03:25:00.000Z',
        }
        await route.fulfill({ status: 200, json: { approval: approvals[approvalIndex] } })
      },
    )

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=proofing-issue')
    await page.getByTestId('file-upload-input').setInputFiles([
      {
        buffer: Buffer.from('proof'),
        mimeType: 'image/png',
        name: 'proof.png',
      },
      {
        buffer: Buffer.from('later failure'),
        mimeType: 'image/png',
        name: 'later-failure.png',
      },
    ])

    await expect.poll(() => objectPutCount).toBe(1)
    await expect(page.getByTestId('file-row-file-proof-1')).toContainText('利用可能')
    await expect(page.getByTestId('file-row-file-upload-failure')).toContainText('later-failure.png')
    await page.getByTestId('comment-files-comment-1').getByLabel('Guest 閲覧を許可').check()
    await page.getByTestId('comment-file-input-comment-1').setInputFiles({
      buffer: Buffer.from('comment proof'),
      mimeType: 'image/png',
      name: 'comment-proof.png',
    })
    await expect.poll(() => objectPutCount).toBe(2)
    await expect(page.getByTestId('comment-files-comment-1')).toContainText('comment-proof.png')
    await page.getByTestId('file-row-file-proof-1').getByRole('button', { name: 'プレビュー' }).click()
    await expect(page.getByTestId('file-preview-dialog')).toBeVisible()
    await previewAccessStarted
    await page.locator('#file-preview-version').selectOption(blockedVersion.id)
    await expect(page.getByTestId('file-preview-dialog')).toContainText('ブロック済み')
    releasePreviewAccess?.()
    await page.locator('#file-preview-version').selectOption(version.id)
    await expect(page.getByTestId('file-preview-canvas')).toBeVisible()
    await page.getByRole('button', { name: '位置を指定' }).click()
    await page.getByTestId('file-preview-canvas').click({ position: { x: 180, y: 120 } })
    await page.getByLabel('レビューコメント').fill('CTA の位置を確認してください。')
    await page.getByRole('button', { name: 'Annotation を追加' }).click()
    await annotationSaveStarted
    await expect(page.locator('#file-preview-version')).toBeDisabled()
    await expect(page.getByRole('button', { name: '位置指定中' })).toBeDisabled()
    await expect(page.getByLabel('レビューコメント')).toBeDisabled()
    releaseAnnotationSave?.()
    await expect(page.getByTestId('file-preview-dialog')).toContainText('CTA の位置を確認してください。')
    await expect(page.locator('#file-preview-version')).toBeEnabled()

    await page.getByRole('button', { name: '位置を指定' }).click()
    await page.getByTestId('file-preview-canvas').click({ position: { x: 240, y: 160 } })
    await page.getByLabel('レビューコメント').fill('保存失敗を表示します。')
    await page.getByRole('button', { name: 'Annotation を追加' }).click()
    await expect(page.getByTestId('file-preview-dialog').getByRole('alert')).toContainText(
      'ファイル操作を完了できませんでした。',
    )
    await expect(page.locator('#file-preview-version')).toBeEnabled()
    await page.getByRole('button', { name: 'Preview を閉じる' }).click()

    await page.getByRole('button', { name: '承認を依頼' }).click()
    await page.getByTestId('approval-request-form').getByText('Demo User').click()
    const firstDueAtInput = page.getByTestId('approval-request-form').locator('input[name="dueAt"]')
    const localToday = await page.evaluate(() => {
      const today = new Date()
      const year = today.getFullYear()
      const month = String(today.getMonth() + 1).padStart(2, '0')
      const day = String(today.getDate()).padStart(2, '0')

      return `${year}-${month}-${day}`
    })

    await expect(firstDueAtInput).toHaveAttribute('min', localToday)
    await firstDueAtInput.fill('2099-12-31')
    await page.getByRole('button', { name: 'Request を作成' }).click()
    await expect(page.getByTestId('approval-approval-proof-1')).toBeVisible()
    await page.getByTestId('approval-approval-proof-1').getByRole('button', { name: 'Request をキャンセル' }).click()
    await expect(page.getByTestId('approval-approval-proof-1')).toContainText('キャンセル済み')

    await page.getByRole('button', { name: '承認を依頼' }).click()
    await page.getByTestId('approval-request-form').getByText('Demo User').click()
    await page.getByTestId('approval-request-form').locator('input[name="dueAt"]').fill('2099-12-31')
    await page.getByRole('button', { name: 'Request を作成' }).click()
    await expect(page.getByTestId('approval-approval-proof-2')).toBeVisible()
    const secondApproval = page.getByTestId('approval-approval-proof-2')

    await expect(secondApproval.locator('textarea')).toHaveAttribute('maxlength', '2000')
    await secondApproval.getByRole('button', { name: '承認' }).click()
    await expect(page.getByTestId('approval-approval-proof-2')).toContainText('承認済み')
  })

  test('Issue 切替後は以前の file mutation 結果と panel state を引き継がない', async ({ page }) => {
    const firstIssue = createStoredTeamIssue({
      assignedProjectId: 'refero',
      id: 'file-scope-first',
      source: 'dynamodb',
      teamId: 'core-team',
      title: '切替前成果物',
    })
    const secondIssue = createStoredTeamIssue({
      assignedProjectId: 'refero',
      id: 'file-scope-second',
      source: 'dynamodb',
      teamId: 'core-team',
      title: '切替後成果物',
    })
    const version = {
      contentType: 'image/png',
      createdAt: '2026-07-12T04:00:00.000Z',
      createdByMemberKey: 'demo@example.com',
      fileName: 'scope-first.png',
      id: 'version-scope-first',
      number: 1,
      previewKind: 'image',
      scanStatus: 'available',
      sizeBytes: 120,
    } satisfies FileVersion
    const file = {
      capabilities: {
        canAnnotate: true,
        canDelete: true,
        canDownload: true,
        canRequestApproval: true,
        canUploadVersion: true,
      },
      createdAt: '2026-07-12T04:00:00.000Z',
      currentVersion: version,
      id: 'file-scope-first',
      name: 'scope-first.png',
      targetId: firstIssue.id,
      targetType: 'work-item',
      updatedAt: '2026-07-12T04:00:00.000Z',
      versionCount: 1,
      versions: [version],
    } satisfies FileAttachment
    let startStaleAccess: (() => void) | undefined
    let releaseStaleAccess: (() => void) | undefined
    let staleAccessCompleted = false
    const staleAccessStarted = new Promise<void>((resolve) => {
      startStaleAccess = resolve
    })
    const staleAccessHold = new Promise<void>((resolve) => {
      releaseStaleAccess = resolve
    })

    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: { 'core-team': [firstIssue, secondIssue] },
    })
    await page.route('**/api/teams/core-team/issues/file-scope-first/files', async (route) => {
      await route.fulfill({
        status: 200,
        json: {
          approvals: [],
          capabilities: { canGrantGuestAccess: true, canRequestApproval: true, canUpload: true },
          files: [file],
        },
      })
    })
    await page.route('**/api/teams/core-team/issues/file-scope-second/files', async (route) => {
      await route.fulfill({
        status: 200,
        json: {
          approvals: [],
          capabilities: { canGrantGuestAccess: true, canRequestApproval: true, canUpload: true },
          files: [],
        },
      })
    })
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/file-scope-first\/files\/file-scope-first\/versions\/version-scope-first\/access\?.*/,
      async (route) => {
        startStaleAccess?.()
        await staleAccessHold
        staleAccessCompleted = true
        await route.fulfill({
          status: 409,
          json: { code: 'FileRevisionConflict', message: 'Stale file scope.' },
        })
      },
    )

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=file-scope-first')
    const firstPanel = page.getByTestId('issue-artifacts-panel')
    await expect(firstPanel.getByText('scope-first.png')).toBeVisible()
    await firstPanel.getByLabel('Guest 閲覧を許可').check()
    await firstPanel.getByRole('button', { name: 'ダウンロード' }).click()
    await staleAccessStarted

    await page.getByTestId('task-open-detail-file-scope-second').click()
    await expect(page).toHaveURL(/issueId=file-scope-second/)
    const secondPanel = page.getByTestId('issue-artifacts-panel')
    await expect(secondPanel.getByText('scope-first.png')).toHaveCount(0)
    await expect(secondPanel.getByTestId('file-upload-input')).toBeAttached()
    await expect(secondPanel.getByLabel('Guest 閲覧を許可')).not.toBeChecked()

    releaseStaleAccess?.()
    await expect.poll(() => staleAccessCompleted).toBe(true)
    await expect(secondPanel.getByText('別の操作で状態が変わりました。最新の表示を確認してください。')).toHaveCount(0)
  })

  test('Team と Project の詳細 pane に同じ予定と実績の欄と外部リンクが並ぶ', async ({ page }) => {
    await page.goto('/teams/core-team/issues?issueId=wireframe')
    const teamPane = page.getByTestId('team-issue-detail-pane')
    await expect(teamPane.getByTestId('task-detail-actual-dates')).toBeVisible()
    // Correcting actual dates needs Project management, so the Team screen shows them read-only.
    await expect(teamPane.getByTestId('task-detail-actual-dates').getByRole('button')).toHaveCount(0)

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const projectPane = page.getByTestId('task-detail-pane')
    await expect(projectPane.getByTestId('task-detail-actual-dates')).toBeVisible()
    await expect(projectPane.getByTestId('work-item-external-links-panel')).toBeVisible()
  })

  test('Team の Work Item をカレンダーのキーボード操作で日程変更できる', async ({ page }) => {
    await setScheduleFixtureClock(page)
    await page.goto('/teams/core-team/issues')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: 'カレンダー', exact: true }).click()

    const card = page.getByTestId('task-calendar-item-wireframe')
    await expect(page.getByTestId('task-calendar-day-2026-06-01').getByTestId('task-calendar-item-wireframe'))
      .toBeVisible()
    await card.focus()
    await page.keyboard.press('ArrowRight')

    const preview = page.getByRole('dialog', { name: '一括操作の事前確認' })
    await expect(preview).toContainText('2026-06-02')
    await expect.poll(() => requestCounts.schedulePreviews).toBe(1)
    await preview.getByRole('button', { name: '適用', exact: true }).click()

    await expect(page.getByTestId('task-calendar-day-2026-06-02').getByTestId('task-calendar-item-wireframe'))
      .toBeVisible()
    await expect.poll(() => requestCounts.scheduleConfirms).toBe(1)
    expect(requestCounts.issueUpdates).toBe(0)
  })

  test('Team の Work Item をテーブルで複数選んで一括アーカイブする', async ({ page }) => {
    const requestedActions: unknown[] = []
    const requestedItemIds: string[][] = []
    /** Reads the Work Item IDs and action of one bulk request body. */
    const readBulkRequest = (body: unknown) => {
      if (typeof body !== 'object' || body === null || !('items' in body) || !Array.isArray(body.items) ||
          !('action' in body)) {
        throw new Error('Bulk request did not contain items and an action.')
      }
      const ids = body.items.flatMap((item: unknown) =>
        typeof item === 'object' && item !== null && 'workItemId' in item && typeof item.workItemId === 'string'
          ? [item.workItemId]
          : []
      )
      return { action: body.action, ids }
    }
    await page.route(/\/api\/bulk-operations\/preview$/u, async (route) => {
      const { action, ids } = readBulkRequest(route.request().postDataJSON())
      requestedActions.push(action)
      requestedItemIds.push(ids)
      await route.fulfill({
        json: {
          action,
          canApply: true,
          items: ids.map((workItemId) => ({
            expectedRevision: 1,
            retryable: false,
            status: 'ready',
            teamId: 'core-team',
            undoable: false,
            workItemId,
          })),
          operationToken: 'team-bulk-preview',
        },
      })
    })
    await page.route(/\/api\/bulk-operations$/u, async (route) => {
      const { action, ids } = readBulkRequest(route.request().postDataJSON())
      requestedActions.push(action)
      requestedItemIds.push(ids)
      await route.fulfill({
        json: {
          action,
          actorMemberKey: 'demo@example.com',
          createdAt: '2026-06-08T00:00:00.000Z',
          id: 'team-bulk-operation',
          items: ids.map((workItemId) => ({
            expectedRevision: 1,
            resultingRevision: 2,
            retryable: false,
            status: 'succeeded',
            teamId: 'core-team',
            undoable: true,
            workItemId,
          })),
          revision: 1,
          schemaVersion: AUTOMATION_SCHEMA_VERSION,
          status: 'succeeded',
          updatedAt: '2026-06-08T00:00:01.000Z',
          workspaceId: 'workspace-demo',
        },
      })
    })

    await page.goto('/teams/core-team/issues')
    const wireframe = page.getByTestId('issue-row-select-wireframe')
    const brand = page.getByTestId('issue-row-select-brand-guideline')
    await wireframe.check()
    await brand.check()
    await expect(page.getByText('2件を選択中')).toBeVisible()

    await page.getByRole('button', { name: '一括アーカイブ', exact: true }).click()
    await page.getByRole('button', { name: '変更内容を確認', exact: true }).click()
    const preview = page.getByRole('region', { name: '一括操作の事前確認' })
    await expect(preview).toBeVisible()
    await preview.getByRole('button', { name: '適用', exact: true }).click()

    await expect.poll(() => requestedItemIds.length).toBe(2)
    expect(requestedItemIds.map((ids) => [...ids].sort())).toEqual([
      ['brand-guideline', 'wireframe'],
      ['brand-guideline', 'wireframe'],
    ])
    expect(requestedActions).toEqual([
      { archived: true, type: 'archive' },
      { archived: true, type: 'archive' },
    ])
    await expect(page.getByRole('region', { name: '一括操作の実行結果' })).toBeVisible()
    await expect(page.getByText('2件を選択中')).toHaveCount(0)
  })

  test('プロジェクトのメンバーと権限タブでメンバーのロールを変更できる', async ({ page }) => {
    await page.unroute('**/api/auth/me')
    await page.route('**/api/auth/me', async (route) => {
      await route.fulfill({
        json: {
          username: 'demo@example.com',
          attributes: {
            email: 'demo@example.com',
            name: 'Demo User',
          },
          groups: [],
          isSystemAdmin: false,
          workspaceMemberStatus: 'active',
          workspaceRole: 'member',
        },
      })
    })
    await page.goto('/projects/refero/members?teamId=core-team')
    const requestCounts = getMockRequestCounts(page)

    await expect(page.getByTestId('permissions-view')).toBeVisible()
    await expect(page.getByTestId('permissions-project-select')).toHaveCount(0)
    await expect(page.getByTestId('permission-role-select-demo-example-com')).toBeDisabled()
    await expect(page.getByTestId('permission-remove-demo-example-com')).toBeDisabled()
    await expect(page.getByTestId('permission-member-row-sato-example-com')).toBeVisible()
    await expect.poll(() => requestCounts.projectUserReads).toBeGreaterThanOrEqual(1)
    await expect(page.getByTestId('permissions-load-more-users')).toBeVisible()
    await page.getByTestId('permissions-load-more-users').click()
    await expect.poll(() => requestCounts.projectUserReads).toBeGreaterThanOrEqual(2)

    await page.getByTestId('permission-role-select-sato-example-com').selectOption('manager')

    await expect.poll(() => requestCounts.projectMemberUpdates).toBe(1)

    await page.getByTestId('permissions-user-search').fill('viewer2')
    await expect.poll(() => requestCounts.projectUserReads).toBeGreaterThanOrEqual(3)
    await page.getByTestId('permissions-user-select').selectOption('viewer2@example.com')
    await page.locator('#permissions-member-role').selectOption('viewer')
    await page.getByTestId('permissions-submit').click()

    await expect(page.getByTestId('permission-member-row-viewer2-example-com')).toBeVisible()
    await expect.poll(() => requestCounts.projectMemberUpdates).toBe(2)

    await page.getByTestId('permission-remove-sato-example-com').click()

    await expect(page.getByTestId('permission-member-row-sato-example-com')).toHaveCount(0)
    await expect.poll(() => requestCounts.projectMemberRemoves).toBe(1)
  })

  test('サイドバーからチームとプロジェクトを新規登録できる', async ({ page }) => {
    await page.goto('/home')
    const requestCounts = getMockRequestCounts(page)

    await openSidebarCreatePanel(page)
    await page.getByLabel('チーム名').fill('新規チーム')
    await page.getByRole('button', { name: 'チームを登録' }).click()

    await page.getByRole('button', { name: 'コアチーム', exact: true }).click()
    await expect(page.getByRole('button', { name: '新規チーム', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    expect(requestCounts.teamCreates).toBe(1)

    await openSidebarCreatePanel(page, 'project')
    await page.getByLabel('プロジェクト名').fill('新規プロジェクト')
    await page.getByRole('button', { name: 'プロジェクトを登録' }).click()

    expect(requestCounts.projectCreates).toBe(1)

    await page.getByLabel('メインサイドバー').getByRole('button', { name: '一覧', exact: true }).click()
    await page.getByTestId('project-list').getByRole('link', { name: '新規プロジェクト', exact: true }).click()
    // Opening a Project from outside its Work Item list starts at its overview (#341).
    await expect(page).toHaveURL('/projects/new-project/overview?teamId=core-team')
    await page.getByTestId('project-tab-members').click()
    await expect(page).toHaveURL('/projects/new-project/members?teamId=core-team')
    await expect(page.getByTestId('permission-member-row-demo-example-com')).toBeVisible()
    await expect(page.getByTestId('permission-role-select-demo-example-com')).toHaveValue('manager')
    await expect(page.getByTestId('permission-role-select-demo-example-com')).toBeDisabled()
    await expect(page.getByTestId('permission-remove-demo-example-com')).toBeDisabled()
  })

  test('プロジェクト一覧は 390px 幅でも横にはみ出さない', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/projects')

    const projectList = page.getByTestId('project-list')
    await expect(projectList.getByRole('link', { name: 'Refero', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'プロジェクト' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  })

  test('クイックアクセスの「すべて表示」ではクイックアクセスのプロジェクトだけを並べる', async ({ page }) => {
    await page.route('**/api/projects/quick-access', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      await route.fulfill({ json: { items: [{ projectId: 'refero', teamId: 'core-team' }], revision: 1 } })
    })
    await page.goto('/projects?quickAccess=1')

    const projectList = page.getByTestId('project-list')
    await expect(page.getByRole('heading', { level: 1, name: 'クイックアクセスのプロジェクト' })).toBeVisible()
    await expect(projectList.getByRole('link')).toHaveText(['Refero'])

    await page.getByRole('link', { name: 'すべてのプロジェクトを表示' }).click()
    await expect(page).toHaveURL('/projects')
    await expect(page.getByRole('heading', { level: 1, name: 'プロジェクト' })).toBeVisible()
    await expect.poll(() => projectList.getByRole('link').count()).toBeGreaterThan(1)
  })

  test('プロジェクトの概要は 390px 幅でも状態・問題・いまの動き・下書きを横にはみ出さず出す', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    // Every source of the draft must read, or the draft is withheld and the composer is not drawn.
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [], viewer: { canEdit: true } } })
    })
    await page.goto('/projects/refero/overview?teamId=core-team')

    await expect(page.getByTestId('project-tabs-name')).toHaveText('Refero')
    for (const section of ['state', 'problems', 'activity', 'draft']) {
      await expect(page.getByTestId(`project-overview-${section}`)).toBeVisible()
    }
    // The composer is the widest part, so measure once it is drawn, not while the draft still loads.
    const composer = page.getByTestId('project-overview-draft').getByTestId('planning-update-composer')
    await expect(composer).toBeVisible()
    await expect(composer.getByRole('textbox').first()).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  })

  test('プロジェクト一覧からプロジェクトをアーカイブできる', async ({ page }) => {
    await page.goto('/projects')
    const requestCounts = getMockRequestCounts(page)
    const projectList = page.getByTestId('project-list')

    await page.getByRole('button', { name: 'Referoをアーカイブ' }).click()
    await expect(page.getByRole('dialog', { name: 'プロジェクトをアーカイブ' })).toBeVisible()
    expect(requestCounts.projectArchives).toBe(0)

    await page.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await expect(projectList.getByRole('link', { name: 'Refero', exact: true })).toHaveCount(1)

    await page.getByRole('button', { name: 'Referoをアーカイブ' }).click()
    const archiveDialog = page.getByRole('dialog', { name: 'プロジェクトをアーカイブ' })

    await archiveDialog.getByRole('button', { name: 'アーカイブ', exact: true }).click()
    await expect(archiveDialog).toHaveAttribute('aria-busy', 'true')
    await expect(archiveDialog.getByRole('button', { name: 'キャンセル' })).toBeDisabled()

    await expect(projectList.getByRole('link', { name: 'Refero', exact: true })).toHaveCount(0)
    expect(requestCounts.projectArchives).toBe(1)
  })

  test('サイドバーからチームをアーカイブできる', async ({ page }) => {
    await page.goto('/home')
    const requestCounts = getMockRequestCounts(page)

    const sidebar = page.locator('aside[aria-label="メインサイドバー"]')
    await expect(sidebar.getByRole('button', { name: '共通ローンチ', exact: true })).toHaveCount(2)

    await page.getByRole('button', { name: 'コアチーム', exact: true }).click()
    await page.getByRole('button', { name: 'デザインチーム', exact: true }).click()
    await page.getByRole('button', { name: 'デザインチーム', exact: true }).click()
    await page.getByRole('button', { name: 'デザインチーム をアーカイブ' }).click()
    await page.getByRole('button', { name: 'アーカイブ', exact: true }).click()

    await expect(page.getByRole('button', { name: 'デザインチーム', exact: true })).toHaveCount(0)
    expect(requestCounts.teamArchives).toBe(1)
  })

  test('サイドバーの登録フォームは空白のみの名前を API に送信しない', async ({ page }) => {
    await page.goto('/home')
    const requestCounts = getMockRequestCounts(page)

    await openSidebarCreatePanel(page)
    await page.getByLabel('チーム名').fill('   ')
    await page.getByRole('button', { name: 'チームを登録' }).click()

    await expect(page.getByText('チーム名を入力してください。')).toBeVisible()
    expect(requestCounts.teamCreates).toBe(0)

    await page.getByRole('button', { name: 'プロジェクト', exact: true }).click()
    await page.getByLabel('プロジェクト名').fill('   ')
    await page.getByRole('button', { name: 'プロジェクトを登録' }).click()

    await expect(page.getByText('プロジェクト名を入力してください。')).toBeVisible()
    expect(requestCounts.projectCreates).toBe(0)
  })

  test('同じプロジェクトが複数チームにある場合、選択元チームを Issue 画面へ引き継ぐ', async ({
    page,
  }) => {
    await page.goto('/home')

    // Scope this assertion to the sidebar shortcuts so the test exercises the
    // team-qualified navigation target.
    const sharedLaunchButtons = page
      .locator('aside[aria-label="メインサイドバー"]')
      .getByRole('button', { name: '共通ローンチ', exact: true })

    await expect(sharedLaunchButtons).toHaveCount(2)
    await sharedLaunchButtons.nth(1).click()

    // Opening a Project from outside its Work Item list starts at its overview (#341).
    await expect(page).toHaveURL('/projects/shared-launch/overview?teamId=design-team')
    await page.getByTestId('project-tab-plan').click()
    await expect(page).toHaveURL('/projects/shared-launch/plan?teamId=design-team')
    await expect(page.getByTestId('plan')).toBeVisible()
  })

  test('同じ issueId が複数 team にある deep-link でも teamId 側の詳細を選択する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            id: 'duplicate-issue',
            title: '重複 Issue',
            description: 'core team detail',
            assignedProjectId: 'shared-launch',
            teamId: 'core-team',
            workflowStatusId: 'in-progress',
          }),
        ],
        'design-team': [
          createStoredTeamIssue({
            id: 'duplicate-issue',
            title: '重複 Issue',
            description: 'design team detail',
            assignedProjectId: 'shared-launch',
            teamId: 'design-team',
            workflowStatusId: 'review',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?teamId=design-team&issueId=duplicate-issue')

    await expect(page.getByTestId('tasks-heading')).toHaveText('共通ローンチ')
    await expect(page.getByLabel('プロジェクトのパンくずリスト')).toContainText('デザインチーム')
    await expect(page.getByTestId('task-detail-pane').locator('textarea[name="description"]')).toHaveValue('design team detail')

    await page.goto('/projects/shared-launch/plan?teamId=core-team&issueId=duplicate-issue')

    await expect(page.getByLabel('プロジェクトのパンくずリスト')).toContainText('コアチーム')
    await expect(page.getByTestId('task-detail-pane').locator('textarea[name="description"]')).toHaveValue('core team detail')
  })

  test('作成中の Team scope 変更は破棄確認を待ち、受理後に古い入力を残さない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, [], undefined, {
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'core-scope-draft-anchor',
            teamId: 'core-team',
            title: 'Core scope anchor',
          }),
        ],
        'design-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'design-scope-draft-anchor',
            teamId: 'design-team',
            title: 'Design scope anchor',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?teamId=core-team&mode=list')
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const coreForm = page.getByTestId('create-task-form')
    const coreTitle = coreForm.locator('input[name="title"]')
    await coreTitle.fill('core-scope-draft')

    let historyEntry = 0
    /**
     * Adds a same-document Router history entry and notifies the app of its popstate transition.
     *
     * @param path - URL path to place in the new history entry.
     * @returns A promise that resolves after the browser history event has been dispatched.
     */
    const pushRouteEntry = async (path: string) => {
      historyEntry += 1
      const state = await page.evaluate(() => window.history.state)
      await page.evaluate(({ path: nextPath, state: currentState, historyEntry: entry }) => {
        window.history.pushState({
          ...currentState,
          idx: (typeof currentState?.idx === 'number' ? currentState.idx : 0) + 1,
          key: `dirty-scope-${entry}`,
        }, '', nextPath)
        window.dispatchEvent(new PopStateEvent('popstate'))
      }, { historyEntry, path, state })
    }

    // The Project is Team-scoped, so this same-path aggregate entry uses the real Router history
    // state rather than a reload or a test-only navigation hook.
    let firstScopeDialogType: string | undefined
    let firstScopeDialogMessage: string | undefined
    const firstScopeDialogHandled = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        firstScopeDialogType = dialog.type()
        firstScopeDialogMessage = dialog.message()
        await dialog.dismiss()
        resolve()
      })
    })
    await pushRouteEntry('/projects/shared-launch/plan?mode=list')
    await firstScopeDialogHandled
    expect(firstScopeDialogType).toBe('confirm')
    expect(firstScopeDialogMessage).toContain('破棄')
    await expect(page).toHaveURL('/projects/shared-launch/plan?teamId=core-team&mode=list')
    await expect(coreTitle).toHaveValue('core-scope-draft')

    let secondScopeDialogType: string | undefined
    let secondScopeDialogMessage: string | undefined
    const secondScopeDialogHandled = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        secondScopeDialogType = dialog.type()
        secondScopeDialogMessage = dialog.message()
        await dialog.accept()
        resolve()
      })
    })
    await pushRouteEntry('/projects/shared-launch/plan?teamId=design-team&mode=list')
    await secondScopeDialogHandled
    expect(secondScopeDialogType).toBe('confirm')
    expect(secondScopeDialogMessage).toContain('破棄')
    await expect(page).toHaveURL('/projects/shared-launch/plan?teamId=design-team&mode=list')
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    await expect(page.getByText('core-scope-draft', { exact: true })).toHaveCount(0)

    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const designForm = page.getByTestId('create-task-form')
    const designTitle = designForm.locator('input[name="title"]')
    await designTitle.fill('design-scope-draft')

    await pushRouteEntry('/projects/shared-launch/plan?teamId=design-team&view=board&mode=list')
    await expect(page).toHaveURL('/projects/shared-launch/plan?teamId=design-team&view=board&mode=list')
    await expect(designTitle).toHaveValue('design-scope-draft')
  })

  for (const responseKind of ['success', 'auth'] as const) {
    test(`Team切替後に旧create ${responseKind} 応答を新画面へ反映しない`, async ({ page }) => {
      await mockAuthenticatedTaskPage(page, [], undefined, {
        projectMembersByProject: {
          'shared-launch': [
            {
              id: 'sato@example.com',
              email: 'sato@example.com',
              name: '佐藤 花子',
              role: 'member',
              updatedAt: '2026-06-08T00:00:00.000Z',
              workspaceStatus: 'active',
            },
          ],
        },
        teamWorkItemConfigurations: {
          'core-team': teamWorkItemConfigurationFixture,
          'design-team': teamWorkItemConfigurationFixture,
        },
        teamIssuesByTeam: {
          'core-team': [
            createStoredTeamIssue({
              assignedProjectId: 'shared-launch',
              id: 'core-create-scope-anchor',
              teamId: 'core-team',
              title: 'Core create scope anchor',
            }),
          ],
          'design-team': [
            createStoredTeamIssue({
              assignedProjectId: 'shared-launch',
              id: 'design-create-scope-anchor',
              teamId: 'design-team',
              title: 'Design create scope anchor',
            }),
          ],
        },
      })
      let releaseCreate: (() => void) | undefined
      let createArrived: (() => void) | undefined
      const createReleased = new Promise<void>((resolve) => {
        releaseCreate = resolve
      })
      let releaseReplacement: (() => void) | undefined
      let replacementArrived: (() => void) | undefined
      const replacementReleased = new Promise<void>((resolve) => {
        releaseReplacement = resolve
      })
      const replacementRequestArrived = new Promise<void>((resolve) => {
        replacementArrived = resolve
      })
      const createRequestArrived = new Promise<void>((resolve) => {
        createArrived = resolve
      })
      let createRequestCount = 0
      let replacementRequestCount = 0
      await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/u, async (route) => {
        if (route.request().method() !== 'POST') {
          await route.fallback()
          return
        }
        createRequestCount += 1
        createArrived?.()
        await createReleased
        if (responseKind === 'auth') {
          await route.fulfill({
            status: 401,
            json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
          })
          return
        }
        await route.fallback()
      })
      await page.route(/.*\/api\/teams\/design-team\/issues(?:\?.*)?$/u, async (route) => {
        if (route.request().method() === 'POST') {
          replacementRequestCount += 1
          replacementArrived?.()
          await replacementReleased
        }
        await route.fallback()
      })

      await page.goto('/projects/shared-launch/plan?teamId=core-team&mode=list')
      await page.getByRole('button', { name: '新規タスク', exact: true }).click()
      const createForm = page.getByTestId('create-task-form')
      await createForm.locator('input[name="title"]').fill(`old-${responseKind}-create`)
      await createForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
      await createForm.getByRole('button', { name: '登録', exact: true }).click()
      await createRequestArrived

      const historyState = await page.evaluate(() => window.history.state)
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('破棄')
        await dialog.accept()
      })
      await page.evaluate(({ state }) => {
        window.history.pushState({
          ...state,
          idx: (typeof state?.idx === 'number' ? state.idx : 0) + 1,
          key: 'create-scope-switch',
        }, '', '/projects/shared-launch/plan?teamId=design-team&mode=list')
        window.dispatchEvent(new PopStateEvent('popstate'))
      }, { state: historyState })
      await expect(page).toHaveURL('/projects/shared-launch/plan?teamId=design-team&mode=list')
      await page.getByRole('button', { name: '新規タスク', exact: true }).click()
      const replacementForm = page.getByTestId('create-task-form')
      await replacementForm.locator('input[name="title"]').fill(`new-${responseKind}-create`)
      await replacementForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
      const replacementResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/teams/design-team/issues',
      )
      await replacementForm.getByRole('button', { name: '登録', exact: true }).click()
      await replacementRequestArrived

      const createResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/teams/core-team/issues',
      )
      releaseCreate?.()
      const completedCreateResponse = await createResponse
      await completedCreateResponse.finished()
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))

      await expect(page).toHaveURL('/projects/shared-launch/plan?teamId=design-team&mode=list')
      await expect(page).not.toHaveURL(/\/login\?returnTo=/u)
      await expect(page.getByText(`old-${responseKind}-create`, { exact: true })).toHaveCount(0)
      await expect(page.getByTestId('task-action-feedback')).toHaveCount(0)
      await expect(replacementForm.locator('button[type="submit"]')).toBeDisabled()
      expect(replacementRequestCount).toBe(1)
      releaseReplacement?.()
      const completedReplacementResponse = await replacementResponse
      await completedReplacementResponse.finished()
      await expect(page).toHaveURL(/(?=.*teamId=design-team)(?=.*issueId=)/u)
      await expect(page.getByTestId('create-task-form')).toHaveCount(0)
      await expect(page.getByTestId('task-detail-pane')).toContainText(`new-${responseKind}-create`)
      expect(createRequestCount).toBe(1)
      expect(replacementRequestCount).toBe(1)
    })
  }

  for (const returnBeforeDetailCompletes of [false, true]) {
    test(`同じ issueId の Team 切り替え履歴は ${returnBeforeDetailCompletes ? '遅延中の戻るでも元の詳細と操作フォーカスを保つ' : 'Back/Forward で Team ごとの詳細フォーカスを戻す'}`, async ({ page }) => {
      const coreIssue = createStoredTeamIssue({
        assignedProjectId: 'shared-launch',
        description: 'core team history detail',
        id: 'duplicate-issue',
        teamId: 'core-team',
        title: 'Core shared duplicate',
      })
      const designIssue = createStoredTeamIssue({
        assignedProjectId: 'shared-launch',
        description: 'design team history detail',
        id: 'duplicate-issue',
        teamId: 'design-team',
        title: 'Design shared duplicate',
      })
      await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
        teamIssuesByTeam: {
          'core-team': [coreIssue],
          'design-team': [designIssue],
        },
      })

      let releaseDesignDetail: (() => void) | undefined
      let designDetailRequestStarted: (() => void) | undefined
      const designDetailRequestGate = new Promise<void>((resolve) => {
        releaseDesignDetail = resolve
      })
      const designDetailRequestSeen = new Promise<void>((resolve) => {
        designDetailRequestStarted = resolve
      })
      await page.route(/\/api\/teams\/design-team\/issues\/duplicate-issue(?:\?.*)?$/u, async (route) => {
        if (route.request().method() === 'GET') {
          designDetailRequestStarted?.()
          await designDetailRequestGate
        }
        await route.fallback()
      })

      await page.goto('/projects/shared-launch/plan?mode=list')
      const duplicateRows = page.getByTestId('task-row-duplicate-issue')
      const coreRow = duplicateRows.filter({ hasText: coreIssue.title })
      const coreOpener = coreRow.getByTestId('task-open-detail-duplicate-issue')

      await coreOpener.focus()
      await page.keyboard.press('Enter')
      await expect(page).toHaveURL(/(?=.*teamId=core-team)(?=.*issueId=duplicate-issue)/u)
      const coreHeading = page.getByTestId('task-detail-pane').getByRole('heading', {
        name: coreIssue.title,
      })
      await expect(coreHeading).toBeFocused()

      const designDetailResponse = page.waitForResponse((response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/teams/design-team/issues/duplicate-issue' &&
        response.status() === 200,
      )
      // The Project view is scoped to the selected Team, so the Design row is
      // intentionally removed after Core is selected. Seed the next browser
      // entry with the same SPA history state instead of reloading or adding a
      // test-only navigation hook; the real Core row opener built the first entry.
      const currentHistoryState = await page.evaluate(() => window.history.state)
      await page.evaluate(({ path, state }) => {
        window.history.pushState({
          ...state,
          idx: (typeof state?.idx === 'number' ? state.idx : 0) + 1,
          key: 'same-id-design-history',
        }, '', path)
        window.dispatchEvent(new PopStateEvent('popstate'))
      }, {
        path: '/projects/shared-launch/plan?issueId=duplicate-issue&teamId=design-team',
        state: currentHistoryState,
      })
      await expect(page).toHaveURL(/(?=.*teamId=design-team)(?=.*issueId=duplicate-issue)/u)
      await designDetailRequestSeen

      if (returnBeforeDetailCompletes) {
        await page.goBack()
        await expect(page).toHaveURL(/(?=.*teamId=core-team)(?=.*issueId=duplicate-issue)/u)
        await expect(coreHeading).toBeFocused()
        const searchbox = page.getByRole('searchbox', { name: '検索...' })
        await searchbox.focus()
        releaseDesignDetail?.()
        const completedDesignDetailResponse = await designDetailResponse
        await completedDesignDetailResponse.finished()
        await page.evaluate(() => new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }))
        await expect(page).toHaveURL(/(?=.*teamId=core-team)(?=.*issueId=duplicate-issue)/u)
        await expect(coreHeading).toBeVisible()
        await expect(searchbox).toBeFocused()
        await expect(page.getByTestId('task-detail-pane')).toContainText(coreIssue.description)
        return
      }

      releaseDesignDetail?.()
      const completedDesignDetailResponse = await designDetailResponse
      await completedDesignDetailResponse.finished()
      const designHeading = page.getByTestId('task-detail-pane').getByRole('heading', {
        name: designIssue.title,
      })
      await expect(designHeading).toBeFocused()

      await page.goBack()
      await expect(page).toHaveURL(/(?=.*teamId=core-team)(?=.*issueId=duplicate-issue)/u)
      await expect(coreHeading).toBeFocused()
      await page.goForward()
      await expect(page).toHaveURL(/(?=.*teamId=design-team)(?=.*issueId=duplicate-issue)/u)
      await expect(designHeading).toBeFocused()
    })
  }

  test('Issue #866: Team を指定せずに複数 Team が持つ計画タブを開くと URL に一覧を書き、コピーしたリンクも一覧を開く', async ({
    page,
  }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures)

    await page.goto('/projects/shared-launch/plan')

    await expect(page).toHaveURL('/projects/shared-launch/plan?mode=list')
    await expect(page.getByTestId('task-detail-pane')).toBeVisible()
    await expect(page.getByTestId('plan-include-completed')).toHaveCount(0)
  })

  test('teamId のない曖昧な issueId deep-link は Team Issue 詳細 API を呼ばず aggregate URL へ戻す', async ({
    page,
  }) => {
    const teamScopedIssueRequestPaths: string[] = []

    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname

      if (/^\/api\/teams\/(?:core-team|design-team)\/issues(?:\/|$)/.test(pathname)) {
        teamScopedIssueRequestPaths.push(pathname)
      }
    })

    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            description: 'core ambiguous detail',
            id: 'ambiguous-issue',
            workflowStatusId: 'in-progress',
            teamId: 'core-team',
            title: 'Core ambiguous issue',
          }),
        ],
        'design-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            description: 'design ambiguous detail',
            id: 'ambiguous-issue',
            workflowStatusId: 'review',
            teamId: 'design-team',
            title: 'Design ambiguous issue',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?issueId=ambiguous-issue')

    await expect(page).toHaveURL('/projects/shared-launch/plan?mode=list')
    await expect(page.getByTestId('task-row-ambiguous-issue')).toHaveCount(2)
    await expect(
      page.getByRole('button', { exact: true, name: 'タスク詳細: Core ambiguous issue' }),
    ).toBeVisible()
    await expect(
      page.getByRole('button', { exact: true, name: 'タスク詳細: Design ambiguous issue' }),
    ).toBeVisible()
    const emptyDetailPane = page.getByTestId('task-detail-pane')
    await expect(emptyDetailPane).toContainText('タスクを選択すると詳細を確認できます。')
    await expect(emptyDetailPane).not.toContainText('Core ambiguous issue')
    await expect(emptyDetailPane).not.toContainText('Design ambiguous issue')
    expect(teamScopedIssueRequestPaths).toEqual([])

    await page.getByRole('button', { exact: true, name: 'タスク詳細: Design ambiguous issue' }).click()

    await expect.poll(() => {
      const url = new URL(page.url())
      return {
        issueId: url.searchParams.get('issueId'),
        pathname: url.pathname,
        teamId: url.searchParams.get('teamId'),
      }
    }).toEqual({
      issueId: 'ambiguous-issue',
      pathname: '/projects/shared-launch/plan',
      teamId: 'design-team',
    })
    await expect(
      page.getByTestId('task-detail-pane').locator('textarea[name="description"]'),
    ).toHaveValue('design ambiguous detail')
    expect(
      teamScopedIssueRequestPaths.some((path) =>
        path === '/api/teams/design-team/issues/ambiguous-issue',
      ),
    ).toBe(true)
    expect(
      teamScopedIssueRequestPaths.some((path) => path.startsWith('/api/teams/core-team/issues')),
    ).toBe(false)
  })

  test('teamId のない共有 Project URL は全 Team の Issue を保持する', async ({ page }) => {
    const requestedConfigurationTeamIds: string[] = []

    page.on('request', (request) => {
      const match = new URL(request.url()).pathname.match(
        /^\/api\/teams\/([^/]+)\/work-item-configuration$/,
      )

      if (match?.[1]) {
        requestedConfigurationTeamIds.push(decodeURIComponent(match[1]))
      }
    })

    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      projectNamesByTeam: {
        'core-team': { 'shared-launch': 'Core shared launch' },
        'design-team': { 'shared-launch': 'Design shared launch' },
      },
      teamExpandedById: {
        'core-team': false,
        'design-team': false,
      },
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'core-shared-issue',
            teamId: 'core-team',
            title: 'Core shared issue',
          }),
        ],
        'design-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'design-shared-issue',
            teamId: 'design-team',
            title: 'Design shared issue',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?mode=list')

    await expect(page.getByTestId('task-row-core-shared-issue')).toBeVisible()
    await expect(page.getByTestId('task-row-design-shared-issue')).toBeVisible()
    await expect(page.getByTestId('tasks-heading')).toHaveText('shared-launch')
    await expect(page.getByLabel('プロジェクトのパンくずリスト')).toContainText(
      'プロジェクト',
    )
    await expect(page.getByLabel('プロジェクトのパンくずリスト')).not.toContainText(
      'コアチーム',
    )
    const coreTeamGroup = page.getByTestId('sidebar-team-core-team').first()

    await expect(coreTeamGroup).toBeVisible()
    await expect(page.getByTestId('sidebar-team-design-team')).toHaveCount(0)
    await expect(coreTeamGroup.locator('[aria-current="page"]')).toHaveCount(0)
    await expect(page.getByRole('button', {
      name: 'コアチーム',
      exact: true,
    })).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByRole('button', { name: '新規タスク' })).toHaveCount(0)
    await expect.poll(() => [...new Set(requestedConfigurationTeamIds)].sort()).toEqual([
      'core-team',
      'design-team',
    ])
  })

  test('共有 Project の一部 Team configuration 取得失敗を明示し Work Item を保持する', async ({
    page,
  }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      failedWorkItemConfigurationTeamIds: ['core-team'],
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'core-configuration-unavailable',
            teamId: 'core-team',
            title: 'Core configuration unavailable',
            workflowStatusId: 'core-active',
          }),
        ],
        'design-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'design-configuration-available',
            teamId: 'design-team',
            title: 'Design configuration available',
            workflowStatusId: 'todo',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?mode=list')

    await expect(page.getByTestId('task-row-core-configuration-unavailable')).toBeVisible()
    await expect(page.getByTestId('task-row-design-configuration-available')).toBeVisible()
    await expect(page.getByTestId('project-configuration-error')).toContainText(
      'Work Item 設定を取得できませんでした。',
    )

    await page.getByRole('tab', { name: 'ボード', exact: true }).click()
    const unavailableColumn = page.getByTestId('project-task-configuration-unavailable-column')

    await expect(unavailableColumn).toContainText('Core configuration unavailable')
    await expect(page.getByTestId('project-task-column-design-team-default-todo')).toContainText(
      'Design configuration available',
    )
  })

  test('共有 Project は別 Team の configuration 取得失敗で正常な Work Item の更新を無効化しない', async ({
    page,
  }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      failedWorkItemConfigurationTeamIds: ['core-team'],
      teamIssuesByTeam: {
        'core-team': [],
        'design-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'design-editable-with-partial-failure',
            teamId: 'design-team',
            title: 'Design remains editable',
            workflowStatusId: 'todo',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?mode=list')

    const detailPane = page.getByTestId('task-detail-pane')

    await expect(detailPane).toContainText('Design remains editable')
    await expect(detailPane.locator('select[name="assignedProjectId"]')).toHaveValue(
      'shared-launch',
    )
    await expect(detailPane.getByRole('button', { name: '変更を保存' })).toBeEnabled()

    const updateRequestPromise = page.waitForRequest((request) =>
      request.method() === 'PATCH' &&
      new URL(request.url()).pathname ===
        '/api/teams/design-team/issues/design-editable-with-partial-failure',
    )

    await detailPane.getByRole('button', { name: '変更を保存' }).click()

    const updateBody = (await updateRequestPromise).postDataJSON() as {
      assignedProjectId?: string | null
    }

    expect(updateBody.assignedProjectId).toBe('shared-launch')
  })

  test('共有 Project の選択状態は Team-local な同一 Work Item ID を区別する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'same-local-id',
            teamId: 'core-team',
            title: 'Core same local ID',
          }),
        ],
        'design-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'same-local-id',
            teamId: 'design-team',
            title: 'Design same local ID',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?mode=list')

    const duplicateRows = page.getByTestId('task-row-same-local-id')
    const coreRow = duplicateRows.filter({ hasText: 'Core same local ID' })
    const designRow = duplicateRows.filter({ hasText: 'Design same local ID' })

    await coreRow.getByRole('checkbox', { name: 'Core same local ID' }).check()

    await expect(coreRow).toHaveAttribute('data-selected', 'true')
    await expect(designRow).toHaveAttribute('data-selected', 'false')
  })

  test('共有 Project はタスクがない Team の workflow 列も表示する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, [], undefined, {
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'core-only-shared-issue',
            title: 'Core only shared issue',
          }),
        ],
      },
    })

    await page.goto('/projects/shared-launch/plan?mode=list')
    await page.getByRole('tab', { name: 'ボード', exact: true }).click()

    await expect(page.getByTestId('project-task-column-core-team-default-todo')).toContainText(
      'コアチーム · 未着手',
    )
    const emptyDesignColumn = page.getByTestId('project-task-column-design-team-default-todo')

    await expect(emptyDesignColumn).toContainText('デザインチーム · 未着手')
    await expect(emptyDesignColumn).toContainText('この状態のタスクはありません。')
  })

  test('teamId のない共有 Project deep-link は選択 Issue の Team 設定と関連候補だけを詳細へ適用する', async ({
    page,
  }) => {
    const coreConfiguration = {
      ...teamWorkItemConfigurationFixture,
      scopeId: 'core-team',
      workflow: {
        ...teamWorkItemConfigurationFixture.workflow,
        id: 'core-shared-workflow',
        initialStatusId: 'core-active',
        statuses: [
          { id: 'core-active', name: 'Core configured', category: 'started', sortOrder: 0 },
        ],
        transitions: [],
      },
      customFields: [
        {
          id: 'core-context',
          name: 'Core-only field',
          type: 'text',
          sortOrder: 0,
          required: false,
        },
      ],
    } satisfies WorkItemConfiguration
    const designConfiguration = {
      ...teamWorkItemConfigurationFixture,
      scopeId: 'design-team',
      workflow: {
        ...teamWorkItemConfigurationFixture.workflow,
        id: 'design-shared-workflow',
        initialStatusId: 'design-active',
        statuses: [
          { id: 'design-active', name: 'Design configured', category: 'started', sortOrder: 0 },
        ],
        transitions: [],
      },
      customFields: [
        {
          id: 'design-context',
          name: 'Design-only field',
          type: 'text',
          sortOrder: 0,
          required: false,
        },
      ],
    } satisfies WorkItemConfiguration
    const requestedConfigurationTeamIds: string[] = []
    const requestedIssueListTeamIds: string[] = []

    page.on('request', (request) => {
      const pathname = new URL(request.url()).pathname
      const configurationMatch = pathname.match(
        /^\/api\/teams\/([^/]+)\/work-item-configuration$/,
      )
      const issueListMatch = pathname.match(/^\/api\/teams\/([^/]+)\/issues$/)

      if (configurationMatch?.[1]) {
        requestedConfigurationTeamIds.push(decodeURIComponent(configurationMatch[1]))
      }
      if (issueListMatch?.[1]) {
        requestedIssueListTeamIds.push(decodeURIComponent(issueListMatch[1]))
      }
    })

    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      projectNamesByTeam: {
        'core-team': { 'shared-launch': 'Core shared launch' },
        'design-team': { 'shared-launch': 'Design shared launch' },
      },
      teamExpandedById: {
        'core-team': false,
        'design-team': false,
      },
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            customFieldValues: { 'core-context': 'Core list value' },
            id: 'core-shared-issue',
            statusCategory: 'started',
            teamId: 'core-team',
            title: 'Core shared issue',
            workflowStatusId: 'core-active',
          }),
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'core-relation-candidate',
            teamId: 'core-team',
            title: 'Core relation candidate',
            workflowStatusId: 'core-active',
          }),
        ],
        'design-team': [
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            customFieldValues: { 'design-context': 'Design detail value' },
            description: 'design team selected detail',
            id: 'design-selected-issue',
            statusCategory: 'started',
            teamId: 'design-team',
            title: 'Design selected issue',
            workflowStatusId: 'design-active',
          }),
          createStoredTeamIssue({
            assignedProjectId: 'shared-launch',
            id: 'design-relation-candidate',
            teamId: 'design-team',
            title: 'Design relation candidate',
            workflowStatusId: 'design-active',
          }),
        ],
      },
      teamWorkItemConfigurations: {
        'core-team': coreConfiguration,
        'design-team': designConfiguration,
      },
    })

    await page.goto('/projects/shared-launch/plan?issueId=design-selected-issue')

    const coreRow = page.getByTestId('task-row-core-shared-issue')
    const designRow = page.getByTestId('task-row-design-selected-issue')
    const detailPane = page.getByTestId('task-detail-pane')

    await expect(coreRow).toBeVisible()
    await expect(designRow).toBeVisible()
    await expect(page.getByTestId('tasks-heading')).toHaveText('Design shared launch')
    const breadcrumb = page.getByLabel('プロジェクトのパンくずリスト')

    await expect(breadcrumb).toContainText('デザインチーム')
    await expect(breadcrumb).toContainText('Design shared launch')
    await expect(page.getByTestId('sidebar-team-core-team')).toHaveCount(0)
    await expect(page.getByTestId('sidebar-team-design-team').first()).toBeVisible()
    await expect(page.getByRole('button', {
      name: 'デザインチーム',
      exact: true,
    })).toHaveAttribute('aria-expanded', 'false')
    await expect(coreRow).toContainText('Core configured')
    await expect(designRow).toContainText('Design configured')
    await expect(detailPane.locator('textarea[name="description"]')).toHaveValue(
      'design team selected detail',
    )
    await expect(detailPane.locator('select[name="workflowStatusId"]')).toHaveValue(
      'design-active',
    )
    await expect(detailPane.getByText('Design-only field')).toBeVisible()
    await expect(detailPane.getByText('Core-only field')).toHaveCount(0)
    await expect(detailPane.getByLabel('対象 Work Item').locator('option')).toHaveText([
      'Design relation candidate',
    ])
    await expect.poll(() => [...new Set(requestedConfigurationTeamIds)].sort()).toEqual([
      'core-team',
      'design-team',
    ])
    await expect.poll(() => [...new Set(requestedIssueListTeamIds)]).toEqual([
      'design-team',
    ])

    const statusFilterButton = page.getByRole('button', { name: 'ステータス', exact: true })

    await statusFilterButton.click()
    await expect(page.getByRole('menuitemradio', {
      name: 'コアチーム · Core configured',
    })).toBeVisible()
    await expect(page.getByRole('menuitemradio', {
      name: 'デザインチーム · Design configured',
    })).toBeVisible()
    await statusFilterButton.click()
    await page.getByRole('tab', { name: 'ボード', exact: true }).click()
    await expect(page.getByTestId('project-task-column-core-team-default-core-active')).toContainText(
      'Core configured',
    )
    await expect(page.getByTestId('project-task-column-design-team-default-design-active')).toContainText(
      'Design configured',
    )
  })

  test('Workspace 直下ルート間の遷移でサイドバーの折りたたみ状態を保持する', async ({ page }) => {
    await page.goto('/home')
    const homeSidebar = await expectWorkspaceRouteShell(page, 'ホーム')

    await homeSidebar.getByRole('button', { name: 'サイドバーを折りたたむ' }).click()
    await expect(homeSidebar).toHaveAttribute('data-collapsed', 'true')

    await homeSidebar.getByRole('button', { name: 'ヘルプ', exact: true }).click()
    await expect(page).toHaveURL('/help')

    const myTasksSidebar = await expectWorkspaceRouteShell(page, 'ヘルプ')

    await expect(myTasksSidebar).toHaveAttribute('data-collapsed', 'true')
    await myTasksSidebar.getByRole('button', { name: 'サイドバーを展開する' }).click()
    await expect(myTasksSidebar).toHaveAttribute('data-collapsed', 'false')
    await expect(myTasksSidebar.getByRole('button', {
      name: 'コアチーム',
      exact: true,
    })).toBeVisible()
  })

  test('チーム概要では選択チームのプロジェクトタスクだけを集計する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: {
        'core-team': [
          createStoredTeamIssue({
            id: 'core-shared-launch-risk',
            title: 'コアチームだけの共通ローンチ確認',
            assignedProjectId: 'shared-launch',
            priority: 'high',
            workflowStatusId: 'review',
            teamId: 'core-team',
          }),
        ],
      },
    })

    await page.goto('/teams/design-team/overview')
    await expectWorkspaceRouteShell(page, 'デザインチーム の概要')

    await expect(page.getByTestId('team-overview-projects').locator('p').last()).toHaveText('2')
    await expect(page.getByTestId('team-overview-open-tasks').locator('p').last()).toHaveText('0')
    await expect(page.getByTestId('team-overview-blocked').locator('p').last()).toHaveText('0')
    await expect(page.getByTestId('team-overview-project-table')).toBeVisible()

    const brandRefreshRow = page.getByTestId('team-overview-project-brand-refresh')

    await expect(brandRefreshRow).toContainText('ブランド刷新')
    await expect(brandRefreshRow).toContainText('0%')
    await expect(brandRefreshRow).toContainText('次の対応はありません')

    await brandRefreshRow.getByRole('button', { name: 'プロジェクトを開く' }).click()
    // Opening a Project from a Team view starts at its overview (#341).
    await expect(page).toHaveURL(/\/projects\/brand-refresh\/overview\?teamId=design-team$/)
  })

  test('Issue #869: チームメンバー画面で休暇と仮の割り当ての影響、6 週間の稼働、役割の不足を確認できる', async ({ page }) => {
    const statusChanges: unknown[] = []
    await page.route('**/api/workspace/calendar-settings', async (route) => {
      await route.fulfill({ json: { fiscalYearStartMonth: 4, weekStartDay: 1 } })
    })
    await page.route(/.*\/api\/teams\/core-team\/workload(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url())
      const fromDate = url.searchParams.get('from') ?? ''
      /** Returns the first date of a shown week. */
      const weekStart = (index: number) => {
        const date = new Date(`${fromDate}T12:00:00Z`)
        date.setUTCDate(date.getUTCDate() + index * 7)
        return date.toISOString().slice(0, 10)
      }
      const day = { enabled: true, minutes: 480 }
      const off = { enabled: false, minutes: 0 }
      /** Creates six weekly cells with 40h capacity, overriding some weeks. */
      const cells = (overrides: Record<number, object>) => Array.from({ length: 6 }, (_, index) => ({
        fromDate: weekStart(index), toDate: weekStart(index), label: weekStart(index),
        capacityMinutes: 2400, allocatedMinutes: 600, tentativeAllocatedMinutes: 0,
        plannedEffortMinutes: 0, actualMinutes: 0, remainingEffortMinutes: 0, utilizationPercent: 25,
        varianceMinutes: 0, status: 'under', ...overrides[index],
      }))
      /** Creates a member summary for the mocked workload. */
      const member = (memberId: string, displayName: string, role: string, overrides: Record<number, object>, absences: object[] = []) => ({
        memberId, displayName, role, skills: [], timeZone: 'Asia/Tokyo',
        schedule: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: off, sunday: off },
        holidays: [], profileRevision: 1, timeOff: [], tentativeAssignmentCells: {}, cells: cells(overrides),
        absences,
        capacityMinutes: 14_400, allocatedMinutes: 3600, plannedEffortMinutes: 0, actualMinutes: 0, remainingEffortMinutes: 0, overloaded: false,
      })
      const assignmentBase = {
        workspaceId: 'workspace-1', teamId: 'core-team', skillIds: [], plannedEffortMinutes: 0, confidential: false,
        revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }
      await route.fulfill({
        json: {
          schemaVersion: 1, workspaceId: 'workspace-1', teamId: 'core-team', fromDate, toDate: weekStart(6),
          granularity: 'week',
          weekStartDay: 1,
          members: [
            member('demo@example.com', 'Demo User', 'Dev', { 1: { capacityMinutes: 1920, allocatedMinutes: 2100 } }, [
              { fromDate: weekStart(1), toDate: weekStart(1), minutes: 480, days: [{ date: weekStart(1), minutes: 480 }] },
            ]),
            {
              ...member('sato@example.com', '佐藤 花子', 'QA', { 0: { allocatedMinutes: 2700, tentativeAllocatedMinutes: 600 } }),
              tentativeAssignmentCells: { 'tentative-work': [600, 0, 0, 0, 0, 0] },
            },
          ],
          requests: [{
            id: 'qa-request', workspaceId: 'workspace-1', teamId: 'core-team', title: '回帰テスト', role: 'QA', skillIds: [],
            fromDate: weekStart(2), toDate: weekStart(2), requestedMinutes: 2400, confidential: false, status: 'open',
            revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
          }],
          assignments: [
            { ...assignmentBase, id: 'leave-work', memberId: 'demo@example.com', workItemId: 'CORE-7', fromDate: weekStart(1), toDate: weekStart(1), allocationMinutes: 480, status: 'confirmed' },
            { ...assignmentBase, id: 'tentative-work', memberId: 'sato@example.com', workItemId: 'CORE-9', fromDate: weekStart(0), toDate: weekStart(0), allocationMinutes: 600, status: 'tentative' },
          ],
          redactedAssignmentCount: 0, redactedRequestCount: 0, unassignedRequestCells: { 'qa-request': [{ fromDate: weekStart(2), toDate: weekStart(2), minutes: 2400 }] },
          revision: 3, generatedAt: '2026-12-01T00:00:00.000Z',
          viewer: { memberId: 'demo@example.com', canManage: true },
        },
      })
    })
    await page.route(/.*\/api\/teams\/core-team\/workload\/assignments\/tentative-work$/, async (route) => {
      statusChanges.push(route.request().postDataJSON())
      await route.fulfill({ status: 500, json: { message: 'stop here' } })
    })

    await page.goto('/teams/core-team/members')
    const sidebar = await expectWorkspaceRouteShell(page, 'コアチーム のメンバー')
    await expect(
      sidebar
        .getByTestId('sidebar-team-core-team')
        .getByRole('button', { name: 'メンバー', exact: true }),
    ).toHaveAttribute('aria-current', 'page')

    const impacts = page.getByTestId('team-capacity-impact')
    await expect(impacts).toHaveCount(2)
    const timeOff = impacts.filter({ hasText: 'Demo User' })
    await expect(timeOff).toContainText('休暇')
    await expect(timeOff).toContainText('の週が超過。割り当てを見直す')
    await expect(timeOff).toContainText('CORE-7')
    await expect(timeOff.getByRole('button', { name: '担当を変える' })).toBeVisible()
    const tentative = impacts.filter({ hasText: 'CORE-9' })
    await expect(tentative).toContainText('確定すると')

    const table = page.getByTestId('team-capacity-table')
    await expect(table.getByTestId('team-capacity-row')).toHaveCount(3)
    // Directory members without working hours still get a row, after the members with a schedule.
    await expect(table.getByTestId('team-capacity-row').nth(2)).toContainText('勤務時間が未設定')
    await expect(table.getByTestId('team-capacity-row').filter({ hasText: '佐藤 花子' })).toContainText('45 / 40h')
    await expect(table.getByTestId('team-capacity-time-off')).toContainText('休暇 8h')

    const qa = page.getByTestId('team-capacity-role').first()
    await expect(qa).toContainText('QA')
    await expect(qa).toContainText('6 週間で 10h 不足')

    await tentative.getByRole('button', { name: '確定する' }).click()
    await expect.poll(() => statusChanges.length).toBe(1)
    await expect(page.getByRole('alert').filter({ hasText: '割り当てを保存できませんでした。' })).toBeVisible()

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(table).toBeHidden()
    await expect(page.getByTestId('team-capacity-list')).toBeVisible()
    await expect(timeOff.getByRole('button', { name: '担当を変える' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  })

  test('Issue #869: 週の開始曜日が読み込みの間に変わったら、空の週を出さずに再試行で読み直し、設定の読み取り失敗からも戻れる', async ({ page }) => {
    // The Workspace week start changed to Sunday after the page read Monday from the settings.
    let calendarReads = 0
    const workloadReads: string[] = []
    await page.route('**/api/workspace/calendar-settings', async (route) => {
      calendarReads += 1
      // The second read fails, so the screen keeps offering a retry until the settings load again.
      if (calendarReads === 2) {
        await route.fulfill({ status: 503, json: { message: 'unavailable' } })
        return
      }
      await route.fulfill({ json: { fiscalYearStartMonth: 4, weekStartDay: calendarReads === 1 ? 1 : 0 } })
    })
    await page.route(/.*\/api\/teams\/core-team\/workload(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url())
      const fromDate = url.searchParams.get('from') ?? ''
      workloadReads.push(fromDate)
      const day = { enabled: true, minutes: 480 }
      const off = { enabled: false, minutes: 0 }
      await route.fulfill({
        json: {
          schemaVersion: 1, workspaceId: 'workspace-1', teamId: 'core-team', fromDate, toDate: url.searchParams.get('to') ?? '',
          granularity: 'week',
          weekStartDay: 0,
          members: [{
            memberId: 'demo@example.com', displayName: 'Demo User', role: 'Dev', skills: [], timeZone: 'Asia/Tokyo',
            schedule: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: off, sunday: off },
            holidays: [], profileRevision: 1, timeOff: [], tentativeAssignmentCells: {}, absences: [],
            cells: Array.from({ length: 6 }, (_, index) => {
              const date = new Date(`${fromDate}T12:00:00Z`)
              date.setUTCDate(date.getUTCDate() + index * 7)
              const weekFrom = date.toISOString().slice(0, 10)
              return {
                fromDate: weekFrom, toDate: weekFrom, label: weekFrom, capacityMinutes: 2400, allocatedMinutes: 600,
                tentativeAllocatedMinutes: 0, plannedEffortMinutes: 0, actualMinutes: 0, remainingEffortMinutes: 0,
                utilizationPercent: 25, varianceMinutes: 1800, status: 'under',
              }
            }),
            capacityMinutes: 14_400, allocatedMinutes: 3600, plannedEffortMinutes: 0, actualMinutes: 0, remainingEffortMinutes: 0, overloaded: false,
          }],
          requests: [], assignments: [], redactedAssignmentCount: 0, redactedRequestCount: 0, unassignedRequestCells: {},
          revision: 1, generatedAt: '2026-12-01T00:00:00.000Z',
          viewer: { memberId: 'demo@example.com', canManage: true },
        },
      })
    })

    await page.goto('/teams/core-team/members')
    await expectWorkspaceRouteShell(page, 'コアチーム のメンバー')

    const error = page.getByRole('alert').filter({ hasText: 'Workspace の週の始まりが変わりました。' })
    await expect(error).toBeVisible()
    await expect(page.getByTestId('team-capacity-table')).toBeHidden()
    // The mismatch is not read again on its own.
    expect(workloadReads).toHaveLength(1)

    await error.getByRole('button', { name: '再試行' }).click()
    // The failed settings read replaces the week start message, so the second retry follows the failure.
    const settingsError = page.getByRole('alert').filter({ hasText: '負荷データを読み込めませんでした。' })
    await expect(settingsError).toBeVisible()
    await expect(error).toBeHidden()
    await expect(page.getByTestId('team-capacity-table')).toBeHidden()

    await settingsError.getByRole('button', { name: '再試行' }).click()
    const table = page.getByTestId('team-capacity-table')
    await expect(table.getByTestId('team-capacity-row').filter({ hasText: 'Demo User' })).toContainText('10 / 40h')
    await expect(settingsError).toBeHidden()
    expect(calendarReads).toBe(3)
    // After the settings are read again, the six weeks start on Sunday.
    expect(workloadReads.some((fromDate) => new Date(`${fromDate}T12:00:00Z`).getUTCDay() === 0)).toBe(true)
  })

  test('Issue #344: 登録簿を編集できない人には Work Item のリスクの登録を出さず、確認できないときは再読み込みを出す', async ({ page }) => {
    await page.route(/.*\/api\/teams\/core-team\/issues\/wireframe\/context-items(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({
        json: {
          schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
          items: [{
            schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
            id: 'context-risk',
            teamId: 'core-team',
            workItemId: 'wireframe',
            kind: 'risk',
            state: 'active',
            title: 'デザイン確認が遅れる',
            body: '',
            mentionMemberKeys: [],
            createdBy: { id: 'demo@example.com', displayName: 'Demo User' },
            createdAt: '2026-08-09T01:20:00.000Z',
            updatedBy: { id: 'demo@example.com', displayName: 'Demo User' },
            updatedAt: '2026-08-09T01:20:00.000Z',
            revision: 1,
          } satisfies CuratedContextItem],
          capabilities: { canCreate: true, canEdit: true, canReplace: true, canAcceptResolution: true },
        },
      })
    })
    // The first read fails and the retry answers read-only.
    const answers: { status: number, canEdit?: boolean }[] = [{ status: 503 }, { status: 200, canEdit: false }]
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log$/, async (route) => {
      const answer = answers.shift() ?? { status: 200, canEdit: true }
      if (answer.status !== 200) {
        await route.fulfill({ status: answer.status, json: { error: 'Unavailable' } })
        return
      }
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries: [], viewer: { canEdit: answer.canEdit } } })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const panel = page.getByTestId('issue-collaboration-panel')
    await panel.getByRole('tab', { name: /判断/ }).click()
    await expect(panel.getByText('デザイン確認が遅れる')).toBeVisible()
    await expect(panel.getByRole('alert').filter({ hasText: 'Project のリスクに登録できるか確認できませんでした。' })).toBeVisible()
    await expect(panel.getByTestId('context-promote-risk')).toHaveCount(0)
    await panel.getByRole('button', { name: '再読み込み' }).click()
    await expect(panel.getByRole('alert').filter({ hasText: '確認できませんでした' })).toHaveCount(0)
    await expect(panel.getByTestId('context-promote-risk')).toHaveCount(0)
  })

  test('Issue #344: Work Item のリスクを Project のリスクに登録し、登録簿を開ける', async ({ page }) => {
    const riskItem = {
      schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
      id: 'context-risk',
      teamId: 'core-team',
      workItemId: 'wireframe',
      kind: 'risk',
      state: 'active',
      title: 'デザイン確認が遅れる',
      body: 'レビュー担当が休暇に入る。',
      mentionMemberKeys: [],
      createdBy: { id: 'demo@example.com', displayName: 'Demo User' },
      createdAt: '2026-08-09T01:20:00.000Z',
      updatedBy: { id: 'demo@example.com', displayName: 'Demo User' },
      updatedAt: '2026-08-09T01:20:00.000Z',
      revision: 1,
    } satisfies CuratedContextItem
    await page.route(/.*\/api\/teams\/core-team\/issues\/wireframe\/context-items(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      await route.fulfill({
        json: {
          schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
          items: [riskItem],
          capabilities: { canCreate: true, canEdit: true, canReplace: true, canAcceptResolution: true },
        },
      })
    })
    const created: unknown[] = []
    let entries: Record<string, unknown>[] = []
    await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/raid-log(\/entries)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON() as { entry: Record<string, unknown> }
        created.push(body)
        const entry = { ...body.entry, id: 'risk-promoted', revision: 1, createdAt: '2026-08-09T02:00:00.000Z', updatedAt: '2026-08-09T02:00:00.000Z' }
        entries = [entry]
        await route.fulfill({ status: 201, json: { teamId: 'core-team', projectId: 'refero', entry } })
        return
      }
      await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', entries, viewer: { canEdit: true } } })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const panel = page.getByTestId('issue-collaboration-panel')
    await panel.getByRole('tab', { name: /判断/ }).click()
    await panel.getByTestId('context-promote-risk').click()
    await expect(panel.getByRole('status').filter({ hasText: 'Project のリスクに登録しました。' })).toBeVisible()
    expect(created).toEqual([{
      entry: {
        kind: 'risk',
        title: 'デザイン確認が遅れる',
        description: 'レビュー担当が休暇に入る。',
        probability: 3,
        impact: 3,
        relatedWorkItemIds: ['wireframe'],
        status: 'open',
      },
    }])

    // The log link leaves the Work Item screen, so an unsent comment asks first.
    await panel.getByRole('tab', { name: /タイムライン/ }).click()
    await page.locator('textarea[name="body"]').fill('登録簿へ移る前のコメント下書き')
    await panel.getByRole('tab', { name: /判断/ }).click()
    const declined = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        expect(dialog.message()).toContain('コメント')
        await dialog.dismiss()
        resolve()
      })
    })
    await Promise.all([panel.getByRole('link', { name: '登録簿を開く' }).click(), declined])
    await expect(page).toHaveURL(/\/projects\/refero\/plan\?teamId=core-team&issueId=wireframe/)
    await expect(panel).toBeVisible()
    // Declining keeps the unsent comment.
    await panel.getByRole('tab', { name: /タイムライン/ }).click()
    await expect(page.locator('textarea[name="body"]')).toHaveValue('登録簿へ移る前のコメント下書き')
    await panel.getByRole('tab', { name: /判断/ }).click()
    const accepted = new Promise<void>((resolve) => {
      page.once('dialog', async (dialog) => {
        await dialog.accept()
        resolve()
      })
    })
    await Promise.all([panel.getByRole('link', { name: '登録簿を開く' }).click(), accepted])
    await expect(page.getByTestId('project-raid-log-entry')).toContainText('デザイン確認が遅れる')
    await expect(page).toHaveURL('/projects/refero/records?teamId=core-team')
  })

  test('Issue #192 の共同作業タブで判断のページング、採用解決策、利用不能な情報源を操作できる', async ({ page }) => {
    const contextItems = [
      {
        schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
        id: 'context-current',
        teamId: 'core-team',
        workItemId: 'wireframe',
        kind: 'decision',
        state: 'accepted',
        title: 'モバイルでは操作を固定フッターへ置く',
        body: '主要操作は狭い詳細ペインでも常に見える位置へ置きます。',
        source: {
          kind: 'comment',
          sourceId: 'reply-1',
          containerId: 'root-1',
          originalBody: '固定フッターなら狭い画面でも操作を見失いません。',
          quote: { text: '狭い画面でも操作を見失いません' },
          permalink: '?commentId=reply-1&rootCommentId=root-1',
          actor: { id: 'sato@example.com', displayName: '佐藤 花子' },
          occurredAt: '2026-08-09T01:10:00.000Z',
          capturedRevision: 1,
          currentRevision: 1,
          availability: 'available',
        },
        mentionMemberKeys: [],
        createdBy: { id: 'demo@example.com', displayName: 'Demo User' },
        createdAt: '2026-08-09T01:20:00.000Z',
        updatedBy: { id: 'demo@example.com', displayName: 'Demo User' },
        updatedAt: '2026-08-09T01:20:00.000Z',
        revision: 1,
      },
      {
        schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
        id: 'context-unavailable',
        teamId: 'core-team',
        workItemId: 'wireframe',
        kind: 'risk',
        state: 'active',
        title: '顧客チャットのアクセス権が失われた',
        body: '出典の状態を明示し、現在参照できない内容へ誘導しません。',
        source: {
          kind: 'external-chat',
          sourceId: 'external-message-42',
          containerId: 'customer-channel',
          originalBody: 'E2E_SECRET_ORIGINAL',
          quote: { text: 'E2E_SECRET_QUOTE' },
          permalink: 'https://example.invalid/sensitive-message-42',
          actor: {
            id: 'external-participant',
            displayName: 'Research participant',
          },
          occurredAt: '2026-08-08T04:00:00.000Z',
          capturedRevision: '1717556400.000100',
          availability: 'permission-lost',
          availabilityReason: '接続済みアカウントの権限が失われました。',
        },
        mentionMemberKeys: [],
        createdBy: { id: 'demo@example.com', displayName: 'Demo User' },
        createdAt: '2026-08-08T05:00:00.000Z',
        updatedBy: { id: 'demo@example.com', displayName: 'Demo User' },
        updatedAt: '2026-08-08T05:00:00.000Z',
        revision: 1,
      },
    ] satisfies CuratedContextItem[]
    let acceptedSummary: string | undefined
    let threadResolved = false
    let requestedSecondContextPage = false

    await page.route(
      /.*\/api\/teams\/core-team\/issues\/wireframe\/collaboration(?:\?.*)?$/,
      async (route) => {
        await route.fulfill({
          json: {
            comments: [
              {
                id: 'root-1',
                rootCommentId: 'root-1',
                authorMemberKey: 'demo@example.com',
                bodyMarkdown: '狭い詳細ペインの操作位置を決めます。',
                version: threadResolved ? 3 : acceptedSummary ? 2 : 1,
                createdAt: '2026-08-09T01:00:00.000Z',
                updatedAt: '2026-08-09T01:00:00.000Z',
                resolvedAt: threadResolved
                  ? '2026-08-09T01:30:00.000Z'
                  : undefined,
                resolvedByMemberKey: threadResolved
                  ? 'demo@example.com'
                  : undefined,
                acceptedResolutions: acceptedSummary
                  ? [
                      {
                        id: 'resolution-current',
                        sourceCommentId: 'reply-1',
                        sourceRootCommentId: 'root-1',
                        capturedCommentRevision: 1,
                        capturedCommentBody:
                          '固定フッターなら狭い画面でも操作を見失いません。',
                        summary: acceptedSummary,
                        acceptedBy: {
                          id: 'demo@example.com',
                          displayName: 'Demo User',
                        },
                        acceptedAt: '2026-08-09T01:30:00.000Z',
                        state: 'accepted',
                      },
                    ]
                  : [],
                mentionMemberKeys: [],
                reactions: [],
                capabilities: {
                  canEdit: true,
                  canDelete: true,
                  canResolve: true,
                  canReply: true,
                  canReact: true,
                  canAttach: true,
                  canPromote: true,
                },
              },
              {
                id: 'reply-1',
                rootCommentId: 'root-1',
                parentCommentId: 'root-1',
                authorMemberKey: 'sato@example.com',
                bodyMarkdown:
                  '固定フッターなら狭い画面でも操作を見失いません。',
                version: 1,
                createdAt: '2026-08-09T01:10:00.000Z',
                updatedAt: '2026-08-09T01:10:00.000Z',
                mentionMemberKeys: [],
                reactions: [],
                acceptedResolutions: [],
                capabilities: {
                  canEdit: false,
                  canDelete: false,
                  canResolve: false,
                  canReply: true,
                  canReact: true,
                  canAttach: true,
                  canPromote: true,
                },
              },
            ],
            watch: {
              subscribed: false,
              explicit: false,
              automatic: false,
              reasons: [],
              watcherCount: 0,
            },
            presence: [],
            capabilities: {
              canComment: true,
              canReact: true,
              canWatch: true,
            },
          },
        })
      },
    )
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/wireframe\/context-items(?:\?.*)?$/,
      async (route) => {
        if (route.request().method() !== 'GET') {
          await route.fallback()
          return
        }

        const cursor = new URL(route.request().url()).searchParams.get('cursor')
        requestedSecondContextPage ||= cursor === 'context-page-2'
        await route.fulfill({
          json: {
            schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
            items: cursor === 'context-page-2'
              ? [contextItems[1]]
              : [contextItems[0]],
            nextCursor: cursor ? undefined : 'context-page-2',
            capabilities: {
              canCreate: true,
              canEdit: true,
              canReplace: true,
              canAcceptResolution: true,
            },
          },
        })
      },
    )
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/wireframe\/comments\/root-1\/accepted-resolution$/,
      async (route) => {
        expect(route.request().method()).toBe('PUT')
        const body: unknown = route.request().postDataJSON()

        expect(body).toEqual({
          commentId: 'reply-1',
          expectedThreadVersion: 1,
          summary: '固定フッターを採用し、両方の viewport で確認する。',
        })
        if (
          typeof body === 'object' &&
          body !== null &&
          'summary' in body &&
          typeof body.summary === 'string'
        ) {
          acceptedSummary = body.summary
        }
        await route.fulfill({ json: {} })
      },
    )
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/wireframe\/comments\/root-1\/resolve$/,
      async (route) => {
        expect(route.request().method()).toBe('POST')
        expect(route.request().postDataJSON()).toEqual({ expectedVersion: 2 })
        threadResolved = true
        await route.fulfill({ json: {} })
      },
    )
    await page.route(/.*\/api\/document-backlinks(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        json: {
          backlinks: [
            {
              documentId: 'document-onboarding-research',
              documentTitle: 'オンボーディング調査',
              relation: {
                id: 'relation-wireframe-research',
                source: { kind: 'document' },
                target: { kind: 'work-item', workItemId: 'wireframe' },
                createdByUserId: 'demo@example.com',
                createdAt: '2026-08-09T00:30:00.000Z',
              },
            },
          ],
        },
      })
    })
    await page.route(
      /.*\/api\/documents\/document-onboarding-research$/,
      async (route) => {
        await route.fulfill({
          json: {
            document: {
              id: 'document-onboarding-research',
              title: 'オンボーディング調査',
              kind: 'page',
              revision: 7,
              createdAt: '2026-08-09T00:20:00.000Z',
              blocks: [
                {
                  id: 'research-summary',
                  type: 'paragraph',
                  text: '初回利用者は次に何をすべきかを最初の画面で判断できる必要があります。',
                },
              ],
            },
          },
        })
      },
    )

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const panel = page.getByTestId('issue-collaboration-panel')
    const conversationTab = panel.getByRole('tab', { name: /タイムライン/ })
    const briefTab = panel.getByRole('tab', { name: /Brief/ })
    const decisionsTab = panel.getByRole('tab', { name: /判断/ })
    const sourcesTab = panel.getByRole('tab', { name: /情報源/ })
    const collaborationTablist = panel.getByRole('tablist', {
      name: '共同作業のセクション',
    })

    await expect(conversationTab).toHaveAttribute('aria-selected', 'true')
    await expect(
      collaborationTablist.getByRole('tab', { name: 'タイムライン 1' }),
    ).toHaveAttribute('aria-selected', 'true')
    await expect(
      collaborationTablist.getByRole('tab', { name: '判断 1' }),
    ).toBeVisible()
    const collaborationPanelId = await conversationTab.getAttribute(
      'aria-controls',
    )
    if (!collaborationPanelId) {
      throw new Error('Timeline tab did not expose its collaboration panel ID.')
    }
    await expect(panel.getByRole('tabpanel')).toHaveAttribute(
      'id',
      collaborationPanelId,
    )
    await conversationTab.focus()
    await page.keyboard.press('ArrowRight')
    if (await briefTab.count()) {
      await expect(briefTab).toBeFocused()
      await page.keyboard.press('ArrowRight')
    }
    await expect(decisionsTab).toBeFocused()
    await expect(decisionsTab).toHaveAttribute('aria-selected', 'true')
    await expect(panel.getByText('モバイルでは操作を固定フッターへ置く')).toBeVisible()
    await expect(panel.getByText('顧客チャットのアクセス権が失われた')).toHaveCount(0)

    await panel.getByRole('button', { name: '過去の判断を読み込む' }).click()
    await expect(panel.getByText('顧客チャットのアクセス権が失われた')).toBeVisible()
    expect(requestedSecondContextPage).toBe(true)

    await decisionsTab.press('End')
    await expect(sourcesTab).toBeFocused()
    await expect(sourcesTab).toHaveAttribute('aria-selected', 'true')
    await expect(
      panel.getByRole('status').getByText('アクセス権を喪失'),
    ).toBeVisible()
    await expect(panel.getByText('この外部メッセージを表示する権限がありません。')).toBeVisible()
    await expect(panel.getByText('E2E_SECRET_QUOTE')).toHaveCount(0)
    await expect(panel.getByText('E2E_SECRET_ORIGINAL')).toHaveCount(0)
    await expect(
      panel.locator('a[href="https://example.invalid/sensitive-message-42"]'),
    ).toHaveCount(0)

    await sourcesTab.press('Home')
    await expect(conversationTab).toBeFocused()
    const acceptResolution = panel.getByRole('button', {
      name: '解決策として採用',
    })

    await expect(acceptResolution).toHaveCount(1)
    await acceptResolution.click()
    let summary = panel.getByRole('textbox', { name: '手動の解決要約' })
    await expect(summary).toBeFocused()
    await panel.getByRole('button', { name: 'キャンセル' }).click()
    await expect(acceptResolution).toBeFocused()
    await acceptResolution.click()
    summary = panel.getByRole('textbox', { name: '手動の解決要約' })
    const saveResolution = panel.getByRole('button', { name: '解決策を保存' })

    await expect(saveResolution).toBeDisabled()
    await summary.fill('固定フッターを採用し、両方の viewport で確認する。')
    await saveResolution.click()
    await expect(panel.getByTestId('accepted-resolution-summary')).toContainText(
      '固定フッターを採用し、両方の viewport で確認する。',
    )
    await expect(
      panel.getByTestId('accepted-resolution-summary'),
    ).toContainText('採用時の返信 · revision 1')
    await panel
      .getByTestId('comment-thread-root-1')
      .getByRole('button', { name: '解決済みにする' })
      .click()
    await expect(
      panel.getByTestId('comment-thread-root-1').locator('details'),
    ).not.toHaveAttribute('open', '')

    await page.getByTestId(
      'related-document-promote-document-onboarding-research-relation-wireframe-research',
    ).click()
    await expect(decisionsTab).toHaveAttribute('aria-selected', 'true')
    await expect(panel.getByText(/根拠を添付: ドキュメント/)).toBeVisible()
    await expect(
      panel.getByRole('textbox', { name: '短いタイトル' }),
    ).toBeFocused()
    const documentQuote = panel.getByRole('textbox', {
      name: '正確な引用範囲',
    })
    await expect(documentQuote).toHaveValue(
      '初回利用者は次に何をすべきかを最初の画面で判断できる必要があります。',
    )
    await documentQuote.fill('次に何をすべきか')
    await expect(documentQuote).toHaveValue('次に何をすべきか')

    await page.setViewportSize({ width: 390, height: 844 })
    for (const tab of [conversationTab, decisionsTab, sourcesTab]) {
      await expect
        .poll(async () => (await tab.boundingBox())?.height ?? 0)
        .toBeGreaterThanOrEqual(44)
    }
  })

  test('issueId のない Project 画面で判断を開くと、表示中の Work Item を URL に残す', async ({ page }) => {
    await page.route(
      /.*\/api\/teams\/core-team\/issues\/([^/]+)\/context-items(?:\?.*)?$/,
      async (route) => {
        if (route.request().method() !== 'GET') {
          await route.fallback()
          return
        }
        const workItemId = /issues\/([^/]+)\/context-items/.exec(route.request().url())?.[1] ?? ''
        await route.fulfill({
          json: {
            schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
            items: [{
              schemaVersion: COLLABORATION_CONTEXT_SCHEMA_VERSION,
              id: 'context-shown',
              teamId: 'core-team',
              workItemId,
              kind: 'decision',
              state: 'accepted',
              title: '表示中の Work Item の判断',
              body: '共有リンクでも同じ Work Item を開く。',
              mentionMemberKeys: [],
              createdBy: { id: 'demo@example.com', displayName: 'Demo User' },
              createdAt: new Date().toISOString(),
              updatedBy: { id: 'demo@example.com', displayName: 'Demo User' },
              updatedAt: new Date().toISOString(),
              revision: 1,
            }],
            capabilities: { canCreate: true, canEdit: true, canReplace: true, canAcceptResolution: true },
          },
        })
      },
    )

    // A Team's Work Item opens as its own page, so only the Project plan still shows one beside it.
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '判断で開く' }).first().click()

    await expect(page).toHaveURL(/contextItemId=context-shown/)
    expect(new URL(page.url()).searchParams.get('teamId')).toBe('core-team')
    const shownIssueId = new URL(page.url()).searchParams.get('issueId')
    expect(shownIssueId).toBeTruthy()
    await page.reload()
    await expect(page.getByTestId('issue-collaboration-panel').getByText('表示中の Work Item の判断')).toBeVisible()
    expect(new URL(page.url()).searchParams.get('issueId')).toBe(shownIssueId)
  })

  test('Project と Team 画面のサイドバーもホームの対応待ち件数を表示する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(page.getByLabel('対応待ち 2件')).toBeVisible()

    await page.goto('/teams/core-team/issues?issueId=wireframe')
    await expect(page.getByLabel('対応待ち 2件')).toBeVisible()
  })

  test('保存済みAnalyticsレポートのKPIを再現可能なquery結果から表示する', async ({ page }) => {
    const analyticsState = await mockAnalyticsReportsPage(page)

    await page.goto('/reports')

    await expect(page.getByRole('heading', { name: 'Delivery health' })).toBeVisible()
    await expect(page.getByTestId('analytics-report-selector')).toHaveValue(
      'delivery-health',
    )
    await expect(page.getByTestId('analytics-widget-metric-wip')).toContainText('14')
    await expect(page.getByTestId('analytics-widget-metric-overdue')).toContainText('5')
    await expect.poll(() => analyticsState.queryInputs.at(-1)?.widgets.map(
      (widget) => widget.id,
    )).toEqual(analyticsReportFixtures[0].widgets.map((widget) => widget.id))
  })

  test('Analyticsの集計上限を超えたときは対象の絞り込み方を表示する', async ({ page }) => {
    await mockAnalyticsReportsPage(page)
    await page.route('**/api/analytics/query', async (route) => {
      await route.fulfill({
        status: 413,
        json: {
          code: 'AnalyticsHistoryLimitExceeded',
          message: 'Analytics history requires more than 500 entity timeline queries. Narrow the report scope.',
        },
      })
    })

    await page.goto('/reports')

    await expect(page.getByRole('alert')).toContainText(
      '集計対象が上限を超えました。期間を短くするか、Team や Project で絞り込んでください。',
    )
  })

  test('保存済みレポートがないときは直近30日と自分のTeamを既定の絞り込みにする', async ({ page }) => {
    await mockAnalyticsReportsPage(page)
    await page.route(
      /.*\/api\/analytics\/reports(?:\?.*)?$/,
      async (route) => {
        await route.fulfill({ json: { reports: [] } })
      },
    )
    const directoryResponse = page.waitForResponse('**/api/teams/projects**')

    await page.goto('/reports')

    const directory = await (await directoryResponse).json() as {
      teams: Array<{ id: string }>
    }
    const teamIds = directory.teams.map((team) => team.id).sort()
    expect(teamIds.length).toBeGreaterThan(0)
    await expect.poll(() => new URL(page.url()).searchParams.getAll('team')).toEqual(teamIds)
    const searchParams = new URL(page.url()).searchParams
    const from = Date.parse(searchParams.get('from') ?? '')
    const to = Date.parse(searchParams.get('to') ?? '')
    expect(Math.round((to - from) / 86_400_000)).toBe(30)
  })

  test('Analyticsの非canonical queryは現行URLへ戻して表示を継続する', async ({ page }) => {
    await mockAnalyticsReportsPage(page)

    await page.goto('/reports?tracking=legacy')

    await expect(page.getByRole('heading', { name: 'Delivery health' })).toBeVisible()
    await expect.poll(() => new URL(page.url()).searchParams.get('v')).toBe('1')
  })

  test('Analyticsレポートはchart groupとtable evidenceを表示する', async ({ page }) => {
    await mockAnalyticsReportsPage(page)

    await page.goto('/reports')

    // Team groups show the directory's Team names, not the API labels.
    await expect(page.getByTestId('analytics-widget-chart-cycle-time')).toContainText(
      'コアチーム',
    )
    await expect(page.getByTestId('analytics-widget-chart-cycle-time')).toContainText(
      'デザインチーム',
    )
    await expect(page.getByTestId('analytics-widget-table-overdue')).toContainText(
      'Harden billing webhook retries',
    )
  })

  test('AnalyticsレポートをProjectで絞り込みCSV出力できる', async ({ page }) => {
    const analyticsState = await mockAnalyticsReportsPage(page)
    await page.goto('/reports')

    await expect(page.getByTestId('analytics-widget-metric-wip')).toBeVisible()
    const referoCheckbox = page.getByTestId('analytics-project-filter').getByRole(
      'checkbox',
      { name: 'Refero' },
    )

    await referoCheckbox.click()
    await expect(referoCheckbox).toBeChecked()
    await expect(page).toHaveURL(/(?:[?&])project=refero(?:&|$)/u)
    await expect.poll(() =>
      analyticsState.queryInputs.at(-1)?.filter.projectIds
    ).toEqual(['refero'])

    const downloadPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: 'CSV', exact: true }).click()
    const download = await downloadPromise
    const downloadPath = await download.path()

    expect(download.suggestedFilename()).toBe('mukuroji-analytics.csv')
    expect(downloadPath).not.toBeNull()
    if (!downloadPath) {
      throw new Error('CSV download path was not available.')
    }

    const csv = await readFile(downloadPath, 'utf8')

    expect(csv).toContain('wip,14')
    await expect.poll(() => analyticsState.exportInputs.at(-1)).toEqual(
      expect.objectContaining({
        format: 'csv',
        locale: 'ja',
        query: expect.objectContaining({
          filter: expect.objectContaining({
            projectIds: ['refero'],
          }),
        }),
      }),
    )
  })

  test('Analyticsレポートのcustom field条件をqueryへ反映する', async ({ page }) => {
    const analyticsState = await mockAnalyticsReportsPage(page)
    await page.goto('/reports')

    await expect(page.getByTestId('analytics-widget-metric-wip')).toBeVisible()
    await page.getByText('詳細フィルター', { exact: true }).click()
    const customFieldFilters = page.getByTestId('analytics-custom-field-filters')
    await customFieldFilters.getByLabel('フィールドID').fill('budget')
    await customFieldFilters.getByLabel('比較方法').selectOption(
      'greater-than-or-equal',
    )
    await customFieldFilters.getByLabel('値').fill('1200000')
    await customFieldFilters.getByRole('button', { name: '条件を追加' }).click()

    await expect.poll(() =>
      analyticsState.queryInputs.at(-1)?.filter.customFields
    ).toEqual([
      {
        fieldId: 'budget',
        operator: 'greater-than-or-equal',
        value: 1_200_000,
      },
    ])
  })

  test('設定画面でフォントサイズを変更して保存できる', async ({ page }) => {
    await page.goto('/settings')

    await expect(page.getByTestId('font-size-preference-control')).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('data-font-size', 'standard')
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe('15px')
    const settingsHeading = page.getByRole('heading', { name: '設定', exact: true })
    const standardHeadingFontSize = await settingsHeading.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).fontSize),
    )

    await page.getByTestId('font-size-preference-comfortable').click()

    await expect(page.locator('html')).toHaveAttribute('data-font-size', 'comfortable')
    await expect(page.getByTestId('font-size-preference-comfortable')).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => page.evaluate(() => window.localStorage.getItem('mukuroji.fontSize'))).toBe('comfortable')
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe('16px')
    await expect.poll(() =>
      settingsHeading.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
    ).toBeGreaterThan(standardHeadingFontSize)

    await page.reload()

    await expect(page.locator('html')).toHaveAttribute('data-font-size', 'comfortable')
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe('16px')
    await page.goto('/home')
    await expect(page.getByTestId('home-group-attention')).toBeVisible()
  })

  test('Issue #874: 個人・チーム・Workspace 管理の設定を 1 画面に並べ、変えられない区分は見るだけと出す', async ({ page }) => {
    await page.goto('/settings')

    const nav = page.getByTestId('settings-section-nav')
    await expect(nav.getByTestId('settings-section-personal')).toBeVisible()
    await expect(page.getByTestId('font-size-preference-control')).toBeVisible()
    await expect(page.getByTestId('settings-profile')).toBeVisible()
    await expect(page.getByTestId('work-item-configuration-panel')).toBeVisible()
    await expect(page.getByTestId('workspace-access-panel')).toBeVisible()
    await expect(page.getByTestId('enterprise-security-settings-link')).toBeVisible()
    await expect(page.getByTestId('settings-group-personal')).not.toContainText('見るだけ')

    await nav.getByTestId('settings-section-workspace').click()
    await expect(page).toHaveURL('/settings#settings-group-workspace')
    await expect(page.getByTestId('settings-group-workspace')).toBeInViewport()

    // The server returns this URL after connector OAuth, so it must keep opening the Developer Platform.
    await page.goto('/settings?developerSection=connectors')
    await expect(page.locator('#settings-developer-platform')).toBeInViewport()
  })

  test('Issue #874: チームの区分は変えられる設定がない guest にだけ見るだけと出し、Automation を任された人や member には出さない', async ({ page }) => {
    let teamIds: string[] = []
    let workspaceRole: 'guest' | 'member' = 'guest'
    await page.unroute('**/api/auth/me')
    await page.route('**/api/auth/me', (route) => route.fulfill({
      json: {
        username: 'demo@example.com',
        attributes: { 'custom:workspace_id': 'workspace-demo', email: 'demo@example.com', name: 'Demo User' },
        groups: [],
        isSystemAdmin: false,
        workspaceMemberStatus: 'active',
        workspaceRole,
      },
    }))
    await page.route('**/automation/management-scopes', (route) =>
      route.fulfill({ json: { workspace: false, teamIds } }))
    const teamSection = page.getByTestId('settings-section-nav').getByTestId('settings-section-team')

    /**
     * Opens the settings page again and waits until the Automation scopes were answered.
     *
     * @param reload - Whether the page is already open and is reloaded instead.
     */
    const openSettings = async (reload: boolean) => {
      const scopes = page.waitForResponse('**/automation/management-scopes')
      await (reload ? page.reload() : page.goto('/settings'))
      await scopes
      await expect(page.getByTestId('team-automation')).toBeVisible()
    }

    // The badge waits for the scopes, so each check runs only after they were answered.
    await openSettings(false)
    await expect(teamSection).toContainText('見るだけ')

    teamIds = ['core-team']
    await openSettings(true)
    await expect(teamSection).not.toContainText('見るだけ')

    // A member changes the Team Work Item and Agent settings even without managing anything.
    teamIds = []
    workspaceRole = 'member'
    await openSettings(true)
    await expect(teamSection).not.toContainText('見るだけ')
  })

  test('Issue #874: Team の古い実行履歴はリセット後も Team を切り替えて戻っても同じ続きから読み直す', async ({ page }) => {
    const { olderPageReads } = await mockTeamAutomationRuns(page)

    await page.goto('/settings?automationTab=runs')
    const team = page.getByTestId('team-automation')
    await expect(team.getByTestId('automation-run-retry-run-newest-0')).toBeVisible()
    await team.getByTestId('automation-runs-load-more').click()
    await expect(team.getByTestId('automation-run-retry-run-older')).toBeVisible()
    expect(olderPageReads).toHaveLength(1)

    // A successful retry resets the history; the older page is then read again for the same Team.
    await team.getByTestId('automation-run-retry-run-newest-0').click()
    await expect(team.getByTestId('automation-run-retry-run-older')).toBeHidden()
    await team.getByTestId('automation-runs-load-more').click()
    await expect(team.getByTestId('automation-run-retry-run-older')).toHaveCount(1)
    expect(olderPageReads).toHaveLength(2)

    await team.getByTestId('team-automation-team').selectOption('design-team')
    await expect(team.getByTestId('automation-run-retry-run-newest-0')).toBeHidden()
    // The other Team's first search also reads the older page while it looks for its own runs, so it
    // is let finish before the count is compared.
    await expect.poll(() => olderPageReads.length).toBe(3)
    await team.getByTestId('team-automation-team').selectOption('core-team')
    await expect(team.getByTestId('automation-run-retry-run-newest-0')).toBeVisible()
    // The pages read before switching are not shown again; the history starts over from the same cursor.
    await expect(team.getByTestId('automation-run-retry-run-older')).toBeHidden()
    expect(olderPageReads).toHaveLength(3)
    await team.getByTestId('automation-runs-load-more').click()
    await expect(team.getByTestId('automation-run-retry-run-older')).toHaveCount(1)
    expect(olderPageReads).toHaveLength(4)
  })

  test('Issue #874: 設定を開いたまま実行履歴へのリンクをたどると、Automation の実行履歴タブに切り替わる', async ({ page }) => {
    await mockTeamAutomationRuns(page)

    await page.goto('/settings')
    const team = page.getByTestId('team-automation')
    await expect(team.getByTestId('automation-tab-rules')).toHaveAttribute('aria-selected', 'true')

    // A notification link moves within the mounted page, which React Router sees as a history change.
    await page.evaluate(() => {
      window.history.pushState({}, '', '/settings?automationTab=runs#settings-team-automation')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(team.getByTestId('automation-tab-runs')).toHaveAttribute('aria-selected', 'true')
    await expect(team.getByTestId('automation-run-retry-run-newest-0')).toBeVisible()
  })

  test('Issue #874: Team の古い実行履歴の読み込み中に再試行しても追加読み込みは押せないまま', async ({ page }) => {
    const runs = await mockTeamAutomationRuns(page, true)

    await page.goto('/settings?automationTab=runs')
    const team = page.getByTestId('team-automation')
    const loadMore = team.getByTestId('automation-runs-load-more')
    await loadMore.click()
    await expect(loadMore).toBeDisabled()
    await team.getByTestId('automation-run-retry-run-newest-0').click()
    await expect(team.getByTestId('automation-run-retry-run-newest-0')).toBeDisabled()
    // The retry has its own busy state, which must not re-enable the page that is still loading.
    await expect(loadMore).toBeDisabled()
    expect(runs.olderPageReads).toHaveLength(1)

    runs.release()
    await expect(team.getByTestId('automation-run-retry-run-newest-0')).toBeEnabled()
    expect(runs.olderPageReads).toHaveLength(1)
  })

  test('Issue #874: Workspace の稼働曜日を保存すると読み直しを待たずに Team カレンダーの古いプレビューを消し、読み直しに失敗したら再読み込みまで触れない', async ({ page }) => {
    const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
    const calendar = {
      fiscalYearStartMonth: 4,
      weekStartDay: 1,
      workingWeekdays: weekdays,
      holidays: [],
      publicHolidays: 'none',
      timeZone: 'Asia/Tokyo',
    }
    const profile = {
      workspaceId: 'workspace-1',
      ownerMemberKey: 'demo@example.com',
      region: 'ap-northeast-1',
      locale: 'ja',
      defaultPolicy: { defaultMemberRole: 'member' },
      calendar,
      status: 'active',
      revision: 1,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-02T00:00:00.000Z',
    }
    /**
     * Builds the tenant administration response at one profile revision.
     *
     * @param revision - Profile revision.
     * @returns The administration snapshot.
     */
    const snapshot = (revision: number) => ({
      schemaVersion: 3,
      profile: { ...profile, revision },
      recentOperations: [],
      governance: {
        workspaceId: 'workspace-1',
        auditRetentionDays: 365,
        legalHold: false,
        dataResidency: 'ap-northeast-1',
        encryptionKeyPolicy: 'aws-managed',
        revision: 1,
        updatedAt: '2026-08-02T00:00:00.000Z',
        updatedBy: 'demo@example.com',
      },
      governanceEnforcement: { dataResidency: 'ap-northeast-1', encryptionKeyPolicy: 'aws-managed' },
    })
    let administrationReads = 0
    let releaseReload = () => {}
    const reloadReleased = new Promise<void>((resolve) => { releaseReload = resolve })
    await page.route('**/api/tenant/administration', async (route) => {
      administrationReads += 1
      if (administrationReads === 1) {
        await route.fulfill({ json: snapshot(1) })
        return
      }
      // The reload after the save is held, so the check below runs before it finishes.
      await reloadReleased
      await route.fulfill({ json: snapshot(2) })
    })
    await page.route('**/api/tenant/profile', async (route) => {
      const body: unknown = route.request().postDataJSON()
      const saved = typeof body === 'object' && body !== null && 'calendar' in body ? body.calendar : calendar
      await route.fulfill({ json: { profile: { ...profile, calendar: saved, revision: 2 } } })
    })
    await page.route('**/api/workspace/calendar-settings', (route) => route.fulfill({ json: calendar }))
    // The first read succeeds, the read after the Workspace save fails, and the retry sees Saturday.
    const teamCalendarReads: Record<string, number> = {}
    await page.route((url) => /^\/api\/teams\/[^/]+\/work-calendar$/.test(url.pathname), async (route) => {
      const teamId = new URL(route.request().url()).pathname.split('/')[3] ?? ''
      teamCalendarReads[teamId] = (teamCalendarReads[teamId] ?? 0) + 1
      const read = teamCalendarReads[teamId]
      if (read === 2) {
        await route.fulfill({ status: 500, json: { message: 'unavailable' } })
        return
      }
      const inherited = read >= 3 ? [...weekdays, 'saturday'] : weekdays
      await route.fulfill({
        json: {
          scope: { kind: 'team', teamId },
          changeAdjustment: 'keep-duration',
          resolvedPolicy: { timeZone: 'Asia/Tokyo', workingWeekdays: inherited, holidays: [] },
          inheritedPolicy: { timeZone: 'Asia/Tokyo', workingWeekdays: inherited, holidays: [] },
          canManage: true,
        },
      })
    })
    await page.route((url) => /^\/api\/teams\/[^/]+\/work-calendar\/preview$/.test(url.pathname), (route) =>
      route.fulfill({
        json: { adjustment: 'keep-duration', followingCount: 2, changedCount: 0, examples: [], fallbackToKeepDurationCount: 0 },
      }))

    await page.goto('/settings')
    const teamCalendar = page.getByTestId('work-calendar-panel')
    await teamCalendar.getByTestId('work-calendar-preview').click()
    await expect(teamCalendar.getByTestId('work-calendar-impact')).toBeVisible()
    await expect(teamCalendar.getByTestId('work-calendar-save')).toBeEnabled()

    await page.getByTestId('tenant-working-weekday-saturday').check()
    await page.getByRole('button', { name: 'profile を保存' }).click()
    await expect.poll(() => administrationReads).toBe(2)
    // The Workspace rules the preview was made from changed, so it is dropped while the reload is pending.
    await expect(teamCalendar.getByTestId('work-calendar-impact')).toBeHidden()
    await expect(teamCalendar.getByTestId('work-calendar-save')).toBeDisabled()
    releaseReload()

    // The failed reload keeps the old inherited weekdays on screen, so nothing can be changed from them.
    const retry = teamCalendar.getByRole('alert').getByRole('button', { name: '再読み込み' })
    await expect(retry).toBeVisible()
    await expect(teamCalendar.getByTestId('work-calendar-inherit-weekdays')).toBeDisabled()
    await expect(teamCalendar.getByTestId('work-calendar-preview')).toBeDisabled()
    await retry.click()
    await expect(retry).toBeHidden()
    await expect(teamCalendar.getByTestId('work-calendar-inherit-weekdays')).toBeEnabled()
    await expect(teamCalendar.getByTestId('work-calendar-weekday-saturday')).toBeChecked()
    await expect(teamCalendar.getByTestId('work-calendar-preview')).toBeEnabled()
  })

  test('Issue #874: Team カレンダーは Workspace のカレンダー設定を読めないと知らせ、再試行で読み直す', async ({ page }) => {
    let settingsReads = 0
    await page.route('**/api/workspace/calendar-settings', async (route) => {
      settingsReads += 1
      if (settingsReads === 1) {
        await route.fulfill({ status: 500, json: { message: 'unavailable' } })
        return
      }
      await route.fulfill({ json: { fiscalYearStartMonth: 4, weekStartDay: 1 } })
    })
    await page.route((url) => /^\/api\/teams\/[^/]+\/work-calendar$/.test(url.pathname), async (route) => {
      const teamId = new URL(route.request().url()).pathname.split('/')[3]
      const policy = { timeZone: 'Asia/Tokyo', workingWeekdays: ['monday'], holidays: [] }
      await route.fulfill({
        json: {
          scope: { kind: 'team', teamId },
          changeAdjustment: 'keep-duration',
          resolvedPolicy: policy,
          inheritedPolicy: policy,
          canManage: true,
        },
      })
    })

    await page.goto('/settings')
    const teamCalendar = page.getByTestId('work-calendar-panel')
    const alert = teamCalendar.getByRole('alert').getByRole('button', { name: '再読み込み' })
    await expect(alert).toBeVisible()
    await expect(teamCalendar.getByRole('alert')).toContainText('Workspace のカレンダー設定を読み込めませんでした')
    // Without the Workspace rules a preview could not be trusted, so nothing can be previewed or saved.
    await expect(teamCalendar.getByTestId('work-calendar-preview')).toBeDisabled()
    await alert.click()
    await expect.poll(() => settingsReads).toBeGreaterThanOrEqual(2)
    await expect(alert).toBeHidden()
    await expect(teamCalendar.getByTestId('work-calendar-preview')).toBeEnabled()
  })

  test('Issue #874: ヘルプは役割ごとに画面への 1 行のリンクを並べ、スマホ幅でも横にはみ出さない', async ({ page }) => {
    await page.goto('/help')
    const member = page.getByTestId('help-role-member')
    await expect(member).toContainText('メンバー')
    await expect(page.getByTestId('help-role-pm')).toBeVisible()
    await expect(page.getByTestId('help-role-admin')).toBeVisible()
    await expect(page.getByTestId('help-trouble-notifications')).toHaveAttribute('href', /docs\/guide\/member\.md#/)
    await expect(page.getByTestId('web-build')).toBeVisible()

    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.getByTestId('help-role-link-admin').click()
    await expect(page.getByTestId('help-role-admin')).toBeInViewport()

    await page.getByTestId('help-screen-member-home').click()
    await expect(page).toHaveURL('/home')
  })

  test('Issue #874: ヘルプの Team の画面は、サイドバーで最後に選んだ Team を開く', async ({ page }) => {
    await page.goto('/home')
    const homeSidebar = await expectWorkspaceRouteShell(page, 'ホーム')
    await homeSidebar.getByRole('button', { name: 'ヘルプ', exact: true }).click()
    await expect(page).toHaveURL('/help')
    // Before any Team is chosen, Team links open the first Team of the fixture.
    await expect(page.getByTestId('help-screen-member-tasks')).toHaveAttribute('href', '/teams/core-team/tasks')

    // Choose the second Team in the sidebar's Team switcher, as a member would.
    const teamSwitcher = homeSidebar.getByTitle('チームを切り替える')
    await teamSwitcher.click()
    await homeSidebar.getByRole('button', { name: 'デザインチーム' }).click()
    await expect(page).toHaveURL('/teams/design-team/tasks')
    const sidebar = await expectWorkspaceRouteShell(page, 'タスク')
    const designTeamLabel = await teamSwitcher.innerText()
    await sidebar.getByRole('button', { name: 'ヘルプ', exact: true }).click()
    await expect(page).toHaveURL('/help')
    // The sidebar keeps showing the Team that Help's Team links open.
    await expect(teamSwitcher).toHaveText(designTeamLabel)
    await expect(page.getByTestId('help-screen-member-tasks')).toHaveAttribute('href', '/teams/design-team/tasks')
    await expect(page.getByTestId('help-screen-pm-analytics')).toHaveAttribute('href', '/teams/design-team/analytics')
    // The phone Tasks tab opens the same Team.
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByTestId('mobile-tab-bar').getByRole('link', { name: 'タスク' }))
      .toHaveAttribute('href', '/teams/design-team/tasks')
    await page.setViewportSize({ width: 1280, height: 800 })

    // Choose another Team, then go back through history to Help: the sidebar and Help's links
    // follow the Team of the screen before Help, not the last click in the switcher.
    await teamSwitcher.click()
    await sidebar.getByRole('button', { name: 'コアチーム' }).click()
    await expect(page).toHaveURL('/teams/core-team/tasks')
    await page.goBack()
    await page.goBack()
    await expect(page).toHaveURL('/teams/design-team/tasks')
    await page.goBack()
    await expect(page).toHaveURL('/help')
    await expect(teamSwitcher).toHaveText(designTeamLabel)
    await expect(page.getByTestId('help-screen-member-tasks')).toHaveAttribute('href', '/teams/design-team/tasks')

    // The same holds when the screen after Help was a Project of another Team.
    await teamSwitcher.click()
    await sidebar.getByRole('dialog', { name: 'チームを切り替える' })
      .getByRole('button', { name: 'デザインチーム', exact: true }).click()
    await expect(page).toHaveURL('/teams/design-team/tasks')
    await sidebar.getByRole('button', { name: 'ヘルプ', exact: true }).click()
    await expect(page).toHaveURL('/help')
    await sidebar.getByRole('button', { name: 'Refero', exact: true }).click()
    await expect(page).toHaveURL('/projects/refero/overview?teamId=core-team')
    await page.goBack()
    await page.goBack()
    await expect(page).toHaveURL('/teams/design-team/tasks')
    await page.goBack()
    await expect(page).toHaveURL('/help')
    await expect(teamSwitcher).toHaveText(designTeamLabel)
    await expect(page.getByTestId('help-screen-member-tasks')).toHaveAttribute('href', '/teams/design-team/tasks')
  })

  test('Issue #874: スマホ幅では設定のナビを横に並べ、どの区分にも移れる', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/settings')
    const nav = page.getByTestId('settings-section-nav')
    await expect(nav.getByTestId('settings-section-team')).toBeVisible()
    await expect(nav.getByTestId('settings-panel-link-profile')).toBeHidden()
    const box = await nav.getByTestId('settings-section-personal').boundingBox()
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await nav.getByTestId('settings-section-team').click()
    await expect(page.getByTestId('settings-group-team')).toBeInViewport()
  })

  test('Issue #431: 自分の表示名を変更でき、各設定へ URL の fragment で直接移動できる', async ({ page }) => {
    const savedBodies: unknown[] = []
    let profile = {
      memberKey: 'demo@example.com',
      email: 'demo@example.com',
      name: 'Demo User',
      nameEditable: true,
      version: 1,
    }
    await page.route('**/api/me/profile', async (route) => {
      if (route.request().method() === 'PUT') {
        const body: unknown = route.request().postDataJSON()
        savedBodies.push(body)
        const name = typeof body === 'object' && body !== null && 'name' in body && typeof body.name === 'string'
          ? body.name
          : undefined
        profile = { ...profile, ...(name ? { name } : {}), version: profile.version + 1 }
      }
      await route.fulfill({ json: { profile } })
    })

    await page.goto('/settings')
    const nameInput = page.getByTestId('settings-profile-name')
    await expect(nameInput).toHaveValue('Demo User')
    await nameInput.fill('デモ 太郎')
    await page.getByTestId('settings-profile-save').click()
    await expect(page.getByTestId('settings-profile')).toContainText('表示名を保存しました。')
    expect(savedBodies).toEqual([{ name: 'デモ 太郎', expectedVersion: 1 }])

    await expect(page.getByTestId('settings-panel-link-notifications')).toHaveAttribute(
      'href',
      '/settings#settings-notifications',
    )

    await page.goto('/settings#settings-audit-log')
    await expect(page.locator('#settings-members')).toBeVisible()
    await page.getByTestId('settings-panel-link-members').click()
    await expect(page).toHaveURL('/settings#settings-members')
    await expect(page.locator('#settings-members')).toBeInViewport()

    // Following the same link again scrolls back to the panel.
    await page.locator('#settings-audit-log, #settings-automation').last().scrollIntoViewIfNeeded()
    await expect(page.locator('#settings-members')).not.toBeInViewport()
    await page.getByTestId('settings-panel-link-members').click()
    await expect(page.locator('#settings-members')).toBeInViewport()
  })

  test('設定画面で通知 channel・種類ごとの配信先・ミュート・frequency・quiet hours を保存できる', async ({ page }) => {
    const requestCounts = getMockRequestCounts(page)

    await page.goto('/settings')
    await expect(page.getByTestId('notification-settings')).toBeVisible()
    await expect(page.getByTestId('notification-channel-inApp')).toBeChecked()
    await expect(page.getByTestId('notification-channel-email')).toBeChecked()
    await expect(page.getByTestId('notification-channel-push')).not.toBeChecked()

    await page.getByTestId('notification-channel-push').check()
    await page.getByTestId('notification-frequency').selectOption('daily')
    await page.getByTestId('notification-quiet-hours-start').fill('21:30')
    await page.getByTestId('notification-quiet-hours-end').fill('07:30')
    await page.getByTestId('notification-time-zone').fill('Asia/Tokyo')
    await page.getByTestId('notification-category-info-email').uncheck()
    await page.getByTestId('notification-mute-project-core-team-product-roadmap').check()
    await page.getByTestId('notification-mutes-keepAction').uncheck()
    await page.getByTestId('notification-settings-save').click()

    await expect.poll(() => requestCounts.notificationPreferenceUpdates).toBe(1)
    await expect(page.getByText('通知設定を保存しました。')).toBeVisible()

    await page.reload()
    await expect(page.getByTestId('notification-channel-push')).toBeChecked()
    await expect(page.getByTestId('notification-frequency')).toHaveValue('daily')
    await expect(page.getByTestId('notification-quiet-hours-start')).toHaveValue('21:30')
    await expect(page.getByTestId('notification-quiet-hours-end')).toHaveValue('07:30')
    await expect(page.getByTestId('notification-category-info-email')).not.toBeChecked()
    await expect(page.getByTestId('notification-category-action-email')).toBeChecked()
    await expect(page.getByTestId('notification-mute-project-core-team-product-roadmap')).toBeChecked()
    await expect(page.getByTestId('notification-mutes-keepDirect')).toBeChecked()
    await expect(page.getByTestId('notification-mutes-keepAction')).not.toBeChecked()
  })

  test('設定画面で自分の Slack 送信先を登録・テスト送信・削除でき、URL は表示されない', async ({ page }) => {
    await page.goto('/settings')
    const panel = page.getByTestId('slack-destination-personal')
    await expect(panel.getByTestId('slack-destination-status')).toHaveText('Webhook は登録されていません')
    const urlInput = panel.getByLabel('Slack Incoming Webhook URL')
    await urlInput.fill('https://example.test/hook')
    await expect(panel.getByText('https://hooks.slack.com/services/ で始まる')).toBeVisible()
    await urlInput.fill('https://hooks.slack.com/services/T000/B000/SECRET')
    await panel.getByRole('button', { name: 'Webhook を保存', exact: true }).click()
    await expect(panel.getByTestId('slack-destination-outcome')).toHaveText('保存しました。')
    await expect(panel.getByTestId('slack-destination-status')).toHaveText('Webhook を登録済みです')
    await expect(panel.getByText('SECRET')).toHaveCount(0)
    // The field is relabelled for replacing the stored URL once one is registered.
    await expect(panel.getByLabel('新しい Webhook URL（変えないときは空のまま）')).toHaveValue('')
    await panel.getByRole('button', { name: 'テスト送信', exact: true }).click()
    await expect(panel.getByTestId('slack-destination-outcome')).toHaveText('テスト通知を送りました。Slack を確認してください。')
    await panel.getByRole('button', { name: '登録を削除', exact: true }).click()
    await expect(panel.getByTestId('slack-destination-status')).toHaveText('Webhook は登録されていません')
  })

  test('Issue #875: スマートフォン幅の設定画面でカレンダーから読み取った休暇を除外できる', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const patchBodies: unknown[] = []
    const connections = [
      { source: 'outlook-calendar', mode: 'organization', status: 'connected', readAt: '2026-12-03T00:00:00.000Z' },
      { source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true },
    ]
    let excluded = false
    let revision = 1
    /** Current calendar time off of the scenario. */
    const body = () => ({
      connections,
      entries: [{
        id: 'outlook-calendar:meeting',
        source: 'outlook-calendar',
        title: '休み明けの振り返り',
        detectedBy: 'keyword',
        span: { kind: 'timed', startAt: '2026-12-11T01:00:00.000Z', endAt: '2026-12-11T02:00:00.000Z' },
        excluded,
      }],
      revision,
    })
    await page.route('**/api/me/calendar-time-off/entries/**', async (route) => {
      expect(route.request().method()).toBe('PATCH')
      patchBodies.push(route.request().postDataJSON())
      excluded = true
      revision += 1
      await route.fulfill({ json: body() })
    })
    await page.route('**/api/me/calendar-time-off', async (route) => {
      await route.fulfill({ json: body() })
    })

    await page.goto('/settings#settings-calendar-integration')
    const panel = page.getByTestId('calendar-time-off-panel')
    await expect(panel).toBeVisible()
    await expect(panel.getByTestId('calendar-time-off-connection-google-calendar')).toContainText('接続する')
    const entry = panel.getByTestId('calendar-time-off-entry')
    await expect(entry).toContainText('休み明けの振り返り')
    await entry.getByRole('button', { name: '休暇ではない', exact: true }).click()
    await expect(entry).toContainText('除外中')
    await expect(entry.getByRole('button', { name: '休暇に戻す', exact: true })).toBeVisible()
    expect(patchBodies).toEqual([{ excluded: true, expectedRevision: 1 }])
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('Issue #875: 接続を押してすぐ設定画面を離れると Google の同意画面へ移らない', async ({ page }) => {
    let releaseAuthorization: () => void = () => undefined
    const authorizationReleased = new Promise<void>((resolve) => {
      releaseAuthorization = resolve
    })
    let authorizationRequested = false
    await page.route('**/api/me/calendar-time-off/google/authorization', async (route) => {
      authorizationRequested = true
      await authorizationReleased
      await route.fulfill({ json: { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=late' } })
    })
    await page.route('**/api/me/calendar-time-off', async (route) => {
      await route.fulfill({
        json: {
          connections: [{ source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true }],
          entries: [],
          revision: 0,
        },
      })
    })

    await page.goto('/settings#settings-calendar-integration')
    const google = page.getByTestId('calendar-time-off-connection-google-calendar')
    await google.getByRole('button', { name: '接続する', exact: true }).click()
    await expect.poll(() => authorizationRequested).toBe(true)
    await page.evaluate(() => {
      window.history.pushState({}, '', '/home')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(page).toHaveURL(/\/home$/u)
    await expect(page.getByTestId('calendar-time-off-panel')).toHaveCount(0)
    const consentRequests: string[] = []
    await page.route('https://accounts.google.com/**', async (route) => {
      consentRequests.push(route.request().url())
      await route.fulfill({ body: '' })
    })
    const authorizationAnswered = page.waitForEvent('requestfinished', (request) =>
      request.url().includes('/api/me/calendar-time-off/google/authorization'))
    releaseAuthorization()
    await authorizationAnswered
    // Let the page read the answer before checking that it stayed.
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => setTimeout(resolve, 0))
    }))
    await expect(page).toHaveURL(/\/home$/u)
    expect(consentRequests).toEqual([])
  })

  test('Issue #431: 管理者がメンバーの表示名を修正できる', async ({ page }) => {
    const renameBodies: unknown[] = []
    await page.route('**/api/workspace/members/sato%40example.com/name', async (route) => {
      expect(route.request().method()).toBe('PUT')
      renameBodies.push(route.request().postDataJSON())
      await route.fulfill({ json: { member: {} } })
    })

    await page.goto('/settings')
    const row = page.getByTestId('workspace-member-sato-example-com')
    await expect(row).toBeVisible()
    await expect(page.getByTestId('workspace-member-demo-example-com')
      .getByRole('button', { name: '表示名を修正' })).toHaveCount(0)
    await row.getByRole('button', { name: '表示名を修正' }).click()
    await row.getByRole('textbox', { name: '表示名' }).fill('佐藤 花子')
    await row.getByRole('button', { name: '保存', exact: true }).click()
    await expect(row.getByRole('button', { name: '表示名を修正' })).toBeVisible()
    expect(renameBodies).toEqual([{ name: '佐藤 花子', expectedVersion: 2 }])
  })

  test('Issue #432: 管理者がメンバーの最終ログインを見て、古い順に並べ替えられる', async ({ page }) => {
    await page.goto('/settings')
    const firstRow = page.getByTestId('workspace-member-ledger').locator('tbody tr').first()
    await expect(page.getByTestId('workspace-member-last-sign-in-demo-example-com'))
      .toContainText('最終ログイン: 2026/07/10')
    await expect(page.getByTestId('workspace-member-last-sign-in-sato-example-com'))
      .toHaveText('最終ログイン: 記録なし')
    await expect(firstRow).toHaveAttribute('data-testid', 'workspace-member-demo-example-com')

    // sato has no recorded sign-in, so it comes first.
    await page.getByTestId('workspace-member-sort').selectOption('last-sign-in')
    await expect(firstRow).toHaveAttribute('data-testid', 'workspace-member-sato-example-com')
    await page.getByTestId('workspace-member-sort').selectOption('default')
    await expect(firstRow).toHaveAttribute('data-testid', 'workspace-member-demo-example-com')
  })

  test('設定画面で Workspace member と invitation lifecycle を確認付きで管理できる', async ({ page }) => {
    let invitationCreates = 0
    let invitationActions = 0
    let memberUpdateAttempts = 0

    await page.route('**/api/workspace/invitations', async (route) => {
      invitationCreates += 1
      expect(route.request().method()).toBe('POST')
      expect(route.request().postDataJSON()).toEqual({
        email: 'new.member@example.com',
        name: 'New Member',
        role: 'member',
      })
      await route.fulfill({
        status: 201,
        json: {
          invitation: {
            createdAt: '2026-07-11T04:00:00.000Z',
            deliveryStatus: 'pending',
            email: 'new.member@example.com',
            expiresAt: '2026-07-18T04:00:00.000Z',
            id: 'invitation-new',
            identityOwnership: 'workspace-created',
            name: 'New Member',
            role: 'member',
            status: 'pending',
            updatedAt: '2026-07-11T04:00:00.000Z',
            version: 1,
          },
        },
      })
    })
    await page.route(/.*\/api\/workspace\/invitations\/[^/]+\/(?:resend|revoke|reinvite)$/, async (route) => {
      invitationActions += 1
      expect(route.request().method()).toBe('POST')
      await route.fulfill({ json: { invitation: {} } })
    })
    await page.route(/.*\/api\/workspace\/members\/(?!sign-in-security$)[^/]+$/, async (route) => {
      memberUpdateAttempts += 1
      expect(route.request().method()).toBe('PATCH')
      expect(route.request().postDataJSON()).toEqual({
        expectedVersion: 2,
        role: 'guest',
      })

      if (memberUpdateAttempts === 1) {
        await route.fulfill({ status: 409, json: { message: 'workspace.member.version_conflict' } })
        return
      }

      await route.fulfill({ json: { member: {} } })
    })

    await page.goto('/settings')

    await expect(page.getByTestId('workspace-access-panel')).toBeVisible()
    await expect(page.getByTestId('workspace-invitation-invitation-failed')).toContainText('配信失敗')
    await expect(page.getByTestId('workspace-invitation-invitation-expired')).toContainText('期限切れ')
    await expect(page.getByTestId('workspace-member-demo-example-com').getByRole('button', { name: '利用停止' })).toBeDisabled()

    const inviteForm = page.getByTestId('workspace-invite-form')
    await inviteForm.locator('input[name="email"]').fill('new.member@example.com')
    await inviteForm.locator('input[name="name"]').fill('New Member')
    await inviteForm.getByRole('button', { name: '招待を作成' }).click()
    await expect.poll(() => invitationCreates).toBe(1)

    await page.getByTestId('workspace-member-role-sato-example-com').selectOption('guest')
    const roleDialog = page.getByRole('dialog', { name: 'Workspace ロールを変更しますか？' })
    await expect(roleDialog).toBeVisible()
    await roleDialog.getByRole('button', { name: 'ロールを変更' }).click()
    await expect(roleDialog.getByRole('alert')).toContainText('別の管理者が先に更新しました')
    await roleDialog.getByRole('button', { name: 'ロールを変更' }).click()
    await expect(roleDialog).toHaveCount(0)
    expect(memberUpdateAttempts).toBe(2)

    const failedInvitation = page.getByTestId('workspace-invitation-invitation-failed')
    await failedInvitation.getByRole('button', { name: '再送' }).click()
    const resendDialog = page.getByRole('dialog', { name: '招待を再送しますか？' })
    await resendDialog.getByRole('button', { name: '再送' }).click()
    await expect(resendDialog).toHaveCount(0)

    const expiredInvitation = page.getByTestId('workspace-invitation-invitation-expired')
    await expiredInvitation.getByRole('button', { name: '再招待' }).click()
    const reinviteDialog = page.getByRole('dialog', { name: '新しい招待を作成しますか？' })
    await reinviteDialog.getByRole('button', { name: '再招待' }).click()
    await expect(reinviteDialog).toHaveCount(0)
    expect(invitationActions).toBe(2)

    await expect(page.getByTestId('workspace-member-mfa-summary')).toContainText('1 人')
    await expect(page.getByTestId('workspace-member-mfa-sato-example-com')).toContainText('MFA未登録')
  })

  test('Issue #239: 利用停止や異動の前にメンバーの担当を別のメンバーへ引き継ぐ', async ({ page }) => {
    let previewBody: unknown
    let appliedItems = 0
    await page.route(/\/api\/bulk-operations\/preview$/u, async (route) => {
      previewBody = route.request().postDataJSON()
      const body = previewBody as { action: unknown, items: Array<{ teamId: string, workItemId: string, expectedRevision: number }> }
      await route.fulfill({
        json: {
          action: body.action,
          canApply: true,
          items: body.items.map((item) => ({ ...item, retryable: false, status: 'ready', undoable: false })),
          operationToken: 'handover-preview',
        },
      })
    })
    await page.route(/\/api\/bulk-operations$/u, async (route) => {
      const body = route.request().postDataJSON() as { action: unknown, items: Array<{ teamId: string, workItemId: string, expectedRevision: number }> }
      appliedItems = body.items.length
      await route.fulfill({
        status: 201,
        json: {
          schemaVersion: 1,
          id: 'bulk-handover',
          workspaceId: 'workspace-demo',
          actorMemberKey: 'demo@example.com',
          revision: 2,
          status: 'succeeded',
          action: body.action,
          items: body.items.map((item) => ({
            ...item,
            resultingRevision: item.expectedRevision + 1,
            retryable: false,
            status: 'succeeded',
            undoable: true,
          })),
          createdAt: '2026-07-11T00:00:00.000Z',
          updatedAt: '2026-07-11T00:00:01.000Z',
        },
      })
    })

    await page.goto('/settings')
    await page.getByTestId('workspace-member-handover-sato-example-com').click()
    const dialog = page.getByTestId('member-work-handover-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('member-work-handover-summary')).toContainText('責任者')
    await expect(dialog.getByTestId('member-work-handover-preview')).toBeDisabled()
    await dialog.getByTestId('member-work-handover-successor').selectOption('demo@example.com')
    await dialog.getByTestId('member-work-handover-preview').click()
    await expect(dialog.getByTestId('bulk-operation-review')).toBeVisible()
    expect(previewBody).toMatchObject({
      workspaceId: 'workspace-demo',
      action: { type: 'reassign-member', fromMemberUserId: 'sato@example.com', toMemberUserId: 'demo@example.com' },
    })
    await dialog.getByRole('button', { name: '適用' }).click()
    await expect.poll(() => appliedItems).toBeGreaterThan(0)
    await expect(dialog.getByTestId('bulk-operation-review')).toContainText('bulk-handover')
  })

  test('Issue #432: 一括招待で読込中のファイルより後に選んだ大きすぎるファイルの結果を残す', async ({ page }) => {
    // Holds the read of slow.csv until the test releases it, so a second file can be chosen first.
    await page.addInitScript(() => {
      const read = File.prototype.text
      const holder: { release?: () => void } = {}
      Object.assign(window, { releaseSlowFile: () => holder.release?.() })
      File.prototype.text = function (this: File) {
        if (this.name !== 'slow.csv') return read.call(this)
        return new Promise<void>((resolve) => {
          holder.release = resolve
        }).then(() => read.call(this)).finally(() => {
          // Lets the test wait until the stale read has finished.
          setTimeout(() => Object.assign(window, { slowFileDone: true }), 0)
        })
      }
    })
    await page.goto('/settings')

    const input = page.getByTestId('workspace-bulk-invite-input')
    await input.fill('kept@example.com')
    const file = page.getByTestId('workspace-bulk-invite-file')
    await file.setInputFiles({ buffer: Buffer.from('slow@example.com'), mimeType: 'text/csv', name: 'slow.csv' })
    await expect(page.getByTestId('workspace-bulk-invite-check')).toBeDisabled()

    await file.setInputFiles({
      buffer: Buffer.alloc(1024 * 1024 + 1, 'a'),
      mimeType: 'text/csv',
      name: 'large.csv',
    })
    await expect(page.getByTestId('workspace-bulk-invite-check')).toBeEnabled()
    await page.evaluate(() => {
      const release: unknown = Reflect.get(window, 'releaseSlowFile')
      if (typeof release === 'function') release()
    })

    await page.waitForFunction(() => Reflect.get(window, 'slowFileDone') === true)
    await expect(page.getByText('CSV ファイルが大きすぎます（1 MB まで）。')).toBeVisible()
    await expect(input).toHaveValue('kept@example.com')
    await expect(page.getByTestId('workspace-bulk-invite-check')).toBeEnabled()
  })

  test('設定画面で管理者がメンバーにパスワード再設定を送ると監査付きで実行する', async ({ page }) => {
    let passwordResets = 0

    await page.route('**/api/workspace/members/sato%40example.com/password-reset', async (route) => {
      passwordResets += 1
      expect(route.request().method()).toBe('POST')
      expect(route.request().headers()['idempotency-key']).toBeTruthy()
      await route.fulfill({ status: 202, json: { sent: true } })
    })

    await page.goto('/settings')

    const member = page.getByTestId('workspace-member-sato-example-com')
    await member.getByRole('button', { name: 'パスワード再設定を送る' }).click()
    const dialog = page.getByRole('dialog', { name: 'パスワード再設定を送りますか？' })
    await expect(dialog).toContainText('監査ログに記録されます')
    await dialog.getByRole('button', { name: 'パスワード再設定を送る' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.getByRole('status').filter({ hasText: '佐藤 花子 に確認コードを送りました。' })).toBeVisible()
    expect(passwordResets).toBe(1)
    await expect(page.getByTestId('workspace-member-demo-example-com').getByRole('button', { name: 'パスワード再設定を送る' })).toHaveCount(0)
  })

  test('Issue #427: メンバーの MFA をリセットするとボタンが消えても同じ行にフォーカスを戻す', async ({ page }) => {
    let mfaEnrolled = true

    await page.route('**/api/workspace/members/sign-in-security', async (route) => {
      await route.fulfill({
        json: {
          members: [
            { memberKey: 'demo@example.com', mfa: 'enrolled', passwordReset: 'available' },
            { memberKey: 'sato@example.com', mfa: mfaEnrolled ? 'enrolled' : 'not-enrolled', passwordReset: 'available' },
          ],
        },
      })
    })
    await page.route('**/api/workspace/members/sato%40example.com/mfa-reset', async (route) => {
      expect(route.request().method()).toBe('POST')
      mfaEnrolled = false
      await route.fulfill({ json: { reset: true } })
    })

    await page.goto('/settings')

    const member = page.getByTestId('workspace-member-sato-example-com')
    await member.getByRole('button', { name: 'MFAをリセット' }).click()
    const dialog = page.getByRole('dialog', { name: 'MFA をリセットしますか？' })
    await dialog.getByRole('button', { name: 'MFAをリセット' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(member.getByRole('button', { name: 'MFAをリセット' })).toHaveCount(0)
    // The reset button is gone, so focus stays in the same row instead of falling to the page.
    await expect(member.locator(':focus')).toHaveCount(1)
  })

  test('タスク画面から新規タスクを登録できる', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.getByRole('button', { name: '詳細登録', exact: true }).click()

    await createTaskForm.locator('input[name="title"]').fill('新規タスク')
    await createTaskForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')
    await createTaskForm.locator('select[name="scheduleMode"]').selectOption('due-date')
    await createTaskForm.locator('input[name="scheduleDueDate"]').fill('2026-06-20')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(page.getByTestId('task-row-new-task').getByText('新規タスク')).toBeVisible()
    expect(requestCounts.issueCreates).toBe(1)
  })

  test('クイックと詳細の往復は全入力を保持し、保護後の詳細送信 payload を保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamWorkItemConfigurations: {
        'core-team': teamWorkItemConfigurationFixture,
      },
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    let createBody: unknown
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        createBody = route.request().postDataJSON()
      }
      await route.fallback()
    })

    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('mode-roundtrip-payload')
    await createTaskForm.locator('select[name="assigneeUserId"]').selectOption('sato@example.com')

    await createTaskForm.getByRole('button', { name: 'クイック登録', exact: true }).click()
    await createTaskForm.locator('input[name="dueDate"]').fill('2026-06-20')
    await createTaskForm.locator('input[name="dueDate"]').fill('')
    await createTaskForm.getByRole('button', { name: '詳細登録', exact: true }).click()
    await createTaskForm.locator('select[name="scheduleMode"]').selectOption('date-range')
    await createTaskForm.locator('input[name="scheduleStartDate"]').fill('2026-06-21')
    await createTaskForm.locator('input[name="scheduleEndDate"]').fill('2026-06-24')
    await createTaskForm.locator('select[name="scheduleMode"]').selectOption('milestone')
    await createTaskForm.locator('input[name="scheduleMilestoneDate"]').fill('2026-06-25')
    await createTaskForm.locator('select[name="scheduleMode"]').selectOption('date-range')
    await createTaskForm.locator('input[name="scheduleEffortMinutes"]').fill('240')
    await createTaskForm.locator('select[name="workflowStatusId"]').selectOption('ready')
    await createTaskForm.locator('select[name="priority"]').selectOption('high')
    await createTaskForm.getByLabel('Customer impact').fill('ModeRoundtripKeepsThisValid')
    await createTaskForm.getByLabel('Risk level').selectOption('moderate')
    await createTaskForm.getByLabel('Budget').fill('99999999')

    await createTaskForm.getByRole('button', { name: 'クイック登録', exact: true }).click()
    await createTaskForm.evaluate((form) => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await expect(createTaskForm).toContainText('詳細登録に戻ってから登録してください。')
    expect(requestCounts.issueCreates).toBe(0)

    await createTaskForm.getByRole('button', { name: '詳細登録', exact: true }).click()
    await expect(createTaskForm.getByText('詳細登録に戻ってから登録してください。')).toHaveCount(0)
    await expect(createTaskForm.locator('input[name="scheduleStartDate"]')).toHaveValue('2026-06-21')
    await expect(createTaskForm.locator('input[name="scheduleEndDate"]')).toHaveValue('2026-06-24')
    await expect(createTaskForm.locator('input[name="scheduleMilestoneDate"]')).toHaveValue('2026-06-25')
    await expect(createTaskForm.locator('input[name="scheduleEffortMinutes"]')).toHaveValue('240')
    await expect(createTaskForm.locator('select[name="workflowStatusId"]')).toHaveValue('ready')
    await expect(createTaskForm.locator('select[name="priority"]')).toHaveValue('high')
    await expect(createTaskForm.getByLabel('Budget')).toHaveValue('99999999')

    await createTaskForm.getByLabel('Budget').fill('1000000')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    await expect.poll(() => requestCounts.issueCreates).toBe(1)
    await expect(page).toHaveURL(/(?:[?&])issueId=mode-roundtrip-payload/u)
    await expect(page.getByTestId('task-detail-pane')).toContainText('mode-roundtrip-payload')
    expect(requestCounts.issueCreates).toBe(1)
    expect(createBody).toMatchObject({
      assigneeUserId: 'sato@example.com',
      priority: 'high',
      title: 'mode-roundtrip-payload',
      workflowStatusId: 'ready',
      schedule: {
        endDate: '2026-06-24',
        mode: 'date-range',
        plannedEffortMinutes: 240,
        startDate: '2026-06-21',
      },
    })
    expect(createBody).toMatchObject({
      customFieldValues: {
        budget: 1000000,
      },
    })
  })

  test('入力済みの作成パネルから既存タスクを開く操作は破棄確認を待つ', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    const titleInput = createTaskForm.locator('input[name="title"]')
    await titleInput.fill('keep-before-opening-task')

    const dialogMessages: string[] = []
    page.once('dialog', async (dialog) => {
      dialogMessages.push(dialog.message())
      await dialog.dismiss()
    })
    await page.getByTestId('task-row-wireframe').click()

    expect(dialogMessages).toHaveLength(1)
    await expect(titleInput).toHaveValue('keep-before-opening-task')
    await expect(page).not.toHaveURL(/(?:[?&])issueId=/u)

    page.once('dialog', async (dialog) => {
      await dialog.accept()
    })
    await page.getByTestId('task-row-wireframe').click()
    await expect(page).toHaveURL(/(?:[?&])issueId=wireframe/u)
    await expect(createTaskForm).toHaveCount(0)

    await page.getByRole('button', { name: '新規タスク' }).click()
    const reopenedCreateTaskForm = page.getByTestId('create-task-form')
    const reopenedTitleInput = reopenedCreateTaskForm.locator('input[name="title"]')
    await expect(reopenedTitleInput).toHaveValue('')
    await reopenedTitleInput.fill('replacement-draft-after-discard')
    const currentWireframeUrl = page.url()

    page.once('dialog', async (dialog) => {
      dialogMessages.push(dialog.message())
      await dialog.dismiss()
    })
    await page.getByTestId('task-row-brand-guideline').click()

    expect(dialogMessages).toHaveLength(2)
    await expect(reopenedTitleInput).toHaveValue('replacement-draft-after-discard')
    await expect(page).toHaveURL(currentWireframeUrl)
  })

  test('入力済みの作成パネルはブラウザ戻るの破棄確認を待つ', async ({ page }) => {
    await page.goto('/home')
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    const titleInput = createTaskForm.locator('input[name="title"]')
    await titleInput.fill('keep-before-browser-back')

    page.once('dialog', async (dialog) => {
      await dialog.dismiss()
    })
    await page.evaluate(() => window.history.back())
    await expect(page).toHaveURL('/projects/refero/plan?mode=list')
    await expect(titleInput).toHaveValue('keep-before-browser-back')

    page.once('dialog', async (dialog) => {
      await dialog.accept()
    })
    await page.evaluate(() => window.history.back())
    await expect(page).toHaveURL('/home')

    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })).toBe(false)
  })

  test('Project切り替えで破棄を承認した後は空のフォームをbeforeunloadで保護しない', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    await page.getByTestId('create-task-form').locator('input[name="title"]').fill('discarded-project-draft')

    page.once('dialog', async (dialog) => {
      await dialog.accept()
    })
    const sidebar = page.getByLabel('メインサイドバー')
    await sidebar.getByRole('button', { name: 'ブランド刷新', exact: true }).click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
    await sidebar.getByRole('button', { name: 'Refero', exact: true }).click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })).toBe(false)
  })

  test('作成フォームを破棄して共有ヘッダーからログアウトできる', async ({ page }) => {
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    await page.getByTestId('create-task-form').locator('input[name="title"]').fill('logout-draft')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('logout-comment-draft')

    await page.route('**/api/auth/sso/discovery?*', async (route) => {
      await route.fulfill({
        json: { loginMode: 'password-or-sso', ssoRequired: false },
      })
    })
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        json: {
          accessToken: 'test-access-token',
          expiresAt: Date.now() + 60 * 60 * 1000,
          tokenType: 'Bearer',
        },
      })
    })

    page.once('dialog', async (dialog) => {
      await dialog.accept()
    })
    await page.getByLabel('メインサイドバー').getByRole('button', { name: /^ホーム/ }).click()
    await expect(page).toHaveURL('/home')
    await page.getByRole('button', { name: 'ログアウト', exact: true }).click()
    await expect(page).toHaveURL('/')
    await mockCurrentUser(page, 'next-user@example.com', 'Next User', 'workspace-next')
    await page.getByLabel('メールアドレス').fill('next-user@example.com')
    await page.getByRole('button', { name: '続行', exact: true }).click()
    await page.getByLabel('パスワード', { exact: true }).fill('NextUser123!')
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()
    await expect(page).toHaveURL('/home')
    await expect(page.getByLabel('メインサイドバー').getByRole('button', { name: /^ホーム/ })).toBeVisible()
    await page.getByLabel('メインサイドバー').getByRole('button', { name: 'Refero', exact: true }).click()
    // Opening a Project from outside its Work Item list starts at its overview (#341).
    await expect(page).toHaveURL('/projects/refero/overview?teamId=core-team')
    await page.getByTestId('project-tab-plan').click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team')
    await page.getByTestId('plan-create').click()
    // The plan opens the Team's create form, starting in the Project.
    await expect(page).toHaveURL('/teams/core-team/issues')
    const nextUserCreateForm = page.getByTestId('create-issue-form')
    await expect(nextUserCreateForm.locator('input[name="title"]')).toHaveValue('')
    await expect(nextUserCreateForm).not.toContainText('logout-draft')
    await expect(nextUserCreateForm.locator('textarea[name="description"]')).toHaveValue('')
    await expect.poll(() => page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })).toBe(false)
  })

  test('認証 principal と Workspace の再検証でコメント下書きを別 scope へ持ち越さない', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const body = page.locator('textarea[name="body"]')
    await expect(body).toBeVisible()
    await body.fill('旧 Workspace に残さないコメント下書き')

    await page.waitForTimeout(10_100)
    await mockCurrentUser(page, 'workspace-next@example.com', 'Workspace Next User', 'workspace-next')
    const currentUserResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/auth/me',
    )
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    const completedCurrentUserResponse = await currentUserResponse
    await completedCurrentUserResponse.finished()
    await expect(page).toHaveURL(/\/projects\/refero\/plan\?teamId=core-team&issueId=wireframe/)
    await expect(page.locator('textarea[name="body"]')).toHaveValue('')
    await expect.poll(() => page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })).toBe(false)
  })

  for (const oldPostStatus of [201, 401] as const) {
    test(`ログアウト後の旧作成結果は新しい認証スコープを変更しない (${oldPostStatus})`, async ({ page }) => {
      await mockAuthenticatedTaskPage(page)
      let releaseOldCreate: (() => void) | undefined
      let oldCreateArrived: (() => void) | undefined
      const oldCreateReleased = new Promise<void>((resolve) => {
        releaseOldCreate = resolve
      })
      const oldCreateRequestArrived = new Promise<void>((resolve) => {
        oldCreateArrived = resolve
      })
      let oldCreateRequestCount = 0
      await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
        if (route.request().method() !== 'POST') {
          await route.fallback()
          return
        }
        oldCreateRequestCount += 1
        oldCreateArrived?.()
        await oldCreateReleased
        if (oldPostStatus === 401) {
          await route.fulfill({
            status: 401,
            json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
          })
          return
        }
        await route.fallback()
      })
      await page.route('**/api/auth/sso/discovery?*', async (route) => {
        await route.fulfill({
          json: { loginMode: 'password-or-sso', ssoRequired: false },
        })
      })
      await page.route('**/api/auth/login', async (route) => {
        await route.fulfill({
          json: {
            accessToken: 'test-access-token',
            expiresAt: Date.now() + 60 * 60 * 1000,
            tokenType: 'Bearer',
          },
        })
      })

      await page.goto('/projects/refero/plan?mode=list')
      await page.getByRole('button', { name: '新規タスク', exact: true }).click()
      const oldForm = page.getByTestId('create-task-form')
      await oldForm.locator('input[name="title"]').fill(`old-auth-${oldPostStatus}`)
      const oldCreateResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/teams/core-team/issues',
      )
      await oldForm.getByRole('button', { name: '登録', exact: true }).click()
      await oldCreateRequestArrived

      page.once('dialog', async (dialog) => {
        await dialog.accept()
      })
      await page.getByLabel('メインサイドバー').getByRole('button', { name: /^ホーム/ }).click()
      await expect(page).toHaveURL('/home')
      await page.getByRole('button', { name: 'ログアウト', exact: true }).click()
      await expect(page).toHaveURL('/')
      await mockCurrentUser(page, 'next-user@example.com', 'Next User', 'workspace-next')
      await page.getByLabel('メールアドレス').fill('next-user@example.com')
      await page.getByRole('button', { name: '続行', exact: true }).click()
      await page.getByLabel('パスワード', { exact: true }).fill('NextUser123!')
      await page.getByRole('button', { name: 'ログイン', exact: true }).click()
      await expect(page).toHaveURL('/home')
      await page.getByLabel('メインサイドバー').getByRole('button', { name: 'Refero', exact: true }).click()
      // Opening a Project from outside its Work Item list starts at its overview (#341).
      await expect(page).toHaveURL('/projects/refero/overview?teamId=core-team')
      await page.getByTestId('project-tab-plan').click()
      await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team')
      await page.getByTestId('plan-create').click()
      // The plan opens the Team's create form, starting in the Project.
      await expect(page).toHaveURL('/teams/core-team/issues')
      const newForm = page.getByTestId('create-issue-form')
      const newTitle = newForm.locator('input[name="title"]')
      await expect(newTitle).toHaveValue('')
      await newTitle.fill(`new-auth-${oldPostStatus}`)

      releaseOldCreate?.()
      const completedOldCreateResponse = await oldCreateResponse
      await completedOldCreateResponse.finished()
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))

      await expect(page).toHaveURL('/teams/core-team/issues')
      await expect(newTitle).toHaveValue(`new-auth-${oldPostStatus}`)
      await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('mukuroji.auth')))).toBe(true)
      expect(oldCreateRequestCount).toBe(1)
    })
  }

  test('作成 API の失敗はフォームを保持し、同じ idempotency key で再試行できる', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      createIssueFailureCount: 1,
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: '新規タスク' }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('retryable-create')
    const failedCreateResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues',
    )
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    const completedFailedCreateResponse = await failedCreateResponse
    await completedFailedCreateResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))

    await expect(createTaskForm.getByRole('alert')).toContainText('タスク作成に失敗しました。')
    await expect(createTaskForm.getByRole('alert')).toHaveCount(1)
    await expect(page.getByTestId('task-action-feedback')).toHaveCount(0)
    await expect(createTaskForm.locator('input[name="title"]')).toHaveValue('retryable-create')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(page.getByTestId('task-row-retryable-create')).toContainText('retryable-create')
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    expect(requestCounts.issueCreates).toBe(2)
    expect(requestCounts.issueCreateIdempotencyKeys[0]).toBeTruthy()
    expect(requestCounts.issueCreateIdempotencyKeys[0]).toBe(
      requestCounts.issueCreateIdempotencyKeys[1],
    )
  })

  test('閉じた作成フォームの失敗をグローバル通知で確認して閉じられる', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let resolveCreateResponse: (() => void) | undefined
    const createResponseGate = new Promise<void>((resolve) => {
      resolveCreateResponse = resolve
    })
    let createRequestCount = 0
    let resolveCreateArrival: (() => void) | undefined
    const createArrival = new Promise<void>((resolve) => {
      resolveCreateArrival = resolve
    })
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      createRequestCount += 1
      resolveCreateArrival?.()
      await createResponseGate
      await route.fulfill({
        status: 500,
        json: { message: '閉じた作成フォームの失敗' },
      })
    })

    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('closed-failure')
    const failedCreateResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues',
    )
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    await createArrival

    page.once('dialog', async (dialog) => {
      await dialog.accept()
    })
    await page.getByRole('button', { name: '新規タスク' }).click()
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    resolveCreateResponse?.()
    const completedFailedCreateResponse = await failedCreateResponse
    await completedFailedCreateResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))

    const globalFailure = page.getByTestId('task-action-feedback')
    await expect(globalFailure).toContainText('閉じた作成フォームの失敗')
    await expect(globalFailure).toHaveAttribute('role', 'alert')
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    expect(createRequestCount).toBe(1)
    await globalFailure.getByRole('button', { name: '通知を閉じる' }).click()
    await expect(page.getByTestId('task-action-feedback')).toHaveCount(0)

    await page.getByRole('button', { name: '新規タスク' }).click()
    await expect(page.getByTestId('create-task-form')).toBeVisible()
    await expect(page.getByTestId('create-task-form').getByRole('alert')).toHaveCount(0)
  })

  test('500ms 遅延した作成失敗は入力を保持し、再試行を一度だけ送信する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let createAttempts = 0
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      createAttempts += 1
      await new Promise<void>((resolve) => setTimeout(resolve, 500))
      if (createAttempts === 1) {
        await route.fulfill({ status: 500, json: { message: '遅延した登録に失敗しました。' } })
        return
      }
      await route.fallback()
    })
    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('delayed-retry-create')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(createTaskForm).toContainText('遅延した登録に失敗しました。')
    await expect(createTaskForm.locator('input[name="title"]')).toHaveValue('delayed-retry-create')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    await expect(page.getByTestId('task-row-delayed-retry-create')).toContainText('delayed-retry-create')
    expect(createAttempts).toBe(2)
  })

  test('進行中の古い作成失敗は再表示した作成パネルを変更しない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let resolveFirstCreateArrival: (() => void) | undefined
    let resolveFirstCreateResponse: (() => void) | undefined
    let resolveSecondCreateArrival: (() => void) | undefined
    let resolveSecondCreateResponse: (() => void) | undefined
    let createRequestNumber = 0
    const firstCreateArrival = new Promise<void>((resolve) => {
      resolveFirstCreateArrival = resolve
    })
    const firstCreateResponse = new Promise<void>((resolve) => {
      resolveFirstCreateResponse = resolve
    })
    const secondCreateArrival = new Promise<void>((resolve) => {
      resolveSecondCreateArrival = resolve
    })
    const secondCreateResponse = new Promise<void>((resolve) => {
      resolveSecondCreateResponse = resolve
    })
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }

      const requestNumber = createRequestNumber + 1
      createRequestNumber = requestNumber
      if (requestNumber === 1) {
        resolveFirstCreateArrival?.()
        await firstCreateResponse
      } else if (requestNumber === 2) {
        resolveSecondCreateArrival?.()
        await secondCreateResponse
        await route.fallback()
        return
      } else {
        await route.fallback()
        return
      }

      await route.fulfill({
        status: 500,
        json: { message: '先行する登録に失敗しました。' },
      })
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    const firstResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues',
    )
    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('先行リクエスト')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    await firstCreateArrival

    page.on('dialog', async (dialog) => {
      await dialog.accept()
    })
    await page.getByRole('button', { name: '新規タスク' }).click()
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    await page.getByRole('button', { name: '新規タスク' }).click()
    await page.getByRole('button', { name: '新規タスク' }).click()
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    await page.getByRole('button', { name: '新規タスク' }).click()
    const finalForm = page.getByTestId('create-task-form')
    const finalTitle = finalForm.locator('input[name="title"]')
    await expect(finalForm.getByRole('button', { name: '登録中', exact: true })).toBeDisabled()
    await expect(finalTitle).toBeDisabled()
    await finalForm.evaluate((form) => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(createRequestNumber).toBe(1)

    resolveFirstCreateResponse?.()
    const completedFirstResponse = await firstResponse
    await completedFirstResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))

    await expect(finalTitle).toHaveValue('')
    await expect(finalForm.getByRole('alert')).toHaveCount(0)
    await expect(finalForm.getByRole('button', { name: '登録', exact: true })).toBeEnabled()
    await expect(finalTitle).toBeEnabled()

    await finalTitle.fill('replacement-create')
    await finalForm.getByRole('button', { name: '登録', exact: true }).click()
    await secondCreateArrival
    resolveSecondCreateResponse?.()
    await expect(page).toHaveURL(/issueId=/)
    expect(createRequestNumber).toBe(2)
    expect(requestCounts.issueCreates).toBe(1)
  })

  test('同じ Project の作成中は新しいフォームを編集可能にせず完了後に遷移する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let releaseCreate: (() => void) | undefined
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    let resolveCreateArrival: (() => void) | undefined
    const createRequestArrived = new Promise<void>((resolve) => {
      resolveCreateArrival = resolve
    })
    let createRequestNumber = 0
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      createRequestNumber += 1
      resolveCreateArrival?.()
      await createReleased
      await route.fallback()
    })

    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    const firstForm = page.getByTestId('create-task-form')
    await firstForm.locator('input[name="title"]').fill('same-project-old-success')
    await firstForm.getByRole('button', { name: '登録', exact: true }).click()

    await createRequestArrived
    const createButton = page.getByRole('button', { name: '新規タスク' })
    let discardDialogCount = 0
    page.once('dialog', async (dialog) => {
      discardDialogCount += 1
      expect(dialog.message()).toContain('破棄')
      await dialog.accept()
    })
    await createButton.click()
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    await expect(createButton).toHaveAttribute('aria-expanded', 'false')
    expect(discardDialogCount).toBe(1)

    await createButton.click()
    await expect(createButton).toHaveAttribute('aria-expanded', 'true')
    const replacementForm = page.getByTestId('create-task-form')
    await expect(replacementForm.locator('input[name="title"]')).toHaveValue('')
    await expect(replacementForm.locator('input[name="title"]')).toBeDisabled()
    await expect(replacementForm.getByRole('button', { name: '登録中', exact: true })).toBeDisabled()
    expect(discardDialogCount).toBe(1)

    const createResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues',
    )
    releaseCreate?.()
    const completedCreateResponse = await createResponse
    await completedCreateResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    await expect(page).toHaveURL(/issueId=same-project-old-success/)
    expect(createRequestNumber).toBe(1)
  })

  test('作成 POST の遅延完了は切り替え後の Project を移動させない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let releaseCreate: (() => void) | undefined
    let createArrived: (() => void) | undefined
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    const createRequestArrived = new Promise<void>((resolve) => {
      createArrived = resolve
    })
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      createArrived?.()
      await createReleased
      await route.fallback()
    })

    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('scope-delayed-create')
    const createResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues',
    )
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    await createRequestArrived

    page.on('dialog', async (dialog) => {
      await dialog.accept()
    })
    const sidebar = page.getByLabel('メインサイドバー')
    await sidebar.getByRole('button', { name: 'ブランド刷新', exact: true }).click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
    await sidebar.getByRole('button', { name: 'Refero', exact: true }).click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const replacementForm = page.getByTestId('create-task-form')
    await replacementForm.locator('input[name="title"]').fill('new-scope-draft')
    releaseCreate?.()
    const completedCreateResponse = await createResponse
    await completedCreateResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
    await expect(replacementForm.locator('input[name="title"]')).toHaveValue('new-scope-draft')
  })

  test('切り替え後に遅延した作成 POST の認証失効は新しい Project をログアウトさせない', async ({
    page,
  }) => {
    await mockAuthenticatedTaskPage(page)
    let releaseCreate: (() => void) | undefined
    let createArrived: (() => void) | undefined
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    const createRequestArrived = new Promise<void>((resolve) => {
      createArrived = resolve
    })
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      createArrived?.()
      await createReleased
      await route.fulfill({
        status: 401,
        json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
      })
    })

    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('scope-delayed-auth-create')
    const createResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues',
    )
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    await createRequestArrived

    page.on('dialog', async (dialog) => {
      await dialog.accept()
    })
    const sidebar = page.getByLabel('メインサイドバー')
    await sidebar.getByRole('button', { name: 'ブランド刷新', exact: true }).click()
    await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
    await sidebar.getByRole('button', { name: 'Refero', exact: true }).click()
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const replacementForm = page.getByTestId('create-task-form')
    await replacementForm.locator('input[name="title"]').fill('new-auth-scope-draft')
    releaseCreate?.()
    const completedCreateResponse = await createResponse
    await completedCreateResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
    await expect(page).not.toHaveURL(/\/login\?returnTo=/)
    await expect(replacementForm.locator('input[name="title"]')).toHaveValue('new-auth-scope-draft')
    await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('mukuroji.auth')))).toBe(true)
  })

  for (const oldPostStatus of [201, 401] as const) {
    test(`作成破棄の確認直後に完了した旧 POST は遷移先を変更しない (${oldPostStatus})`, async ({ page }) => {
      await mockAuthenticatedTaskPage(page)
      let releaseCreate: (() => void) | undefined
      let createArrived: (() => void) | undefined
      const createReleased = new Promise<void>((resolve) => {
        releaseCreate = resolve
      })
      const createRequestArrived = new Promise<void>((resolve) => {
        createArrived = resolve
      })
      await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
        if (route.request().method() !== 'POST') {
          await route.fallback()
          return
        }
        createArrived?.()
        await createReleased
        if (oldPostStatus === 401) {
          await route.fulfill({
            status: 401,
            json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
          })
          return
        }
        await route.fallback()
      })

      await page.goto('/projects/refero/plan?mode=list')
      await page.getByRole('button', { name: '新規タスク', exact: true }).click()
      const createTaskForm = page.getByTestId('create-task-form')
      await createTaskForm.locator('input[name="title"]').fill(`discarded-${oldPostStatus}`)
      const createResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/teams/core-team/issues',
      )
      await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
      await createRequestArrived

      const discardDialog = new Promise<void>((resolve) => {
        page.once('dialog', async (dialog) => {
          expect(dialog.message()).toContain('破棄')
          await dialog.accept()
          releaseCreate?.()
          resolve()
        })
      })
      await page.getByLabel('メインサイドバー').getByRole('button', {
        name: 'ブランド刷新',
        exact: true,
      }).click()
      await discardDialog
      const completedCreateResponse = await createResponse
      await completedCreateResponse.finished()
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))

      await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
      await expect(page.getByText(`discarded-${oldPostStatus}`, { exact: true })).toHaveCount(0)
      await expect(page).not.toHaveURL(/\/login\?returnTo=/)
      await expect(page.getByTestId('task-action-feedback')).toHaveCount(0)
    })
  }

  for (const oldPostStatus of [201, 401] as const) {
    test(`保存中にヘッダーで作成フォームを閉じてから Scope を離れても旧 POST は戻らない (${oldPostStatus})`, async ({ page }) => {
      await mockAuthenticatedTaskPage(page)
      let createPostAttempts = 0
      let releaseCreate: (() => void) | undefined
      let createArrived: (() => void) | undefined
      const createReleased = new Promise<void>((resolve) => {
        releaseCreate = resolve
      })
      const createRequestArrived = new Promise<void>((resolve) => {
        createArrived = resolve
      })
      await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
        if (route.request().method() !== 'POST') {
          await route.fallback()
          return
        }
        createPostAttempts += 1
        createArrived?.()
        await createReleased
        if (oldPostStatus === 401) {
          await route.fulfill({
            status: 401,
            json: { code: 'EnterpriseSessionExpired', message: 'Session expired.' },
          })
          return
        }
        await route.fallback()
      })

      await page.goto('/projects/refero/plan?mode=list')
      await page.getByRole('button', { name: '新規タスク', exact: true }).click()
      const createTaskForm = page.getByTestId('create-task-form')
      await createTaskForm.locator('input[name="title"]').fill(`closed-pending-${oldPostStatus}`)
      const createResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/teams/core-team/issues',
      )
      await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
      await createRequestArrived

      const closeDialog = page.waitForEvent('dialog').then(async (dialog) => {
        expect(dialog.message()).toContain('破棄')
        await dialog.accept()
      })
      await Promise.all([
        closeDialog,
        page.getByRole('button', { name: '新規タスク', exact: true }).click(),
      ])
      await expect(page.getByTestId('create-task-form')).toHaveCount(0)

      const navigateAway = page.getByLabel('メインサイドバー').getByRole('button', {
        name: 'ブランド刷新',
        exact: true,
      })
      await navigateAway.dispatchEvent('click')
      releaseCreate?.()
      const completedCreateResponse = await createResponse
      await completedCreateResponse.finished()
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))

      await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
      await expect(page).not.toHaveURL(/issueId=/)
      await expect(page).not.toHaveURL(/\/login\?returnTo=/)
      await expect(page.getByText(`closed-pending-${oldPostStatus}`, { exact: true })).toHaveCount(0)
      expect(createPostAttempts).toBe(1)
      await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('mukuroji.auth')))).toBe(true)
    })
  }

  test('閉じた作成保存中にコメント破棄を拒否しても同一 scope の保存を無効化しない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    let createPostAttempts = 0
    let releaseCreate: (() => void) | undefined
    let createArrived: (() => void) | undefined
    const createReleased = new Promise<void>((resolve) => {
      releaseCreate = resolve
    })
    const createRequestArrived = new Promise<void>((resolve) => {
      createArrived = resolve
    })
    await page.route(/.*\/api\/teams\/core-team\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      createPostAttempts += 1
      createArrived?.()
      await createReleased
      await route.fallback()
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    const commentBody = page.locator('textarea[name="body"]')
    await commentBody.fill('作成保存中も保持するコメント下書き')
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    const createdTitle = 'closed-pending-comment'
    await createTaskForm.locator('input[name="title"]').fill(createdTitle)
    const createResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/teams/core-team/issues',
    )
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()
    await createRequestArrived

    const createDiscardDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('タスク')
      await dialog.accept()
    })
    await Promise.all([
      createDiscardDialog,
      page.getByRole('button', { name: '新規タスク', exact: true }).click(),
    ])
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)

    const commentDiscardDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメント')
      await dialog.dismiss()
    })
    await Promise.all([
      commentDiscardDialog,
      page.getByLabel('メインサイドバー').getByRole('button', {
        name: 'ブランド刷新',
        exact: true,
      }).click(),
    ])
    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(commentBody).toHaveValue('作成保存中も保持するコメント下書き')

    const createdDetailDialog = page.waitForEvent('dialog').then(async (dialog) => {
      expect(dialog.message()).toContain('コメント')
      await dialog.accept()
    })
    releaseCreate?.()
    const completedCreateResponse = await createResponse
    await completedCreateResponse.finished()
    await createdDetailDialog
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    expect(createPostAttempts).toBe(1)
    await expect(page).toHaveURL(new RegExp(`issueId=${createdTitle}`))
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: createdTitle,
    })).toBeVisible()
  })

  test('作成 POST 成功後の一覧再取得失敗でも作成を重複実行せず詳細へ遷移する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      postCreateProjectIssueFailureCount: 1,
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: '新規タスク' }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('refresh-failure-single-create')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(page).toHaveURL(/issueId=refresh-failure-single-create/)
    const taskDetailPane = page.getByTestId('task-detail-pane')
    await expect(taskDetailPane.getByRole('heading', {
      name: 'refresh-failure-single-create',
    })).toBeVisible()
    await expect(taskDetailPane.getByRole('textbox', { name: 'Issue' })).toHaveValue(
      'refresh-failure-single-create',
    )
    const taskRefreshError = page.getByTestId('tasks-error')
    await expect(taskRefreshError).toContainText('タスク一覧を取得できませんでした')
    await expect(taskRefreshError.getByRole('alert')).toHaveCount(1)
    await page.getByTestId('project-task-error').getByRole('button', { name: '再読み込み', exact: true }).click()
    await expect.poll(() => requestCounts.projectIssues.refero ?? 0).toBe(3)
    await expect(taskRefreshError).toHaveCount(0)
    await expect(page.getByTestId('task-row-refresh-failure-single-create')).toContainText(
      'refresh-failure-single-create',
    )
    expect(requestCounts.issueCreates).toBe(1)
  })

  test('作成直後の古い一覧応答でも作成したタスクの詳細を表示する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      postCreateProjectIssueStaleResponseCount: 1,
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: '新規タスク' }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('stale-list-create')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(page).toHaveURL(/issueId=stale-list-create/)
    const taskDetailPane = page.getByTestId('task-detail-pane')
    await expect(taskDetailPane.getByRole('heading', { name: 'stale-list-create' })).toBeVisible()
    await expect(taskDetailPane.getByRole('textbox', { name: 'Issue' })).toHaveValue(
      'stale-list-create',
    )
    expect(requestCounts.issueCreates).toBe(1)
  })

  test('作成後の一覧取得失敗から古い一覧へ再試行しても選択中タスクを保持する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      postCreateProjectIssueFailureCount: 1,
      postCreateProjectIssueStaleResponseCount: 2,
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: '新規タスク' }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('refresh-stale-list-create')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(page).toHaveURL(/issueId=refresh-stale-list-create/)
    const taskRefreshError = page.getByTestId('tasks-error')
    await expect(taskRefreshError).toContainText('タスク一覧を取得できませんでした')
    await page.getByTestId('project-task-error').getByRole('button', { name: '再読み込み', exact: true }).click()
    await expect.poll(() => requestCounts.projectIssues.refero ?? 0).toBe(3)

    const taskDetailPane = page.getByTestId('task-detail-pane')
    await expect(taskRefreshError).toHaveCount(0)
    await expect(taskDetailPane.getByRole('heading', {
      name: 'refresh-stale-list-create',
    })).toBeVisible()
    await expect(taskDetailPane.getByRole('textbox', { name: 'Issue' })).toHaveValue(
      'refresh-stale-list-create',
    )

    // SWR keeps completed requests within its 10s deduping interval. Wait past
    // that boundary so this verifies a real focus-triggered Project GET.
    await page.waitForTimeout(10_100)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => requestCounts.projectIssues.refero ?? 0).toBe(4)
    await expect(taskDetailPane.getByRole('heading', {
      name: 'refresh-stale-list-create',
    })).toBeVisible()
    expect(requestCounts.issueCreates).toBe(1)
  })

  test('遅い一覧再検証でも選択中タスクの最新 detail revision を保持する', async ({ page }) => {
    const canonicalIssue = createStoredTeamIssue({
      id: 'late-list-revalidation',
      description: 'canonical detail の最新本文です。',
      revision: 8,
      title: 'canonical detail の最新タイトル',
    })
    const olderListIssue = {
      ...canonicalIssue,
      revision: 7,
      title: '一覧の古いタイトル',
    }
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      teamIssuesByTeam: {
        'core-team': [canonicalIssue],
      },
      issueDetailOverrides: {
        [createIssueCollaborationKey('core-team', olderListIssue.id)]: {
          issuePatch: {
            description: canonicalIssue.description,
            revision: canonicalIssue.revision,
            title: canonicalIssue.title,
          },
        },
      },
    })

    await page.goto(`/projects/refero/plan?issueId=${olderListIssue.id}&teamId=core-team`)
    const taskRow = page.getByTestId(`task-row-${olderListIssue.id}`)
    const taskDetailPane = page.getByTestId('task-detail-pane')
    await expect(taskRow).toContainText(canonicalIssue.title)
    await expect(taskDetailPane.getByRole('heading', { name: canonicalIssue.title })).toBeVisible()
    await expect(taskDetailPane.locator('textarea[name="description"]')).toHaveValue(
      canonicalIssue.description,
    )

    let staleListReads = 0
    await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback()
        return
      }
      staleListReads += 1
      await route.fulfill({
        json: {
          issues: [...referoTaskFixtures, olderListIssue],
          projectId: 'refero',
        },
      })
    })

    await page.waitForTimeout(10_100)
    const staleListResponse = page.waitForResponse((response) => {
      const pathname = new URL(response.url()).pathname
      return response.request().method() === 'GET' &&
        pathname === '/api/projects/refero/issues' &&
        response.status() === 200
    })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    const completedStaleListResponse = await staleListResponse
    await completedStaleListResponse.finished()
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
    expect(staleListReads).toBeGreaterThan(0)
    await expect(taskRow).toContainText(canonicalIssue.title)
    await expect(taskRow).not.toContainText(olderListIssue.title)
    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()

    await page.getByRole('tab', { name: 'ボード', exact: true }).click()
    await expect(page.getByTestId(`project-task-card-${olderListIssue.id}`)).toContainText(
      canonicalIssue.title,
    )
  })

  for (const detailRevision of [8, 9]) {
    test(`${detailRevision} revision の detail は一覧行を上書きしない`, async ({ page }) => {
      const listIssue = createStoredTeamIssue({
        id: 'equal-list-revision',
        title: '一覧の正本タイトル',
        revision: 9,
      })
      const equalRevisionDetail = {
        ...listIssue,
        title: '同じ revision の古い detail',
      }
      await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
        teamIssuesByTeam: {
          'core-team': [listIssue],
        },
        issueDetailOverrides: {
          [createIssueCollaborationKey('core-team', listIssue.id)]: {
            issuePatch: {
              revision: detailRevision,
              title: equalRevisionDetail.title,
            },
          },
        },
      })

      const detailResponse = page.waitForResponse((response) => {
        const pathname = new URL(response.url()).pathname
        return response.request().method() === 'GET' &&
          pathname === `/api/teams/core-team/issues/${listIssue.id}` &&
          response.status() === 200
      })
      await page.goto(`/projects/refero/plan?issueId=${listIssue.id}&teamId=core-team`)
      const completedDetailResponse = await detailResponse
      await completedDetailResponse.finished()
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))
      await expect(page.getByTestId(`task-row-${listIssue.id}`)).toContainText(listIssue.title)
      await expect(page.getByTestId(`task-row-${listIssue.id}`)).not.toContainText(equalRevisionDetail.title)
    })
  }

  test('一覧にない選択中タスクは最新の canonical detail で補完する', async ({ page }) => {
    const createdTitle = 'canonical-detail-latest'
    const detailOverride = {
      enabled: false,
      issuePatch: {
        description: 'サーバー側の最新本文です。',
        revision: 7,
        title: 'サーバー側の最新タイトル',
      },
    }
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      postCreateProjectIssueFailureCount: 1,
      postCreateProjectIssueStaleResponseCount: 1,
      issueDetailOverrides: {
        [createIssueCollaborationKey('core-team', createdTitle)]: detailOverride,
      },
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill(createdTitle)
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(page).toHaveURL(new RegExp(`issueId=${createdTitle}`))
    detailOverride.enabled = true
    await page.getByTestId('project-task-error').getByRole('button', { name: '再読み込み', exact: true }).click()
    await expect.poll(() => requestCounts.projectIssues.refero ?? 0).toBe(3)
    await expect(page.getByTestId('tasks-error')).toHaveCount(0)
    await expect(page.getByTestId(`task-row-${createdTitle}`)).toContainText(
      'サーバー側の最新タイトル',
    )
    const taskDetailPane = page.getByTestId('task-detail-pane')
    await expect(taskDetailPane.getByRole('heading', {
      name: 'サーバー側の最新タイトル',
    })).toBeVisible()
    await expect(taskDetailPane.getByRole('textbox', { name: 'Issue' })).toHaveValue(
      'サーバー側の最新タイトル',
    )
    await expect(taskDetailPane.locator('textarea[name="description"]')).toHaveValue(
      'サーバー側の最新本文です。',
    )
  })

  test('同じ Project の履歴選択を切り替えても、一覧にない Issue の detail を表示する', async ({ page }) => {
    const detailOnlyIssue = createStoredTeamIssue({
      id: 'detail-only-selection',
      title: '一覧にない選択先',
    })
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      issueDetailOverrides: {
        [createIssueCollaborationKey('core-team', detailOnlyIssue.id)]: {
          issue: detailOnlyIssue,
        },
      },
    })
    let documentNavigations = 0
    let detailReads = 0
    page.on('request', (request) => {
      if (request.resourceType() === 'document') documentNavigations += 1
    })
    page.on('request', (request) => {
      if (
        request.method() === 'GET' &&
        new URL(request.url()).pathname === '/api/teams/core-team/issues/detail-only-selection'
      ) {
        detailReads += 1
      }
    })
    await page.goto('/projects/refero/plan?issueId=wireframe&teamId=core-team')
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: '新しいランディングページのワイヤーフレーム作成',
    })).toBeVisible()

    const detailOnlyPath = `/projects/refero/plan?issueId=${detailOnlyIssue.id}&teamId=core-team`
    const currentHistoryState = await page.evaluate(() => window.history.state)
    const requestCounts = getMockRequestCounts(page)
    const projectReadsBeforeHistory = requestCounts.projectIssues.refero ?? 0
    await page.evaluate(({ path, state }) => {
      window.history.pushState({
        ...state,
        idx: (typeof state?.idx === 'number' ? state.idx : 0) + 1,
        key: 'r7-detail-only-selection',
      }, '', path)
    }, { path: detailOnlyPath, state: currentHistoryState })
    await page.goBack()
    await expect(page).toHaveURL(/issueId=wireframe&teamId=core-team/)
    await page.goForward()
    await expect(page).toHaveURL(new RegExp(`issueId=${detailOnlyIssue.id}&teamId=core-team`))
    await expect.poll(() => detailReads).toBe(1)
    expect(requestCounts.projectIssues.refero ?? 0).toBe(projectReadsBeforeHistory)
    expect(documentNavigations).toBe(1)
    const taskDetailPane = page.getByTestId('task-detail-pane')
    await expect(taskDetailPane.getByRole('heading', {
      name: detailOnlyIssue.title,
    })).toBeVisible()
    await expect(page.getByTestId(`task-row-${detailOnlyIssue.id}`)).toBeVisible()
    await expect(taskDetailPane.getByRole('heading', {
      name: '新しいランディングページのワイヤーフレーム作成',
    })).toHaveCount(0)
  })

  test('成功済み detail の一時的な再取得失敗でも未保存入力と選択を保持する', async ({ page }) => {
    const detailOnlyIssue = createStoredTeamIssue({
      id: 'transient-detail-revalidation',
      title: '一時失敗の選択対象',
    })
    const detailOverride: {
      /** Whether the detail route should apply this override. */
      enabled: boolean
      /** Canonical detail returned after a successful request. */
      issue: TeamIssue
      /** Optional HTTP status returned by the detail route. */
      status?: number
    } = {
      enabled: true,
      issue: detailOnlyIssue,
    }
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      issueDetailOverrides: {
        [createIssueCollaborationKey('core-team', detailOnlyIssue.id)]: detailOverride,
      },
    })
    let detailReads = 0
    page.on('request', (request) => {
      if (
        request.method() === 'GET' &&
        new URL(request.url()).pathname === `/api/teams/core-team/issues/${detailOnlyIssue.id}`
      ) {
        detailReads += 1
      }
    })

    await page.goto(`/projects/refero/plan?issueId=${detailOnlyIssue.id}&teamId=core-team`)
    const taskDetailPane = page.getByTestId('task-detail-pane')
    await expect(taskDetailPane.getByRole('heading', { name: detailOnlyIssue.title })).toBeVisible()
    const issueInput = taskDetailPane.getByRole('textbox', { name: 'Issue' })
    await issueInput.fill('未保存の Issue 入力')

    const initialDetailReads = detailReads
    detailOverride.status = 503
    await page.waitForTimeout(10_100)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => detailReads).toBeGreaterThan(initialDetailReads)

    await expect(taskDetailPane).toContainText('タスク詳細を取得できませんでした')
    await expect(taskDetailPane.locator('[role="alert"]').filter({
      hasText: 'タスク詳細を取得できませんでした',
    })).toHaveCount(1)
    await expect(taskDetailPane.getByRole('heading', { name: detailOnlyIssue.title })).toBeVisible()
    await expect(issueInput).toHaveValue('未保存の Issue 入力')
    await expect(page).toHaveURL(
      `/projects/refero/plan?issueId=${detailOnlyIssue.id}&teamId=core-team`,
    )
    expect(getMockRequestCounts(page).issueCreates).toBe(0)

    detailOverride.status = undefined
    await page.getByTestId('project-task-error').getByRole('button', {
      name: '再読み込み',
      exact: true,
    }).click()
    await expect.poll(() => detailReads).toBeGreaterThan(initialDetailReads + 1)
    await expect(taskDetailPane.getByText('タスク詳細を取得できませんでした', {
      exact: true,
    })).toHaveCount(0)
    await expect(taskDetailPane.getByRole('heading', { name: detailOnlyIssue.title })).toBeVisible()
    await expect(issueInput).toHaveValue('未保存の Issue 入力')
    expect(getMockRequestCounts(page).issueCreates).toBe(0)

    let abortDetailRequests = false
    await page.route(
      new RegExp(`/api/teams/core-team/issues/${detailOnlyIssue.id}$`),
      async (route) => {
        if (abortDetailRequests && route.request().method() === 'GET') {
          await route.abort('failed')
          return
        }
        await route.fallback()
      },
    )
    abortDetailRequests = true
    const detailReadsBeforeAbort = detailReads
    await page.waitForTimeout(10_100)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => detailReads).toBeGreaterThan(detailReadsBeforeAbort)
    await expect(taskDetailPane).toContainText('タスク詳細を取得できませんでした')
    await expect(taskDetailPane.getByRole('heading', { name: detailOnlyIssue.title })).toBeVisible()
    await expect(issueInput).toHaveValue('未保存の Issue 入力')
    expect(getMockRequestCounts(page).issueCreates).toBe(0)

    abortDetailRequests = false
    detailOverride.status = 403
    await page.getByTestId('project-task-error').getByRole('button', {
      name: '再読み込み',
      exact: true,
    }).click()
    await expect.poll(() => detailReads).toBeGreaterThan(detailReadsBeforeAbort + 1)
    await expect(taskDetailPane.getByRole('heading', { name: detailOnlyIssue.title })).toHaveCount(0)
    await expect(issueInput).toHaveCount(0)
    await expect(taskDetailPane).toContainText('タスク詳細を取得できませんでした')
    expect(getMockRequestCounts(page).issueCreates).toBe(0)

  })

  for (const selection of [
    {
      label: '明示 URL',
      path: '/projects/refero/plan?issueId=wireframe&teamId=core-team',
    },
    {
      label: '暗黙の初期選択',
      path: '/projects/refero/plan?mode=list',
    },
    {
      label: 'Team 指定の暗黙選択',
      path: '/projects/refero/plan?teamId=core-team&mode=list',
    },
  ]) {
    test(`${selection.label}で範囲外になった detail のコメント下書きを保持する`, async ({ page }) => {
      let hasFreshReturn = false
      const detailOverride: {
        /** Whether the mutable detail response is active. */
        enabled: boolean
        /** Canonical fields returned by the next detail response. */
        issuePatch?: Partial<TeamIssue>
      } = { enabled: true }
      await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
        issueDetailOverrides: {
          [createIssueCollaborationKey('core-team', 'wireframe')]: detailOverride,
        },
      })
      let removeSelectedTaskFromList = false
      let returnWithOtherTaskFirst = false
      let holdNextDetailResponse = false
      let releaseHeldDetailResponse: (() => void) | undefined
      await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/, async (route) => {
        if (route.request().method() !== 'GET' ||
            (!removeSelectedTaskFromList && !returnWithOtherTaskFirst)) {
          await route.fallback()
          return
        }
        const nextTasks = referoTaskFixtures.filter((task) => task.id !== 'wireframe')
        const returnedTask = referoTaskFixtures.find((task) => task.id === 'wireframe')
        if (returnWithOtherTaskFirst && !returnedTask) {
          throw new Error('The external reassignment fixture is missing wireframe.')
        }
        await route.fulfill({
          json: {
            issues: returnWithOtherTaskFirst
              ? [...nextTasks, returnedTask]
              : nextTasks,
            projectId: 'refero',
          },
        })
      })
      await page.route(/.*\/api\/teams\/core-team\/issues\/wireframe$/, async (route) => {
        if (route.request().method() !== 'GET' || !holdNextDetailResponse) {
          await route.fallback()
          return
        }
        holdNextDetailResponse = false
        await new Promise<void>((resolve) => {
          releaseHeldDetailResponse = resolve
        })
        await route.fallback()
      })
      await page.goto(selection.path)

      const detailPane = page.getByTestId('task-detail-pane')
      await expect(detailPane.getByRole('heading', {
        name: '新しいランディングページのワイヤーフレーム作成',
      })).toBeVisible()
      const commentBody = page.getByRole('textbox', { name: 'コメント本文' })
      const draft = `外部再割り当て後も保持するコメント (${selection.label})`
      await commentBody.fill(draft)

      let detailReads = 0
      page.on('request', (request) => {
        if (
          request.method() === 'GET' &&
          new URL(request.url()).pathname === '/api/teams/core-team/issues/wireframe'
        ) {
          detailReads += 1
        }
      })
      detailOverride.issuePatch = { assignedProjectId: 'other-project' }
      removeSelectedTaskFromList = true
      const initialDetailReads = detailReads
      await page.waitForTimeout(10_100)
      const projectListResponse = page.waitForResponse((response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/projects/refero/issues' &&
        response.status() === 200,
      )
      const detailResponse = page.waitForResponse((response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === '/api/teams/core-team/issues/wireframe' &&
        response.status() === 200,
      )
      holdNextDetailResponse = selection.label === '暗黙の初期選択'
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      const completedProjectListResponse = await projectListResponse
      await completedProjectListResponse.finished()
      if (selection.label === '暗黙の初期選択') {
        await expect.poll(() => releaseHeldDetailResponse !== undefined).toBe(true)
        await page.evaluate(() => new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }))
        await expect(page.getByTestId('task-row-wireframe')).toHaveCount(0)
        await expect(detailPane.getByTestId('task-detail-retained-readonly')).toBeVisible()
        const gatedCommentBody = page.getByRole('textbox', { name: 'コメント本文' })
        await expect(gatedCommentBody).toBeVisible()
        await expect(gatedCommentBody).toHaveValue(draft)
        await expect(gatedCommentBody).toHaveAttribute('readonly')
        const gatedWatchButton = detailPane.getByRole('button', { name: /ウォッチ/u }).first()
        if (await gatedWatchButton.count() > 0) {
          await expect(gatedWatchButton).toBeDisabled()
        }
        releaseHeldDetailResponse?.()
      }
      const completedDetailResponse = await detailResponse
      await completedDetailResponse.finished()
      await expect.poll(() => detailReads).toBeGreaterThan(initialDetailReads)
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))

      await expect(detailPane.getByTestId('task-detail-retained-readonly')).toBeVisible()
      await expect(page.getByTestId('task-row-wireframe')).toHaveCount(0)
      await expect(commentBody).toBeVisible()
      await expect(commentBody).toHaveValue(draft)
      await expect(commentBody).toHaveAttribute('readonly')
      const watchButton = detailPane.getByRole('button', { name: /ウォッチ/u }).first()
      if (await watchButton.count() > 0) {
        await expect(watchButton).toBeDisabled()
      }
      await expect(detailPane.getByRole('heading', {
        name: '新しいランディングページのワイヤーフレーム作成',
      })).toBeVisible()
      expect(getMockRequestCounts(page).issueUpdates).toBe(0)
      expect(getMockRequestCounts(page).issueComments).toBe(0)

      if (selection.label === '暗黙の初期選択') {
        removeSelectedTaskFromList = true
        returnWithOtherTaskFirst = true
        detailOverride.issuePatch = {
          assignedProjectId: 'refero',
          revision: 9,
          title: 'ワイヤーフレームを確認する（最新）',
        }
        const returnedProjectListResponse = page.waitForResponse((response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/projects/refero/issues' &&
          response.status() === 200,
        )
        const returnedDetailResponse = page.waitForResponse((response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/teams/core-team/issues/wireframe' &&
          response.status() === 200,
        )
        await page.waitForTimeout(10_100)
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        const [completedReturnedListResponse, completedReturnedDetailResponse] = await Promise.all([
          returnedProjectListResponse,
          returnedDetailResponse,
        ])
        await completedReturnedListResponse.finished()
        await completedReturnedDetailResponse.finished()
        const returnedListBody: unknown = await completedReturnedListResponse.json()
        if (typeof returnedListBody !== 'object' || returnedListBody === null ||
            !('issues' in returnedListBody) || !Array.isArray(returnedListBody.issues)) {
          throw new Error('The returned external-reassignment list was malformed.')
        }
        const returnedIssueIds = returnedListBody.issues.flatMap((issue) =>
          typeof issue === 'object' && issue !== null && 'id' in issue && typeof issue.id === 'string'
            ? [issue.id]
            : [],
        )
        expect(returnedIssueIds).toContain('wireframe')
        expect(returnedIssueIds[0]).not.toBe('wireframe')
        await page.evaluate(() => new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }))
        await expect(detailPane.getByRole('heading', {
          name: 'ワイヤーフレームを確認する（最新）',
        })).toBeVisible()
        const returnedCommentBody = page.getByRole('textbox', { name: 'コメント本文' })
        await expect(returnedCommentBody).toHaveValue(draft)
        await expect(returnedCommentBody).not.toHaveAttribute('readonly')
        hasFreshReturn = true
      }

      const discardDraftButton = detailPane.getByRole('button', { name: '下書きを破棄' })
      if (await discardDraftButton.count() > 0) {
        await discardDraftButton.click()
      } else {
        await page.getByRole('textbox', { name: 'コメント本文' }).fill('')
      }
      if (await commentBody.count() > 0) {
        await expect(commentBody).toHaveValue('')
      }
      removeSelectedTaskFromList = false
      detailOverride.issuePatch = undefined
      await expect(page.getByLabel('メインサイドバー').getByRole('button', {
        name: 'ブランド刷新',
        exact: true,
      })).toBeVisible()
      await page.getByLabel('メインサイドバー').getByRole('button', {
        name: 'ブランド刷新',
        exact: true,
      }).click()
      await expect(page).toHaveURL('/projects/brand-refresh/plan?teamId=design-team&mode=list')
      await page.getByRole('button', { name: 'Refero', exact: true }).click()
      await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
      if (!hasFreshReturn) {
        await page.waitForTimeout(10_100)
        const restoredProjectListResponse = page.waitForResponse((response) =>
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === '/api/projects/refero/issues' &&
          response.status() === 200,
        )
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        const completedRestoredProjectListResponse = await restoredProjectListResponse
        await completedRestoredProjectListResponse.finished()
      }
      await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
      await page.getByTestId('task-row-wireframe').click()
      await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
        name: selection.label === '暗黙の初期選択'
          ? 'ワイヤーフレームを確認する（最新）'
          : '新しいランディングページのワイヤーフレーム作成',
      })).toBeVisible()
      const freshCommentBody = page.getByRole('textbox', { name: 'コメント本文' })
      await expect(freshCommentBody).toHaveValue('')
      await expect(freshCommentBody).not.toHaveAttribute('readonly')
      expect(getMockRequestCounts(page).issueUpdates).toBe(0)
      expect(getMockRequestCounts(page).issueComments).toBe(0)
    })
  }

  for (const detailStatus of [401, 403, 404]) {
    test(`一覧補完の失敗を表示し、POSTを再送しない (${detailStatus})`, async ({ page }) => {
      const createdTitle = `detail-status-${detailStatus}`
      const detailOverride = {
        enabled: false,
        status: detailStatus,
      }
      await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
        postCreateProjectIssueFailureCount: 1,
        postCreateProjectIssueStaleResponseCount: 1,
        issueDetailOverrides: {
          [createIssueCollaborationKey('core-team', createdTitle)]: detailOverride,
        },
      })
      await page.goto('/projects/refero/plan?mode=list')
      const requestCounts = getMockRequestCounts(page)
      let detailReads = 0
      page.on('request', (request) => {
        const pathname = new URL(request.url()).pathname
        if (request.method() === 'GET' && /\/api\/teams\/[^/]+\/issues\/[^/]+$/.test(pathname)) {
          detailReads += 1
        }
      })
      await page.getByRole('button', { name: '新規タスク' }).click()
      const createTaskForm = page.getByTestId('create-task-form')
      await createTaskForm.locator('input[name="title"]').fill(createdTitle)
      await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

      await expect(page).toHaveURL(new RegExp(`issueId=${createdTitle}`))
      detailOverride.enabled = true
      const detailReadsBeforeRetry = detailReads
      await page.getByTestId('project-task-error').getByRole('button', { name: '再読み込み', exact: true }).click()
      await expect.poll(() => detailReads).toBeGreaterThan(detailReadsBeforeRetry)
      expect(requestCounts.issueCreates).toBe(1)

      if (detailStatus === 401) {
        await expect(page).toHaveURL(/\/login\?returnTo=/)
        return
      }

      await expect(page.getByTestId('task-detail-pane').getByText('タスク詳細を取得できませんでした', {
        exact: true,
      })).toBeVisible()
      for (const taskId of ['wireframe', 'brand-guideline', 'seo-research', 'competitor-report']) {
        await expect(page.getByTestId(`task-row-${taskId}`).first()).toBeVisible()
      }
    })
  }

  for (const detailCase of [
    { label: 'wrong Project', issuePatch: { assignedProjectId: 'other-project' } },
    { label: 'wrong Team', issuePatch: { teamId: 'design-team' } },
  ]) {
    test(`一覧補完の ${detailCase.label} detail は Project list に注入しない`, async ({ page }) => {
      const createdTitle = `detail-${detailCase.label === 'wrong Project' ? 'project' : 'team'}`
      const detailOverride = {
        enabled: false,
        issuePatch: detailCase.issuePatch,
      }
      await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
        postCreateProjectIssueFailureCount: 1,
        postCreateProjectIssueStaleResponseCount: 1,
        issueDetailOverrides: {
          [createIssueCollaborationKey('core-team', createdTitle)]: detailOverride,
        },
      })
      await page.goto('/projects/refero/plan?mode=list')
      const requestCounts = getMockRequestCounts(page)
      await page.getByRole('button', { name: '新規タスク' }).click()
      const createTaskForm = page.getByTestId('create-task-form')
      await createTaskForm.locator('input[name="title"]').fill(createdTitle)
      await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

      await expect(page).toHaveURL(new RegExp(`issueId=${createdTitle}`))
      detailOverride.enabled = true
      await page.getByTestId('project-task-error').getByRole('button', { name: '再読み込み', exact: true }).click()
      await expect(page.getByTestId('tasks-error')).toHaveCount(0)
      await expect(page.getByTestId(`task-row-${createdTitle}`)).toHaveCount(0)
      await expect(page.getByTestId('task-detail-pane')).toContainText(
        'タスク詳細を取得できませんでした',
      )
      await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
        name: createdTitle,
      })).toHaveCount(0)
      expect(requestCounts.issueCreates).toBe(1)
    })
  }

  test('一覧の同一 Team/ID 行より別 Project の detail を優先して表示しない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      issueDetailOverrides: {
        [createIssueCollaborationKey('core-team', 'wireframe')]: {
          issuePatch: {
            assignedProjectId: 'other-project',
            description: '別 Project の本文です。',
            title: '別 Project のタイトル',
          },
        },
      },
    })
    await page.goto('/projects/refero/plan?issueId=wireframe&teamId=core-team')

    await expect(page.getByTestId('task-row-wireframe')).toBeVisible()
    const detailPane = page.getByTestId('task-detail-pane')
    await expect(detailPane).toContainText('タスク詳細を取得できませんでした')
    await expect(detailPane.getByRole('heading', {
      name: '別 Project のタイトル',
    })).toHaveCount(0)
    await expect(detailPane.getByRole('textbox', { name: 'Issue' })).toHaveCount(0)
    await expect(page.getByTestId('project-task-error')).toBeVisible()
  })

  for (const detailStatus of [404, 503]) {
    test(`明示URLのdetail補完失敗でも一覧を表示し、再試行できる (${detailStatus})`, async ({ page }) => {
      const detailOnlyIssue = createStoredTeamIssue({
        id: `detail-only-deep-link-${detailStatus}`,
        title: `明示URLのdetail-only-${detailStatus}`,
      })
      await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
        issueDetailOverrides: {
          [createIssueCollaborationKey('core-team', detailOnlyIssue.id)]: {
            issue: detailOnlyIssue,
            status: detailStatus,
            statusOnce: true,
          },
        },
      })
      let detailReads = 0
      page.on('request', (request) => {
        const pathname = new URL(request.url()).pathname
        if (request.method() === 'GET' && pathname === `/api/teams/core-team/issues/${detailOnlyIssue.id}`) {
          detailReads += 1
        }
      })
      await page.goto(`/projects/refero/plan?issueId=${detailOnlyIssue.id}&teamId=core-team`)
      for (const taskId of ['wireframe', 'brand-guideline', 'seo-research', 'competitor-report']) {
        await expect(page.getByTestId(`task-row-${taskId}`).first()).toBeVisible()
      }
      await expect(page.getByTestId('task-detail-pane')).toContainText(
        'タスク詳細を取得できませんでした',
      )
      await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
        name: '新しいランディングページのワイヤーフレーム作成',
      })).toHaveCount(0)
      const detailReadsBeforeRetry = detailReads
      await page.getByTestId('project-task-error').getByRole('button', {
        name: '再読み込み',
        exact: true,
      }).click()
      await expect.poll(() => detailReads).toBeGreaterThan(detailReadsBeforeRetry)
      await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
        name: detailOnlyIssue.title,
      })).toBeVisible()
      await expect(page.getByTestId(`task-row-${detailOnlyIssue.id}`)).toBeVisible()
      expect(getMockRequestCounts(page).issueCreates).toBe(0)
    })
  }

  test('未選択URLのfallback detail失敗も一覧を保ち、detail再試行で回復する', async ({ page }) => {
    const detailOverride = {
      enabled: true,
      status: 503,
      statusOnce: true,
    }
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      issueDetailOverrides: {
        [createIssueCollaborationKey('core-team', 'wireframe')]: detailOverride,
      },
    })
    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('task-row-wireframe').first()).toBeVisible()
    await expect(page.getByTestId('task-detail-pane')).toContainText(
      'タスク詳細を取得できませんでした',
    )
    detailOverride.enabled = true
    await page.getByTestId('project-task-error').getByRole('button', {
      name: '再読み込み',
      exact: true,
    }).click()
    await expect(page.getByTestId('task-detail-pane').getByRole('heading', {
      name: '新しいランディングページのワイヤーフレーム作成',
    })).toBeVisible()
  })

  for (const viewport of [
    { height: 900, name: 'desktop', width: 1440 },
    { height: 844, name: 'mobile', width: 390 },
  ]) {
    test(`選択中のdetail失敗は詳細ペインの見出しへフォーカスする (${viewport.name})`, async ({ page }) => {
      await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
        issueDetailOverrides: {
          [createIssueCollaborationKey('core-team', 'wireframe')]: {
            enabled: true,
            status: 503,
          },
        },
      })
      await page.setViewportSize(viewport)
      await page.goto('/projects/refero/plan?mode=list')

      await page.getByTestId('task-open-detail-wireframe').first().click()
      const detailPane = page.getByTestId('task-detail-pane')
      await expect(detailPane.getByRole('alert').filter({
        hasText: 'タスク詳細を取得できませんでした',
      })).toBeVisible()
      await expect(detailPane.getByRole('heading', {
        name: '新しいランディングページのワイヤーフレーム作成',
      })).toBeFocused()
    })
  }

  for (const viewport of [
    { height: 900, name: 'desktop', width: 1440 },
    { height: 844, name: 'mobile', width: 390 },
  ]) {
    test(`detail再取得中に移動したフォーカスをエラー表示が奪わない (${viewport.name})`, async ({ page }) => {
      await mockAuthenticatedTaskPage(page, referoTaskFixtures)
      let releaseDetail: (() => void) | undefined
      let detailRequestArrived: (() => void) | undefined
      const detailRequestReleased = new Promise<void>((resolve) => {
        releaseDetail = resolve
      })
      const detailRequestSeen = new Promise<void>((resolve) => {
        detailRequestArrived = resolve
      })
      await page.route(/\/api\/teams\/core-team\/issues\/wireframe(?:\?.*)?$/u, async (route) => {
        if (route.request().method() !== 'GET') {
          await route.fallback()
          return
        }
        detailRequestArrived?.()
        await detailRequestReleased
        await route.fulfill({
          status: 503,
          json: { message: 'Detail temporarily unavailable.' },
        })
      })
      await page.setViewportSize(viewport)
      await page.goto('/projects/refero/plan?mode=list')

      await page.getByTestId('task-open-detail-wireframe').first().click()
      await detailRequestSeen
      const searchbox = page.getByRole('searchbox', { name: '検索...' })
      await searchbox.focus()
      releaseDetail?.()
      const detailPane = page.getByTestId('task-detail-pane')
      await expect(detailPane.getByRole('alert').filter({
        hasText: 'タスク詳細を取得できませんでした',
      })).toBeVisible()
      await expect(searchbox).toBeFocused()
    })
  }

  test('作成後一覧取得の認証失効はログインへ遷移し、作成を重複実行しない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      postCreateProjectIssueFailureCount: 1,
      postCreateProjectIssueFailureStatus: 401,
      postCreateProjectIssueFailureCode: 'EnterpriseSessionExpired',
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: '新規タスク' }).click()

    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.locator('input[name="title"]').fill('refresh-auth-expired')
    const refreshResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/projects/refero/issues' &&
      response.status() === 401,
    )
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await refreshResponse
    await expect(page).toHaveURL(/\/login\?returnTo=/)
    expect(new URL(page.url()).searchParams.get('returnTo')).toBe(
      '/projects/refero/plan?issueId=refresh-auth-expired&mode=list&teamId=core-team',
    )
    expect(requestCounts.issueCreates).toBe(1)
  })

  test('タスク本文をスクロール後に新規タスクを開いても作成パネルを表示する', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 520 })
    await page.goto('/projects/refero/plan?mode=list')

    const mainScroll = page.getByTestId('task-main-scroll')

    await mainScroll.evaluate((element) => {
      element.scrollTo({ top: element.scrollHeight })
    })
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)

    await page.getByRole('button', { name: '新規タスク' }).click()

    await expect(page.getByTestId('create-task-form').locator('input[name="title"]')).toBeVisible()
    await expect.poll(() => mainScroll.evaluate((element) => element.scrollTop)).toBe(0)
  })

  test('作成中に権限が失われても入力を保持し、破棄後に移動できる', async ({ page }) => {
    let permissionRevoked = false
    await mockAuthenticatedTaskPage(page)
    await page.route(/.*\/api\/task-views(?:\?.*)?$/u, async (route) => {
      if (!permissionRevoked) {
        await route.fallback()
        return
      }
      await route.fulfill({
        json: {
          capabilities: {
            canManageSharedViews: false,
            canSetTeamDefault: false,
            canSetProjectDefault: false,
            canWrite: false,
            writableProjectScopes: [],
            writableTeamIds: [],
          },
          views: [],
        },
      })
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)
    await page.getByRole('button', { name: '新規タスク', exact: true }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    const titleInput = createTaskForm.locator('input[name="title"]')
    await titleInput.fill('権限再確認中の下書き')

    permissionRevoked = true
    await page.waitForTimeout(10_100)
    const capabilityRefresh = page.waitForResponse((response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/task-views' &&
      response.status() === 200,
    )
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await (await capabilityRefresh).finished()

    await expect(createTaskForm).toBeVisible()
    await expect(createTaskForm).toContainText('このプロジェクトでタスクを登録する権限がなくなりました。')
    await expect(titleInput).toHaveValue('権限再確認中の下書き')
    const submitButton = createTaskForm.getByRole('button', { name: '登録', exact: true })
    await expect(submitButton).toBeDisabled()
    await createTaskForm.evaluate((form) => form.requestSubmit())
    expect(requestCounts.issueCreates).toBe(0)

    let dialogCount = 0
    page.on('dialog', async (dialog) => {
      dialogCount += 1
      await dialog.accept()
    })
    await createTaskForm.getByRole('button', { name: 'キャンセル', exact: true }).click()
    await expect(page.getByTestId('create-task-form')).toHaveCount(0)
    expect(dialogCount).toBe(1)
    await page.getByLabel('メインサイドバー').getByRole('button', { name: /^ホーム/ }).click()
    await expect(page).toHaveURL('/home')
    expect(dialogCount).toBe(1)
    expect(requestCounts.issueCreates).toBe(0)
  })

  test('担当者を選択しない新規タスク登録は送信しない', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      currentUser: {
        username: 'viewer-not-member@example.com',
        name: 'Viewer Not Member',
        isSystemAdmin: true,
        workspaceRole: 'owner',
      },
    })
    await page.goto('/projects/refero/plan?mode=list')
    const requestCounts = getMockRequestCounts(page)

    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    await createTaskForm.getByRole('button', { name: '詳細登録', exact: true }).click()

    await createTaskForm.locator('input[name="title"]').fill('担当者未選択タスク')
    await createTaskForm.locator('select[name="scheduleMode"]').selectOption('due-date')
    await createTaskForm.locator('input[name="scheduleDueDate"]').fill('2026-06-20')
    await createTaskForm.getByRole('button', { name: '登録', exact: true }).click()

    await expect(createTaskForm.locator('select[name="assigneeUserId"]')).toHaveValue('')
    expect(requestCounts.issueCreates).toBe(0)
  })

  test('現在の viewer が候補ならクイック登録の担当者を自分に初期化する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      currentUser: {
        username: 'sato@example.com',
        name: '佐藤 花子',
        isSystemAdmin: true,
        workspaceRole: 'owner',
      },
    })
    await page.goto('/projects/refero/plan?mode=list')

    await page.getByRole('button', { name: '新規タスク' }).click()
    const createTaskForm = page.getByTestId('create-task-form')
    const assigneeSelect = createTaskForm.locator('select[name="assigneeUserId"]')

    await expect(assigneeSelect).toHaveValue('sato@example.com')
    await expect(assigneeSelect.locator('option:checked')).toContainText('自分')
  })

  test('担当者候補 API 失敗時は空状態と分けて表示する', async ({ page }) => {
    await page.route(/.*\/api\/projects\/refero\/members$/, async (route) => {
      await route.fulfill({
        status: 500,
        json: {
          message: 'projects.error.loading',
        },
      })
    })

    await page.goto('/projects/refero/plan?mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()

    await expect(page.getByText('担当者候補を取得できませんでした')).toBeVisible()
    await expect(page.getByText('担当者にできるプロジェクトメンバーがいません。')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '登録', exact: true })).toBeDisabled()
  })

  test('利用停止中の Workspace member を project と担当者の追加候補から除外する', async ({ page }) => {
    await page.goto('/projects/refero/plan?teamId=core-team&mode=list')
    await page.getByRole('button', { name: '新規タスク' }).click()

    const assigneeSelect = page.getByTestId('create-task-form').locator('select[name="assigneeUserId"]')

    await expect(assigneeSelect.locator('option[value="inactive@example.com"]')).toHaveCount(0)

    await page.getByTestId('project-tab-members').click()
    await expect(page.getByTestId('permission-member-row-inactive-example-com')).toBeVisible()
    await page.getByTestId('permissions-user-search').fill('inactive')
    await expect(page.getByTestId('permissions-user-select').locator('option[value="inactive@example.com"]')).toHaveCount(0)
  })

  test('タスク API 失敗時にエラーを表示する', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.route('**/api/projects/refero/issues**', async (route) => {
      await route.fulfill({
        status: 500,
        json: {
          message: 'Lambda returned 500.',
        },
      })
    })

    await page.goto('/projects/refero/plan?mode=list')

    await expect(page.getByTestId('tasks-error')).toHaveText(
      'タスク一覧を取得できませんでした: Lambda returned 500.',
    )
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  })

  test('タスクが空の場合に empty 表示を出す', async ({ page }) => {
    await page.route('**/api/projects/refero/issues**', async (route) => {
      await route.fulfill({
        json: {
          projectId: 'refero',
          issues: [],
        },
      })
    })

    await page.goto('/projects/refero/plan?mode=list')

    await expect(page.getByTestId('tasks-empty')).toBeVisible()
    await expect(page.getByTestId('tasks-count')).toContainText('0')
  })
})

test.describe('authenticated task page with an account-identifying session', () => {
  test.beforeEach(async ({ page }) => {
    // The session is written by the shared mocks alone, so no other init script races with it.
    await mockAuthenticatedTaskPage(page, referoTaskFixtures, undefined, {
      authSession: { ...authSession, accessToken: createJwtShapedAccessToken('member-a', 'first') },
    })
  })

  test('session が切れて再ログインしても書きかけの返信を戻す', async ({ page }) => {
    // The shared mocks expect the fixture token; the account subjects matter only to the Web app.
    await page.route('**/api/**', async (route) => {
      await route.fallback({
        headers: { ...route.request().headers(), authorization: `Bearer ${authSession.accessToken}` },
      })
    })
    await page.route('**/api/auth/sso/discovery?*', async (route) => {
      await route.fulfill({ json: { loginMode: 'password-or-sso', ssoRequired: false } })
    })
    await page.route('**/api/auth/login', async (route) => {
      await route.fulfill({
        json: {
          accessToken: createJwtShapedAccessToken('member-a', 'second'),
          expiresAt: Date.now() + 60 * 60 * 1000,
          tokenType: 'Bearer',
        },
      })
    })

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await page.getByRole('button', { name: '返信', exact: true }).first().click()
    const replyBody = page.getByLabel('返信本文')
    await replyBody.fill('session 切れでも残す返信')
    await page.route(/\/api\/teams\/core-team\/issues\/wireframe\/comments$/u, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback()
        return
      }
      await route.fulfill({ json: { code: 'Unauthorized', message: 'Unauthorized' }, status: 401 })
    })
    await page.getByRole('button', { name: '返信する', exact: true }).click()

    await expect(page).toHaveURL(/\/login\?returnTo=/u)
    await page.unroute(/\/api\/teams\/core-team\/issues\/wireframe\/comments$/u)
    await page.getByLabel('メールアドレス').fill('member-a@example.com')
    await page.getByRole('button', { name: '続行', exact: true }).click()
    await page.getByLabel('パスワード', { exact: true }).fill('MemberA123!')
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()

    await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&issueId=wireframe')
    await expect(replyBody).toHaveValue('session 切れでも残す返信')
    // Once the comment it answers has loaded, the reply opens under it, ready to send again.
    await expect(replyBody).toBeEditable()
    await expect(page.getByText('セッションが切れる前に書いていたコメントを戻しました。')).toBeVisible()
  })
})

test('未認証の場合はログイン画面へ戻す', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('mukuroji.locale', 'ja')
  })

  await page.goto('/projects/refero/plan?mode=list')

  await expect(page).toHaveURL('/?returnTo=%2Fprojects%2Frefero%2Fplan%3Fmode%3Dlist')
  await expect(page.getByRole('heading', { name: 'ログイン' })).toBeVisible()
})

/**
 * Counts mock Work Items like `GET /api/work-items/summary` for the E2E API stub.
 *
 * @param workItems - Mock canonical Work Items visible to the viewer.
 * @returns Summary totals and one bucket per Team and Project.
 */
function createMockWorkItemSummary(workItems: readonly CanonicalWorkItem[]) {
  const now = new Date()
  const buckets = new Map<string, {
    teamId: string
    projectId?: string
    total: number
    open: number
    completed: number
    highPriorityOpen: number
    overdueOpen: number
    attentionOpen: number
    inReview: number
    assignees: Array<{ id: string; label: string }>
  }>()
  for (const workItem of workItems) {
    if (workItem.archivedAt !== undefined) continue
    const key = `${workItem.teamId}\0${workItem.assignedProjectId ?? ''}`
    const bucket = buckets.get(key) ?? {
      teamId: workItem.teamId,
      ...(workItem.assignedProjectId ? { projectId: workItem.assignedProjectId } : {}),
      total: 0,
      open: 0,
      completed: 0,
      highPriorityOpen: 0,
      overdueOpen: 0,
      attentionOpen: 0,
      inReview: 0,
      assignees: [],
    }
    buckets.set(key, bucket)
    const open = workItem.statusCategory !== 'completed' && workItem.statusCategory !== 'canceled'
    const highPriority = open && workItem.priority === 'high'
    // Like the server, "today" is the local date of each item's calendar time zone.
    const overdue = open && workItem.dueDate < toWorkspaceLocalDate(now, workItem.schedule.calendarPolicy.timeZone)
    bucket.total += 1
    if (workItem.statusCategory === 'completed') bucket.completed += 1
    if (workItem.workflowStatusId === 'review') bucket.inReview += 1
    if (open) bucket.open += 1
    if (highPriority) bucket.highPriorityOpen += 1
    if (overdue) bucket.overdueOpen += 1
    if (highPriority || overdue) bucket.attentionOpen += 1
    const assigneeId = workItem.assigneeUserId.trim()
    if (assigneeId && !bucket.assignees.some((assignee) => assignee.id === assigneeId)) {
      bucket.assignees.push({
        id: assigneeId,
        label: workItem.assigneeName ?? workItem.assigneeEmail ?? assigneeId,
      })
    }
  }
  const summaryBuckets = [...buckets.values()]
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      total: summaryBuckets.reduce((sum, bucket) => sum + bucket.total, 0),
      open: summaryBuckets.reduce((sum, bucket) => sum + bucket.open, 0),
      completed: summaryBuckets.reduce((sum, bucket) => sum + bucket.completed, 0),
    },
    buckets: summaryBuckets,
  }
}

/**
 * Serves one page of a mock Team or Project Work Item list like the cursor API does.
 *
 * Requests without `limit` and `cursor` get the legacy complete list. The mock cursor is the
 * offset of the next page. `scheduledFrom` / `scheduledTo` and `unscheduled=true` narrow the
 * list as the server does.
 *
 * @param requestUrl - URL of the intercepted list request.
 * @param allIssues - Complete mock list in sort order.
 * @returns The page and the cursor of the next one.
 */
function createMockWorkItemListPage(requestUrl: string, allIssues: readonly TeamIssue[]) {
  const searchParams = new URL(requestUrl).searchParams
  const limit = searchParams.get('limit')
  const cursor = searchParams.get('cursor')
  const scheduledFrom = searchParams.get('scheduledFrom')
  const scheduledTo = searchParams.get('scheduledTo')
  const scheduleFilter = scheduledFrom && scheduledTo
    ? { kind: 'window' as const, from: scheduledFrom, to: scheduledTo }
    : searchParams.get('unscheduled') === 'true'
      ? { kind: 'unscheduled' as const }
      : undefined
  const issues = scheduleFilter
    ? allIssues.filter((issue) => matchesScopedWorkItemScheduleFilter(issue.schedule, scheduleFilter))
    : allIssues
  if (limit === null && cursor === null) return { issues }
  const pageSize = Number(limit ?? '100')
  const offset = Number(cursor ?? '0')
  const nextOffset = offset + pageSize
  return {
    issues: issues.slice(offset, nextOffset),
    ...(nextOffset < issues.length ? { nextCursor: String(nextOffset) } : {}),
  }
}

test.describe('Issue #458: 2,000 件の Team / Project 一覧', () => {
  /**
   * Creates 2,000 synthetic Project Work Items from the Refero fixtures.
   *
   * @returns Work Items whose IDs and titles carry their index.
   */
  function createSyntheticTasks() {
    return Array.from({ length: 2_000 }, (_, index) => {
      const fixture = referoTaskFixtures[index % referoTaskFixtures.length]!
      return { ...fixture, id: `synthetic-${index}`, title: `Synthetic task ${index}` }
    })
  }

  test('Project の一覧を cursor で読み切り、段階表示・検索・ビュー切り替えができる', async ({ page }) => {
    test.setTimeout(120_000)
    await mockAuthenticatedTaskPage(page, createSyntheticTasks())
    const listRequests: string[] = []
    page.on('request', (request) => {
      const url = new URL(request.url())
      if (request.method() === 'GET' && url.pathname === '/api/projects/refero/issues') {
        listRequests.push(url.search)
      }
    })

    await page.goto('/projects/refero/plan?mode=list')

    await expect(page.getByTestId('task-table-show-more')).toBeVisible({ timeout: 60_000 })
    expect(listRequests).toHaveLength(10)
    expect(listRequests[0]).toBe('?limit=200&includeArchived=true')
    expect(listRequests[1]).toBe('?limit=200&includeArchived=true&cursor=200')
    const renderedRows = page.locator('tr[data-testid^="task-row-synthetic-"]')
    await expect(renderedRows).toHaveCount(200)
    const showMore = page.getByTestId('task-table-show-more')
    await expect(showMore).toHaveText('さらに 200 件を表示（未表示 1800 件）')
    await showMore.click()
    await expect(renderedRows).toHaveCount(400)
    await expect(showMore).toHaveText('さらに 200 件を表示（未表示 1600 件）')

    // Search runs over every loaded Work Item, not only the rendered rows. The last Work Item
    // copied from the first fixture is open and visible under the default filters.
    const lastIndex = Math.floor(1_999 / referoTaskFixtures.length) * referoTaskFixtures.length
    const searchbox = page.getByRole('searchbox', { name: '検索...' })
    await searchbox.fill(`Synthetic task ${lastIndex}`)
    await expect(searchbox).toHaveValue(`Synthetic task ${lastIndex}`)
    await expect(page.getByTestId(`task-row-synthetic-${lastIndex}`)).toBeVisible({ timeout: 15_000 })
    await expect(showMore).toHaveCount(0)
    await searchbox.clear()
    await expect(renderedRows).toHaveCount(400)

    const tablist = page.getByRole('tablist').first()
    for (const [name, showMoreSelector] of [
      ['ボード', '[data-testid^="project-task-show-more-"]'],
      ['期限順', '[data-testid="task-gantt-scroll"]'],
      ['期限カレンダー', undefined],
    ] as const) {
      const tab = tablist.getByRole('tab', { name, exact: true })
      await tab.click()
      await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 })
      if (showMoreSelector) {
        await expect(page.locator(showMoreSelector).first()).toBeVisible({ timeout: 30_000 })
      }
    }
  })

  test('詳細を開いた行が段階表示の範囲外でも一覧に残る', async ({ page }) => {
    test.setTimeout(120_000)
    await mockAuthenticatedTaskPage(page, createSyntheticTasks())

    await page.goto('/projects/refero/plan?teamId=core-team&issueId=synthetic-1500')

    await expect(page.getByTestId('task-row-synthetic-1500')).toHaveCount(1, { timeout: 60_000 })
    const renderedRowCount = await page.locator('tr[data-testid^="task-row-synthetic-"]').count()
    expect(renderedRowCount).toBeGreaterThanOrEqual(200)
    await expect(page.getByTestId('task-table-show-more')).toHaveText(
      `さらに 200 件を表示（未表示 ${2_000 - renderedRowCount} 件）`,
    )
  })

  test('Team の一覧を cursor で読み切り、テーブルとボードを段階表示する', async ({ page }) => {
    test.setTimeout(120_000)
    await mockAuthenticatedTaskPage(page, createSyntheticTasks())

    await page.goto('/teams/core-team/issues')

    await expect(page.getByTestId('team-issues-count')).toBeVisible({ timeout: 60_000 })
    await expect(page.getByTestId('team-issues-count')).toContainText('2000')
    const renderedRows = page.locator('[data-testid^="issue-row-synthetic-"]')
    await expect(renderedRows).toHaveCount(200)
    await page.getByTestId('team-issue-table-show-more').click()
    await expect(renderedRows).toHaveCount(400)

    const boardViewButton = page.getByRole('button', { name: 'ボード', exact: true })
    await boardViewButton.click()
    await expect(boardViewButton).toHaveAttribute('aria-pressed', 'true', { timeout: 30_000 })
    await expect(page.locator('[data-testid^="team-issue-show-more-"]').first()).toBeVisible()
  })

  test('一覧の上限を超えたときは原因を表示する', async ({ page }) => {
    await mockAuthenticatedTaskPage(page)
    await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/u, async (route) => {
      await route.fulfill({
        status: 413,
        json: {
          code: 'WorkItemListLimitExceeded',
          message: 'More than 10000 Work Items match this view.',
        },
      })
    })

    await page.goto('/projects/refero/plan?mode=list')

    await expect(page.getByTestId('tasks-error')).toContainText(
      'この一覧の Work Item が多すぎるため読み込めませんでした。',
    )
    await expect(page.getByTestId('tasks-error')).toContainText(
      '原因: More than 10000 Work Items match this view.',
    )
  })
})

test.describe('Issue #463: 10,000 件を超える Project の期限カレンダーとガント', () => {
  /** Number of synthetic Project Work Items, above the 10,000-item complete-list limit. */
  const syntheticTaskCount = 12_000

  /**
   * Creates synthetic Project Work Items with deadlines spread over two years.
   *
   * Every 40th Work Item is unscheduled.
   *
   * @returns Work Items whose IDs carry their index.
   */
  function createDatedSyntheticTasks() {
    return Array.from({ length: syntheticTaskCount }, (_, index) => {
      const fixture = referoTaskFixtures[index % referoTaskFixtures.length]!
      const dueDate = createSyntheticDueDate(index)
      return {
        ...fixture,
        id: `dated-${index}`,
        title: `Dated task ${index}`,
        dueDate: dueDate ?? '',
        schedule: dueDate
          ? { calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, mode: 'due-date' as const, dueDate }
          : { calendarPolicy: DEFAULT_WORK_ITEM_SCHEDULE_CALENDAR_POLICY, mode: 'unscheduled' as const },
      }
    })
  }

  /**
   * Returns the deadline of one synthetic Work Item.
   *
   * @param index - Synthetic Work Item index.
   * @returns A date between 2025-12-01 and 2027-11-30, or `undefined` when unscheduled.
   */
  function createSyntheticDueDate(index: number) {
    if (index % 40 === 0) return undefined
    const time = Date.UTC(2025, 11, 1) + (index % 730) * 86_400_000
    return new Date(time).toISOString().slice(0, 10)
  }

  test('表示期間と期限なしの Work Item だけを読み、全件読み取りを行わない', async ({ page }) => {
    test.setTimeout(240_000)
    await page.clock.setFixedTime(new Date('2026-11-15T03:00:00.000Z'))
    const tasks = createDatedSyntheticTasks()
    await mockAuthenticatedTaskPage(page, tasks)
    const listRequests: URLSearchParams[] = []
    await page.route(/.*\/api\/projects\/refero\/issues(?:\?.*)?$/u, async (route) => {
      const searchParams = new URL(route.request().url()).searchParams
      listRequests.push(searchParams)
      if (
        (!searchParams.has('scheduledFrom') && searchParams.get('unscheduled') !== 'true') ||
        // January 2027 also has too many Work Items, so its read fails as well.
        searchParams.get('scheduledFrom') === '2027-01-01'
      ) {
        // The complete list of this Project is above the client's 10,000-item limit.
        await route.fulfill({
          status: 413,
          json: {
            code: 'WorkItemListLimitExceeded',
            message: 'More than 10000 Work Items match this view.',
          },
        })
        return
      }
      await route.fallback()
    })
    const novemberIndex = tasks.findIndex((task) => task.dueDate === '2026-11-10')
    const decemberIndex = tasks.findIndex((task) => task.dueDate === '2026-12-10')
    const unscheduledIndex = tasks.findIndex((task) => task.schedule.mode === 'unscheduled')

    await page.goto('/projects/refero/plan?mode=list')
    await expect(page.getByTestId('tasks-error')).toContainText('原因: More than 10000 Work Items')
    const tablist = page.getByRole('tablist').first()
    await tablist.getByRole('tab', { name: '期限カレンダー', exact: true }).click()
    await expect(page.getByTestId(`task-calendar-item-dated-${novemberIndex}`)).toBeVisible({
      timeout: 60_000,
    })

    // A reload opens the calendar directly, so its first list read is already windowed.
    listRequests.length = 0
    await page.reload()
    const monthNavigation = page.getByTestId('task-calendar-month-navigation')
    await expect(monthNavigation.getByTestId('task-calendar-month-navigation-period')).toHaveText(
      '2026-11-01 – 2026-11-30',
      { timeout: 60_000 },
    )
    await expect(page.getByTestId(`task-calendar-item-dated-${novemberIndex}`)).toBeVisible({
      timeout: 60_000,
    })
    await expect(page.getByTestId(`task-calendar-item-dated-${unscheduledIndex}`)).toBeVisible()
    await expect(page.getByTestId('tasks-error')).toHaveCount(0)

    // A create form in progress survives moving to a period that still has to load.
    await page.getByRole('button', { name: 'この日に追加: 2026-11-20', exact: true }).click()
    const createTitle = page.locator('input[name="title"]').first()
    await createTitle.fill('月をまたいで残る下書き')
    await monthNavigation.getByRole('button', { name: '次の月', exact: true }).click()
    await expect(page.getByTestId(`task-calendar-item-dated-${decemberIndex}`)).toBeVisible({
      timeout: 60_000,
    })
    await expect(createTitle).toHaveValue('月をまたいで残る下書き')

    // A month that fails to load keeps its navigation, so another month can still be chosen.
    await monthNavigation.getByRole('button', { name: '次の月', exact: true }).click()
    await expect(page.getByTestId('tasks-error')).toContainText('原因: More than 10000 Work Items', {
      timeout: 60_000,
    })
    await expect(monthNavigation.getByTestId('task-calendar-month-navigation-period')).toHaveText(
      '2027-01-01 – 2027-01-31',
    )
    await monthNavigation.getByRole('button', { name: '前の月', exact: true }).click()
    await expect(page.getByTestId(`task-calendar-item-dated-${decemberIndex}`)).toBeVisible({
      timeout: 60_000,
    })
    await expect(page.getByTestId('tasks-error')).toHaveCount(0)
    await expect(page.getByTestId(`task-calendar-item-dated-${novemberIndex}`)).toHaveCount(0)

    await tablist.getByRole('tab', { name: '期限順', exact: true }).click()
    await expect(
      page.getByTestId('task-gantt-period-navigation').getByTestId('task-gantt-period-navigation-period'),
    ).toHaveText('2026-11-01 – 2027-01-31', { timeout: 60_000 })
    // Only rows near the visible part are rendered, so the chart scrolls until the row appears.
    const ganttChart = page.getByTestId('task-gantt-scroll')
    const novemberBar = page.getByTestId(`task-gantt-bar-dated-${novemberIndex}`)
    await expect(ganttChart).toBeVisible({ timeout: 60_000 })
    const foundNovemberBar = await ganttChart.evaluate(async (element, testId) => {
      for (let top = 0; top <= element.scrollHeight; top += element.clientHeight + 400) {
        element.scrollTop = top
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        if (element.querySelector(`[data-testid="${testId}"]`)) return true
      }
      return false
    }, `task-gantt-bar-dated-${novemberIndex}`)
    expect(foundNovemberBar).toBe(true)
    await expect(novemberBar).toBeAttached()
    await expect(page.getByTestId('tasks-error')).toHaveCount(0)

    const windows = listRequests.map((searchParams) =>
      searchParams.get('unscheduled') === 'true'
        ? 'unscheduled'
        : `${searchParams.get('scheduledFrom')}..${searchParams.get('scheduledTo')}`
    )
    expect(windows).not.toContain('null..null')
    expect(new Set(windows)).toEqual(new Set([
      'unscheduled',
      '2026-11-01..2026-11-30',
      '2026-12-01..2026-12-31',
      '2027-01-01..2027-01-31',
      '2026-11-01..2027-01-31',
    ]))
  })
})
