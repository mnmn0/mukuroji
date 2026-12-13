import { expect, test, type Page } from '@playwright/test'
import { DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS, type TimeEntry, type TimeEntryStatus } from '@mukuroji/contracts'
import { availabilityOutlookFixture } from '../src/features/calendar-time-off/fixtures'
import { projectDirectoryFixtures } from '../src/projects/fixtures'

/** Canonical Work Items the member can record time on. */
const workItems = [
  { id: 'onboarding', teamId: 'core-team', title: 'Reduce onboarding friction', assignedProjectId: 'refero', statusCategory: 'started', schedule: { mode: 'unscheduled' } },
  { id: 'pricing', teamId: 'core-team', title: 'Update the pricing page', assignedProjectId: 'refero', statusCategory: 'unstarted', schedule: { mode: 'unscheduled' } },
]

/** Notes of a weekly report as the mock stores them. */
type MockWeeklyReportNotes = {
  /** Issues and help needed. */
  issues: string
  /** Reflection on the week. */
  reflection: string
}

/** One Work Item row of a submitted section. */
type MockWeeklyReportRow = {
  /** Work Item ID. */
  workItemId: string
  /** Minutes recorded against it. */
  minutes: number
}

/** One indirect work row of a submitted version. */
type MockWeeklyReportIndirectRow = {
  /** Work category. */
  category: string
  /** Minutes recorded under it. */
  minutes: number
}

/** A version submitted to the mock. */
type MockWeeklyReportSubmission = {
  /** Notes sent with the version. */
  notes: MockWeeklyReportNotes
  /** Work Item rows sent in each section. */
  sections: Record<string, MockWeeklyReportRow[]>
  /** Recorded time per Work Item, as sent. */
  time?: MockWeeklyReportRow[]
  /** Recorded indirect work per category, as sent. */
  indirectTime?: MockWeeklyReportIndirectRow[]
  /** Total minutes, as sent. */
  totalMinutes?: number
}

/** The member's week as the mock stores it. */
type MockWeeklyReportWeek = {
  /** Saved revision of the notes. */
  revision: number
  /** Saved notes. */
  notes: MockWeeklyReportNotes
  /** Submitted versions, oldest first. */
  submissions: MockWeeklyReportSubmission[]
}

/** Mutable state of the mocked time tracking API. */
type TimeTrackingMockState = {
  /** Every stored entry. */
  entries: TimeEntry[]
  /** Rejection reasons keyed by entry. */
  reasons: Record<string, string>
  /** Whether the signed-in member manages the Team. */
  isManager: boolean
  /** Whether the signed-in member may record time in the Team. */
  canRecordTime: boolean
  /** Idempotency keys sent with mutations. */
  idempotencyKeys: string[]
  /** Project scopes where the member may record time. */
  writableProjectIds: string[]
  /** Day the Workspace week starts on, 0 (Sunday) to 6. */
  weekStartDay: number
  /** The member's saved notes and submitted bodies of the weekly report, keyed by week. */
  weeklyReports: Record<string, MockWeeklyReportWeek>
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

/** Options of {@link mockTimeTracking}. */
type TimeTrackingMockOptions = {
  /**
   * Account token installed once with a refresh token, so the test can end the session and sign
   * in again; without it every page load signs in with a fixture token.
   */
  accessToken?: string
}

/**
 * Installs the session, directory, Work Items, and an in-memory time tracking API.
 *
 * @param page - Browser page whose API requests are intercepted.
 * @param options - Session the page starts with.
 * @returns Mutable mock state.
 */
async function mockTimeTracking(page: Page, options: TimeTrackingMockOptions = {}): Promise<TimeTrackingMockState> {
  const state: TimeTrackingMockState = { entries: [], reasons: {}, isManager: false, canRecordTime: true, idempotencyKeys: [], writableProjectIds: ['refero'], weekStartDay: 1, weeklyReports: {} }
  await page.clock.setFixedTime(new Date('2026-11-10T01:00:00.000Z'))
  await page.addInitScript((accessToken) => {
    localStorage.setItem('mukuroji.locale', 'en')
    if (accessToken === null) {
      localStorage.setItem('mukuroji.auth', JSON.stringify({ accessToken: 'time-test', expiresAt: Date.now() + 3600000, remember: true, tokenType: 'Bearer' }))
      return
    }
    // A reload must not sign the tab back in once the test ended the session.
    if (sessionStorage.getItem('e2e.sessionInstalled')) return
    sessionStorage.setItem('e2e.sessionInstalled', 'true')
    localStorage.setItem('mukuroji.auth', JSON.stringify({ accessToken, expiresAt: Date.now() + 3600000, refreshToken: 'refresh-first', remember: true, tokenType: 'Bearer' }))
  }, options.accessToken ?? null)
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: { attributes: { 'custom:workspace_id': 'workspace-demo', email: 'demo@example.com', name: 'Demo' }, groups: [], isSystemAdmin: false, username: 'demo@example.com', workspaceMemberStatus: 'active', workspaceRole: 'member' } }))
  await page.route('**/api/teams/projects**', (route) => route.fulfill({ json: { teams: projectDirectoryFixtures } }))
  await page.route('**/api/projects/quick-access', (route) => route.fulfill({ json: { items: [], revision: 0 } }))
  await page.route('**/api/notifications/unread-count', (route) => route.fulfill({ json: { unreadCount: 0 } }))
  // An unfiltered read stands in for a Workspace too large to list, so the page must ask for its Team
  // or the member's own Work Items only.
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    const query = new URL(route.request().url()).searchParams
    return query.get('teamId') === 'core-team' || query.get('involvement') === 'mine'
      ? route.fulfill({ json: { workItems } })
      : route.fulfill({ status: 413, json: { code: 'WorkItemListLimitExceeded', message: 'Too many Work Items.' } })
  })
  await page.route((url) => /^\/api\/projects\/[^/]+\/members$/u.test(url.pathname), (route) => {
    const projectId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3] ?? '')
    return route.fulfill({ json: { projectId, members: [
      { id: 'demo@example.com', email: 'demo@example.com', name: 'Demo Member', role: 'member', updatedAt: '2026-11-01T00:00:00.000Z' },
    ] } })
  })
  await page.route((url) => url.pathname === '/api/task-views', (route) => route.fulfill({ json: { views: [], capabilities: {
    canWrite: state.writableProjectIds.length > 0,
    canManageSharedViews: false,
    canSetTeamDefault: false,
    canSetProjectDefault: false,
    writableTeamIds: state.writableProjectIds.length > 0 ? ['core-team'] : [],
    writableProjectScopes: state.writableProjectIds.map((projectId) => ({ teamId: 'core-team', projectId })),
  } } }))
  await page.route((url) => url.pathname === '/api/time-tracking/timers/active', (route) => route.fulfill({ json: { timer: null } }))
  await page.route((url) => url.pathname === '/api/workspace/calendar-settings', (route) => route.fulfill({ json: { fiscalYearStartMonth: 4, weekStartDay: state.weekStartDay } }))
  await page.route((url) => url.pathname === '/api/workspace/time-entry-categories', (route) => route.fulfill({ json: DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS }))
  // No Project of the Team asks written questions unless a test says so.
  await page.route((url) => url.pathname === '/api/teams/core-team/weekly-report-forms', (route) =>
    route.fulfill({ json: { teamId: 'core-team', weekStart: new URL(route.request().url()).searchParams.get('week'), forms: [] } }))
  await page.route((url) => url.pathname.startsWith('/api/teams/core-team/weekly-reports'), async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const parts = url.pathname.replace('/api/teams/core-team/weekly-reports', '').split('/').filter(Boolean).map(decodeURIComponent)
    const titles: Record<string, string> = Object.fromEntries(workItems.map((item) => [item.id, item.title]))
    /** Builds the report response of a week as the stored state says. */
    const respond = (memberKey: string, weekStart: string, status = 200) => {
      const stored = memberKey === 'demo@example.com' ? state.weeklyReports[weekStart] : undefined
      const latest = stored?.submissions.at(-1)
      const view = (rows: { workItemId: string; minutes: number }[]) => rows.map((row) => ({ hidden: false, workItemId: row.workItemId, title: titles[row.workItemId] ?? row.workItemId, minutes: row.minutes }))
      return route.fulfill({ status, json: {
        teamId: 'core-team',
        memberKey,
        weekStart,
        submissionCount: stored?.submissions.length ?? 0,
        ...(stored && memberKey === 'demo@example.com' ? { draft: { revision: stored.revision, updatedAt: '2026-11-10T01:00:00.000Z', notes: stored.notes } } : {}),
        ...(latest ? { submission: {
          version: stored?.submissions.length ?? 1,
          submittedAt: '2026-11-10T01:00:00.000Z',
          weekStart,
          weekEnd: '2026-11-15',
          sections: Object.fromEntries(['completed', 'started', 'overdue', 'upcoming'].map((name) => [name, view(latest.sections[name] ?? [])])),
          time: view(latest.time ?? []),
          indirectTime: latest.indirectTime ?? [],
          totalMinutes: latest.totalMinutes ?? 0,
          timeIsPartial: false,
          notes: latest.notes,
          projectAnswers: [],
        } } : {}),
      } })
    }
    if (parts.length === 0) {
      if (!state.isManager) return route.fulfill({ status: 403, json: { code: 'WeeklyReportForbidden' } })
      const weekStart = url.searchParams.get('weekStart') ?? ''
      return route.fulfill({ json: { teamId: 'core-team', weekStart, members: [
        { memberKey: 'demo@example.com', submissionCount: state.weeklyReports[weekStart]?.submissions.length ?? 0, ...(state.weeklyReports[weekStart]?.submissions.length ? { lastSubmittedAt: '2026-11-10T01:00:00.000Z' } : {}) },
        { memberKey: 'sato@example.com', submissionCount: 0 },
      ] } })
    }
    const [memberKey = '', weekStart, action] = parts
    if (weekStart === undefined) {
      return route.fulfill({ json: { teamId: 'core-team', memberKey, weeks: Object.entries(state.weeklyReports).map(([week, stored]) => ({ weekStart: week, submissionCount: stored.submissions.length })) } })
    }
    if (request.method() === 'GET') return respond(memberKey, weekStart)
    const input = request.postDataJSON()
    const stored = state.weeklyReports[weekStart] ?? { revision: 0, notes: { issues: '', reflection: '' }, submissions: [] }
    if (action === 'draft') {
      if (input.expectedRevision !== stored.revision) return route.fulfill({ status: 409, json: { code: 'WeeklyReportConflict' } })
      state.weeklyReports[weekStart] = { ...stored, revision: stored.revision + 1, notes: input.notes }
      return respond(memberKey, weekStart)
    }
    if (input.expectedSubmissionCount !== stored.submissions.length || input.expectedRevision !== stored.revision) return route.fulfill({ status: 409, json: { code: 'WeeklyReportConflict' } })
    state.weeklyReports[weekStart] = {
      revision: stored.revision + 1,
      notes: input.notes,
      submissions: [...stored.submissions, { notes: input.notes, sections: input.sections, time: input.time, indirectTime: input.indirectTime, totalMinutes: input.totalMinutes }],
    }
    return respond(memberKey, weekStart, 201)
  })
  await page.route((url) => url.pathname === '/api/time-tracking/my-timesheet', (route) => {
    const url = new URL(route.request().url())
    const from = url.searchParams.get('from') ?? ''
    const to = url.searchParams.get('to') ?? ''
    return route.fulfill({ json: { timeZone: 'Asia/Tokyo', teams: [{
      teamId: 'core-team',
      name: 'Core',
      canRecordTime: state.canRecordTime,
      canManageTeam: state.isManager,
      timesheet: { from, to, timeZone: 'Asia/Tokyo', days: [], weeks: [], costsRedacted: true, canManageTeam: false },
      entries: state.entries.filter((entry) => entry.startAt < to && entry.endAt > from),
    }] } })
  })
  await page.route((url) => url.pathname === '/api/time-tracking/my-timesheet/submit', (route) => {
    const request = route.request()
    const key = request.headers()['idempotency-key']
    if (key) state.idempotencyKeys.push(key)
    const input: { entries: Array<{ teamId: string; entryId: string; expectedRevision: number }> } = request.postDataJSON()
    const failedEntryIds: string[] = []
    let count = 0
    for (const named of input.entries) {
      const entry = state.entries.find((candidate) => candidate.id === named.entryId)
      if (!entry || entry.revision !== named.expectedRevision || (entry.status !== 'draft' && entry.status !== 'rejected')) {
        failedEntryIds.push(named.entryId)
        continue
      }
      entry.status = 'submitted'
      entry.revision += 1
      count += 1
    }
    return route.fulfill({ json: { count, failedEntryIds, partialFailure: failedEntryIds.length > 0, teams: [{ teamId: 'core-team', count, failedEntryIds }] } })
  })
  await page.route((url) => url.pathname.startsWith('/api/teams/core-team/time') && !url.pathname.includes('/projects'), async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/teams/core-team', '')
    const key = request.headers()['idempotency-key']
    if (key) state.idempotencyKeys.push(key)
    if (path === '/timesheet' && request.method() === 'GET') {
      return route.fulfill({ json: { from: url.searchParams.get('from'), to: url.searchParams.get('to'), timeZone: 'Asia/Tokyo', days: [], weeks: [], costsRedacted: !state.isManager, canManageTeam: state.isManager } })
    }
    if (path === '/time-entries' && request.method() === 'GET') {
      const status = url.searchParams.get('status')
      return route.fulfill({ json: { entries: state.entries.filter((entry) => !status || entry.status === status) } })
    }
    if (path === '/time-entries' && request.method() === 'POST') {
      const input = request.postDataJSON()
      const entry: TimeEntry = {
        schemaVersion: 1,
        id: `entry-${state.entries.length + 1}`,
        workspaceId: 'workspace-demo',
        teamId: 'core-team',
        projectId: 'refero',
        workItemId: input.workItemId,
        userId: 'demo@example.com',
        startAt: input.startAt,
        endAt: input.endAt,
        durationMinutes: Math.round((Date.parse(input.endAt) - Date.parse(input.startAt)) / 60_000),
        ...(input.description ? { description: input.description } : {}),
        billable: input.billable,
        currency: 'USD',
        status: 'draft',
        source: 'manual',
        revision: 1,
        createdAt: '2026-11-10T01:00:00.000Z',
        updatedAt: '2026-11-10T01:00:00.000Z',
      }
      state.entries.push(entry)
      return route.fulfill({ status: 201, json: { entry } })
    }
    const transition = /^\/timesheet\/(submit|approve|lock)$/u.exec(path)
    if (transition && request.method() === 'POST') {
      const action = transition[1]
      const from: TimeEntryStatus[] = action === 'submit' ? ['draft', 'rejected'] : action === 'approve' ? ['submitted'] : ['approved']
      const to: TimeEntryStatus = action === 'submit' ? 'submitted' : action === 'approve' ? 'approved' : 'locked'
      const changed = state.entries.filter((entry) => from.includes(entry.status))
      for (const entry of changed) {
        entry.status = to
        entry.revision += 1
      }
      return route.fulfill({ json: { count: changed.length, failedEntryIds: [], partialFailure: false, entries: changed } })
    }
    const entryMatch = /^\/time-entries\/([^/]+)(?:\/(submit|approve|reject|lock|history))?$/u.exec(path)
    const entry = state.entries.find((candidate) => candidate.id === entryMatch?.[1])
    if (!entryMatch || !entry) return route.fulfill({ status: 404, json: { code: 'TimeEntryNotFound' } })
    const action = entryMatch[2]
    if (action === 'history') {
      const reason = state.reasons[entry.id]
      return route.fulfill({ json: { history: reason ? [{ id: 'h1', entryId: entry.id, action: 'rejected', actorUserId: 'lead@example.com', reason, occurredAt: '2026-11-10T02:00:00.000Z' }] : [] } })
    }
    const input = request.postDataJSON()
    if (input.expectedRevision !== entry.revision) return route.fulfill({ status: 409, json: { code: 'TimeEntryRevisionConflict' } })
    if (request.method() === 'PATCH') {
      Object.assign(entry, {
        startAt: input.startAt,
        endAt: input.endAt,
        durationMinutes: Math.round((Date.parse(input.endAt) - Date.parse(input.startAt)) / 60_000),
        status: 'draft',
        revision: entry.revision + 1,
      })
      return route.fulfill({ json: { entry } })
    }
    entry.status = action === 'submit' ? 'submitted' : action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'locked'
    entry.revision += 1
    if (action === 'reject') state.reasons[entry.id] = input.reason
    return route.fulfill({ json: { entry } })
  })
  return state
}

test.describe('Time tracking', () => {
  test('records, submits, is rejected, resubmits, and is approved and locked', async ({ page }) => {
    const state = await mockTimeTracking(page)
    await page.goto('/time')

    await expect(page.getByText('Nothing recorded this week yet.')).toBeVisible()
    await page.getByRole('button', { name: 'Add task time' }).click()
    const form = page.getByRole('form', { name: 'Add time' })
    await form.getByLabel('Task').selectOption({ label: 'Reduce onboarding friction' })
    await form.getByLabel('Start').fill('09:00')
    await form.getByLabel('End', { exact: true }).fill('11:30')
    await form.getByRole('button', { name: 'Add' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Time added.' })).toBeVisible()
    await expect(page.getByTestId('my-week-time-table')).toContainText('2.5')

    // One submit sends the time and the weekly report.
    await page.getByRole('button', { name: 'Submit', exact: true }).click()
    await expect(page.getByTestId('my-time-outcome')).toContainText('Submitted 1 time entries.')
    await expect(page.getByTestId('my-time-outcome')).toContainText('Submitted the weekly report to Core.')
    await expect(page.getByTestId('my-week-time-state')).toHaveText('Submitted')
    await expect(page.getByTestId('my-weekly-report-state')).toHaveText('Submitted')
    await expect(page.getByRole('button', { name: 'Submit', exact: true })).toHaveCount(0)
    expect(state.weeklyReports['2026-11-09']?.submissions[0]?.time).toEqual([{ workItemId: 'onboarding', minutes: 150 }])

    // A manager reviews the week, opening it from their own page.
    state.isManager = true
    await page.reload()
    await page.getByRole('link', { name: 'Time management of Core' }).click()
    await expect(page).toHaveURL(/\/teams\/core-team\/timesheet\?week=2026-11-09$/u)
    await page.getByRole('link', { name: 'Approvals' }).click()
    await expect(page.getByRole('heading', { name: 'Awaiting approval (1)' })).toBeVisible()
    await page.getByRole('button', { name: /^Reject Demo Member/u }).click()
    await page.getByLabel('Rejection reason').fill('Split the interview from the build work.')
    await page.getByRole('button', { name: 'Reject', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Awaiting approval (0)' })).toBeVisible()

    // The member fixes the entry, which opens with its reason, and submits again.
    await page.goto('/time')
    await expect(page.getByTestId('my-week-time-state')).toHaveText('Sent back')
    await expect(page.getByText('Rejection reason: Split the interview from the build work.').filter({ visible: true })).toBeVisible()
    await page.getByRole('button', { name: /^Edit/u }).click()
    await page.getByRole('form', { name: 'Edit time' }).getByLabel('End', { exact: true }).fill('10:30')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByTestId('my-week-time-table')).toContainText('1.5')
    // The weekly report changes with the time, so it goes again as a new version.
    await page.getByRole('button', { name: 'Resubmit', exact: true }).click()
    await expect(page.getByTestId('my-week-time-state')).toHaveText('Submitted')
    expect(state.weeklyReports['2026-11-09']?.submissions).toHaveLength(2)

    await page.goto('/teams/core-team/timesheet?view=approvals')
    await page.getByRole('button', { name: 'Approve all submitted this week' }).click()
    await expect(page.getByText('Approved 1 entries.')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Approved, not locked (1)' })).toBeVisible()
    await page.getByRole('button', { name: 'Lock all approved this week' }).click()
    await expect(page.getByRole('heading', { name: 'Locked (1)' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Return / })).toBeVisible()
    expect(state.entries[0]?.status).toBe('locked')
    expect(new Set(state.idempotencyKeys).size).toBe(state.idempotencyKeys.length)
  })

  test('keeps a time entry being added across an ended session for the same account only', async ({ page }) => {
    await mockTimeTracking(page, { accessToken: createJwtShapedAccessToken('member-a', 'first') })
    await page.route('**/api/auth/sso/discovery?*', (route) => route.fulfill({ json: { loginMode: 'password-or-sso', ssoRequired: false } }))
    let signInSubject = 'member-a'
    await page.route('**/api/auth/login', (route) => route.fulfill({
      json: { accessToken: createJwtShapedAccessToken(signInSubject, 'second'), expiresAt: Date.now() + 3600000, refreshToken: 'refresh-second', tokenType: 'Bearer' },
    }))
    // The refresh token is no longer accepted, so the session ends while the member is adding time.
    await page.route('**/api/auth/refresh', (route) => route.fulfill({ status: 401, json: { code: 'InvalidRefreshToken', message: 'Sign in again.' } }))
    /** Lets the next time entry save fail as a request from an ended session. */
    const rejectNextSave = () => page.route((url) => url.pathname === '/api/teams/core-team/time-entries', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 401, json: { code: 'Unauthorized', message: 'Unauthorized' } })
        : route.fallback(), { times: 1 })
    /** Signs in again from the login page the reload led to. */
    const signInAgain = async () => {
      await expect(page).toHaveURL(/returnTo=/u)
      await page.getByLabel('Email address').fill(`${signInSubject}@example.com`)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await page.getByLabel('Password', { exact: true }).fill('Member123!')
      await page.getByRole('button', { name: 'Log in', exact: true }).click()
      await expect(page).toHaveURL('/time')
    }

    await page.goto('/time')
    await page.getByRole('button', { name: 'Add task time' }).click()
    const form = page.getByRole('form', { name: 'Add time' })
    await form.getByLabel('Task').selectOption({ label: 'Reduce onboarding friction' })
    await form.getByLabel('Start').fill('13:15')
    await form.getByLabel('End', { exact: true }).fill('14:45')
    await form.getByLabel('Note').fill('Usability interviews')
    // Moving the start date last also moves the end date, which must be kept as shown.
    await form.getByLabel('Date', { exact: true }).fill('2026-11-11')
    await expect(form.getByLabel('End date')).toHaveValue('2026-11-11')
    await rejectNextSave()
    await form.getByRole('button', { name: 'Add' }).click()
    await expect(form.getByRole('alert')).toBeVisible()

    await page.reload()
    await signInAgain()
    await expect(form.getByText('Restored what you entered before your session ended. Check it and save.')).toBeVisible()
    await expect(form.getByLabel('Task')).toHaveValue('onboarding')
    await expect(form.getByLabel('Date', { exact: true })).toHaveValue('2026-11-11')
    await expect(form.getByLabel('End date')).toHaveValue('2026-11-11')
    await expect(form.getByLabel('Start')).toHaveValue('13:15')
    await expect(form.getByLabel('End', { exact: true })).toHaveValue('14:45')
    await expect(form.getByLabel('Note')).toHaveValue('Usability interviews')

    // The same input, kept again, must not reach another account that signs in to this tab.
    await rejectNextSave()
    await form.getByRole('button', { name: 'Add' }).click()
    await expect(form.getByRole('alert')).toBeVisible()
    await page.evaluate(() => window.localStorage.removeItem('mukuroji.auth'))
    await page.evaluate(() => window.sessionStorage.removeItem('mukuroji.auth'))
    signInSubject = 'member-b'
    await page.reload()
    await signInAgain()
    await expect(page.getByRole('button', { name: 'Add task time' })).toBeEnabled()
    await expect(form).toHaveCount(0)
  })

  test('tells a member that only managers approve time', async ({ page }) => {
    await mockTimeTracking(page)
    await page.goto('/teams/core-team/timesheet?view=approvals')
    await expect(page.getByText('Only Team managers can approve time.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Approve all submitted this week' })).toHaveCount(0)
  })

  test('opens the member week from the old member views of the Team page', async ({ page }) => {
    await mockTimeTracking(page)
    await page.goto('/teams/core-team/timesheet?view=weekly-report&week=2026-11-09')
    await expect(page).toHaveURL('/time?week=2026-11-09')
    await page.goto('/teams/core-team/timesheet?view=timesheet&week=2026-11-10&exactWeek=1')
    await expect(page).toHaveURL('/time?week=2026-11-10&exactWeek=1')
    // A week reopened as stored keeps the day it started on.
    await expect(page.getByTestId('my-time-week')).toContainText('Tue, 11/10 to Mon, 11/16')
  })

  test('shows a failed task read and recovers on retry', async ({ page }) => {
    await mockTimeTracking(page)
    let failures = 1
    await page.route((url) => url.pathname === '/api/work-items', async (route) => {
      if (failures > 0) {
        failures -= 1
        await route.fulfill({ status: 503, json: { message: 'Unavailable' } })
        return
      }
      await route.fallback()
    })
    await page.goto('/time')
    const alert = page.getByRole('alert').filter({ hasText: 'Your tasks could not be loaded, so the weekly report cannot be submitted yet.' })
    await expect(alert).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add task time' })).toBeDisabled()
    await alert.getByRole('button', { name: 'Reload' }).click()
    await expect(alert).toHaveCount(0)
    await page.getByRole('button', { name: 'Add task time' }).click()
    await expect(page.getByRole('form', { name: 'Add time' }).getByLabel('Task')).toContainText('Update the pricing page')
  })

  test('starts the week on the Workspace week start day', async ({ page }) => {
    const state = await mockTimeTracking(page)
    state.weekStartDay = 0
    // 2026-11-10 is a Tuesday in Tokyo, so a Sunday-based week starts on 2026-11-08.
    const timesheetRequest = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/time-tracking/my-timesheet')
    await page.goto('/time')
    const from = new URL((await timesheetRequest).url()).searchParams.get('from')
    expect(from).toBe('2026-11-07T15:00:00.000Z')
    await page.getByRole('button', { name: 'Previous week' }).click()
    await expect(page).toHaveURL(/week=2026-11-01/u)
    await page.getByRole('button', { name: 'This week' }).click()
    await expect(page).toHaveURL('/time')
  })

  test('fills in the availability of the week after the one shown from calendar time off', async ({ page }) => {
    await mockTimeTracking(page)
    const requested: (string | null)[] = []
    /**
     * Builds the outlook of one Monday-based week, with a full day off on the listed dates.
     *
     * @param weekStart - First date of the week.
     * @param daysOff - Dates of the week taken off in full.
     * @returns The outlook the API would answer for that week.
     */
    const outlookFor = (weekStart: string, daysOff: readonly string[]) => {
      const days = Array.from({ length: 7 }, (_, index) => {
        const date = new Date(`${weekStart}T00:00:00.000Z`)
        date.setUTCDate(date.getUTCDate() + index)
        const isoDate = date.toISOString().slice(0, 10)
        const scheduledMinutes = index < 5 ? 480 : 0
        const timeOffMinutes = daysOff.includes(isoDate) ? scheduledMinutes : 0
        return { date: isoDate, scheduledMinutes, timeOffMinutes, availableMinutes: scheduledMinutes - timeOffMinutes }
      })
      /**
       * Adds up one kind of minutes over the week.
       *
       * @param key - Minutes to add up.
       * @returns The week's total.
       */
      const total = (key: 'scheduledMinutes' | 'timeOffMinutes' | 'availableMinutes') =>
        days.reduce((sum, day) => sum + day[key], 0)
      return {
        ...availabilityOutlookFixture,
        weekStart,
        weekEnd: days[6]?.date ?? weekStart,
        scheduledMinutes: total('scheduledMinutes'),
        timeOffMinutes: total('timeOffMinutes'),
        availableMinutes: total('availableMinutes'),
        days,
      }
    }
    await page.route((url) => url.pathname === '/api/me/availability-outlook', (route) => {
      const weekStart = new URL(route.request().url()).searchParams.get('weekStart')
      requested.push(weekStart)
      // Two days off in the week after the current one, none in the week after the previous one.
      return route.fulfill({
        json: weekStart === '2026-11-16'
          ? outlookFor('2026-11-16', ['2026-11-17', '2026-11-18'])
          : outlookFor(weekStart ?? '2026-11-09', []),
      })
    })
    await page.goto('/time')
    const field = page.getByTestId('availability-outlook-field')
    await expect(field).toContainText('Availability next week')
    await expect(field).toContainText('16 h')
    await expect(field).toContainText('24 h')
    await expect(field.getByRole('listitem')).toHaveCount(2)
    expect(requested).toContain('2026-11-16')

    await page.getByRole('button', { name: 'Previous week' }).click()
    await expect(page).toHaveURL(/week=2026-11-02/u)
    await expect.poll(() => requested).toContain('2026-11-09')
    // The field shows the week after the one shown now, with its own hours and no days off.
    await expect(field.getByRole('listitem')).toHaveCount(0)
    await expect(field).not.toContainText('24 h')
    await expect(field).toContainText('40 h')
  })

  test('waits for the week start and recovers when it fails to load', async ({ page }) => {
    await mockTimeTracking(page)
    let failures = 1
    await page.route((url) => url.pathname === '/api/workspace/calendar-settings', async (route) => {
      if (failures > 0) {
        failures -= 1
        await route.fulfill({ status: 503, json: { message: 'Unavailable' } })
        return
      }
      await route.fallback()
    })
    await page.goto('/time')
    const alert = page.getByRole('alert').filter({ hasText: 'The Workspace week start could not be loaded.' })
    await expect(alert).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add task time' })).toHaveCount(0)
    await alert.getByRole('button', { name: 'Reload settings' }).click()
    await expect(alert).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Add task time' })).toBeEnabled()
  })

  test('offers no indirect work until the Workspace categories load, and recovers on retry', async ({ page }) => {
    await mockTimeTracking(page)
    let failures = 1
    await page.route((url) => url.pathname === '/api/workspace/time-entry-categories', async (route) => {
      if (failures > 0) {
        failures -= 1
        await route.fulfill({ status: 503, json: { message: 'Unavailable' } })
        return
      }
      await route.fallback()
    })
    await page.goto('/time')
    const alert = page.getByRole('alert').filter({ hasText: 'The Workspace work categories could not be loaded.' })
    await expect(alert).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add task time' })).toBeEnabled()
    await expect(page.getByRole('button', { name: 'Add indirect work' })).toBeDisabled()
    await alert.getByRole('button', { name: 'Reload settings' }).click()
    await expect(alert).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Add indirect work' })).toBeEnabled()
  })

  test('tells a Project viewer there is no task to record on, and a Team viewer that nothing records', async ({ page }) => {
    const state = await mockTimeTracking(page)
    state.writableProjectIds = []
    await page.goto('/time')
    await page.getByRole('button', { name: 'Add task time' }).click()
    await expect(page.getByText('There are no tasks in this Team you can record time on.')).toBeVisible()
    await expect(page.getByRole('form', { name: 'Add time' })).toHaveCount(0)

    state.canRecordTime = false
    await page.reload()
    await expect(page.getByText('No Team lets you record time.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Add task time' })).toHaveCount(0)
    await expect(page.getByTestId('my-weekly-report')).toHaveCount(0)
  })

  test('works at phone width', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await mockTimeTracking(page)
    await page.goto('/time')
    await page.getByRole('button', { name: 'Add task time' }).click()
    const form = page.getByRole('form', { name: 'Add time' })
    await form.getByLabel('Task').selectOption({ label: 'Update the pricing page' })
    await form.getByRole('button', { name: 'Add' }).click()
    await expect(page.getByTestId('my-week-time-list')).toBeVisible()
    await expect(page.getByTestId('my-week-time-table')).toBeHidden()
    const bar = page.getByTestId('my-time-submit-bar')
    await expect(bar).toContainText('Submits for Core together')
    await expect(bar.getByRole('button', { name: 'Submit', exact: true })).toBeVisible()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('drafts one weekly report from the member tasks and time across Teams', async ({ page }) => {
    const state = await mockTimeTracking(page)
    const schedule = (dueDate: string) => ({ mode: 'due-date', dueDate })
    const myWorkItems = [
      { ...workItems[0], key: 'CORE-12', statusCategory: 'completed', actualStartDate: '2026-11-04', actualEndDate: '2026-11-10', dueDate: '2026-11-12', schedule: schedule('2026-11-12') },
      { ...workItems[1], key: 'CORE-15', statusCategory: 'started', actualStartDate: '2026-11-10', dueDate: '2026-11-18', schedule: schedule('2026-11-18') },
    ]
    const requestedTeams: (string | null)[] = []
    await page.route((url) => url.pathname === '/api/work-items' && url.searchParams.get('involvement') === 'mine', (route) => {
      requestedTeams.push(new URL(route.request().url()).searchParams.get('teamId'))
      return route.fulfill({ json: { workItems: myWorkItems } })
    })
    state.entries.push({
      schemaVersion: 1,
      id: 'entry-1',
      workspaceId: 'workspace-demo',
      teamId: 'core-team',
      projectId: 'refero',
      workItemId: 'onboarding',
      userId: 'demo@example.com',
      startAt: '2026-11-10T00:00:00.000Z',
      endAt: '2026-11-10T02:30:00.000Z',
      durationMinutes: 150,
      billable: false,
      currency: 'USD',
      status: 'draft',
      source: 'manual',
      revision: 1,
      createdAt: '2026-11-10T02:30:00.000Z',
      updatedAt: '2026-11-10T02:30:00.000Z',
    })

    await page.goto('/time')
    const done = page.getByTestId('my-weekly-report-done')
    await expect(done).toContainText('CORE-12')
    await expect(done).toContainText('Reduce onboarding friction')
    await expect(done).toContainText('2.5 h')
    await expect(done).toContainText('In progress')
    await expect(page.getByTestId('my-weekly-report-next')).toContainText('CORE-15')
    // The member's Work Items are read once across Teams.
    expect(requestedTeams).toContain(null)
  })

  test('saves, submits, and reloads the member weekly report', async ({ page }) => {
    const state = await mockTimeTracking(page)
    await page.route((url) => url.pathname === '/api/work-items' && url.searchParams.get('involvement') === 'mine', (route) =>
      route.fulfill({ json: { workItems: [{ ...workItems[0], statusCategory: 'completed', actualEndDate: '2026-11-10', schedule: { mode: 'unscheduled' } }] } }))

    await page.goto('/time?week=2026-11-09')
    const report = page.getByTestId('my-weekly-report')
    await expect(report.getByTestId('my-weekly-report-state')).toHaveText('Draft')
    await page.getByLabel('Issues and requests for help').fill('Waiting for review.')
    await expect(report).toContainText('You have unsaved changes.')
    // Leaving the field saves the notes as the draft.
    await page.getByLabel('Reflection').focus()
    await expect(report.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
    expect(state.weeklyReports['2026-11-09']?.notes.issues).toBe('Waiting for review.')

    // Submitting straight from a field sends what it holds.
    await page.getByLabel('Reflection').fill('Onboarding shipped.')
    await page.getByRole('button', { name: 'Submit', exact: true }).click()
    await expect(page.getByTestId('my-time-outcome')).toContainText('Submitted the weekly report to Core.')
    await expect(report.getByTestId('my-weekly-report-state')).toHaveText('Submitted')
    const submitted = state.weeklyReports['2026-11-09']?.submissions[0]
    expect(submitted?.notes).toEqual({ issues: 'Waiting for review.', reflection: 'Onboarding shipped.' })
    expect(submitted?.sections.completed).toEqual([{ workItemId: 'onboarding', minutes: 0 }])

    await page.reload()
    await expect(page.getByLabel('Reflection')).toHaveValue('Onboarding shipped.')
    await expect(page.getByRole('button', { name: 'Submit', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Past submissions' }).click()
    await expect(page.getByTestId('my-weekly-report-history')).toContainText('Core version 1')
  })

  test('shows a manager who submitted the weekly report and what they wrote', async ({ page }) => {
    const state = await mockTimeTracking(page)
    state.isManager = true
    state.weeklyReports['2026-11-09'] = {
      revision: 1,
      notes: { issues: '', reflection: 'Good week.' },
      submissions: [{ notes: { issues: '', reflection: 'Good week.' }, sections: { completed: [{ workItemId: 'onboarding', minutes: 60 }] } }],
    }

    await page.goto('/teams/core-team/timesheet?view=team-weekly-reports&week=2026-11-09')
    const view = page.getByTestId('team-weekly-reports')
    await expect(view).toContainText('1 of 2 submitted')
    await view.getByRole('button', { name: /Demo Member/u }).click()
    await expect(view.getByTestId('submitted-weekly-report')).toContainText('Reduce onboarding friction')
    await expect(view.getByTestId('submitted-weekly-report')).toContainText('Good week.')
  })

  test('tells a member without a managed Project that the Team weekly reports are for managers', async ({ page }) => {
    await mockTimeTracking(page)
    await page.goto('/teams/core-team/timesheet?view=team-weekly-reports&week=2026-11-09')
    await expect(page.getByTestId('team-weekly-reports')).toContainText('Only Team managers')
  })
})
