import { readFile } from 'node:fs/promises'
import { expect, test, type Page, type Route } from '@playwright/test'
import {
  AUTOMATION_SCHEMA_VERSION,
  createDefaultDueDateWorkItemSchedule,
  createDefaultUnscheduledWorkItemSchedule,
  PLANNING_SCHEMA_VERSION,
  type CanonicalWorkItem,
  type PlanningSnapshot,
  type PreviewWorkItemScheduleInput,
  type CreateSavedTaskViewInput,
  type ProjectRaidEntry,
  type SavedTaskView,
  type WorkItemScheduleChangePreview,
} from '@mukuroji/contracts'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { taskViewStorySelectedTask } from '../src/tasks/ui/TaskView.stories.fixtures'
import { teamWorkItemConfigurationFixture } from '../src/work-items/fixtures'

/**
 * Creates a readable Work Item from the shared fixture.
 *
 * @param overrides - Fields that differ from the fixture.
 * @returns A canonical Work Item returned by the mocked list API.
 */
function createWorkItem(overrides: Partial<CanonicalWorkItem>): CanonicalWorkItem {
  return { ...taskViewStorySelectedTask, statusCategory: 'started', ...overrides }
}

/**
 * Creates a date-range schedule.
 *
 * @param startDate - First date.
 * @param endDate - Last date.
 * @returns The schedule.
 */
function range(startDate: string, endDate: string): CanonicalWorkItem['schedule'] {
  return { ...createDefaultDueDateWorkItemSchedule(endDate), mode: 'date-range', startDate, endDate, durationDays: 5 }
}

const workItems: CanonicalWorkItem[] = [
  createWorkItem({ id: 'design', key: 'CORE-1', teamId: 'core-team', assignedProjectId: 'refero', title: 'Design the plan screen', assigneeUserId: 'demo@example.com', assigneeName: 'Demo', schedule: range('2026-12-01', '2026-12-05') }),
  createWorkItem({ id: 'build', key: 'CORE-2', teamId: 'core-team', assignedProjectId: 'refero', title: 'Build the plan screen', assigneeUserId: 'sato@example.com', assigneeName: 'Sato', schedule: range('2026-12-07', '2026-12-18') }),
  createWorkItem({ id: 'roadmap', key: 'CORE-3', teamId: 'core-team', assignedProjectId: 'product-roadmap', title: 'Update the roadmap', assigneeUserId: 'demo@example.com', assigneeName: 'Demo', schedule: createDefaultDueDateWorkItemSchedule('2026-12-22') }),
]

const changeRequest: ProjectRaidEntry = {
  id: 'cr-1',
  kind: 'change-request',
  title: 'Push the build back',
  impact: 3,
  status: 'open',
  revision: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  relatedWorkItemIds: ['build'],
  scheduleChanges: [{ workItemId: 'build', operation: { type: 'move', targetDate: '2026-12-10' } }],
}

/**
 * Installs the session and the APIs the plan reads.
 *
 * @param page - Browser page whose API requests are intercepted.
 * @param served - Work Items the list returns; a test that saves changes passes its own copy.
 * @returns Query strings of every `GET /api/work-items` request.
 */
async function mockWorkspace(page: Page, served: CanonicalWorkItem[] = workItems) {
  const listQueries: URLSearchParams[] = []
  await page.addInitScript(() => {
    localStorage.setItem('mukuroji.auth', JSON.stringify({ accessToken: 'plan-test', expiresAt: Date.now() + 3600000, remember: true, tokenType: 'Bearer' }))
    localStorage.setItem('mukuroji.locale', 'ja')
  })
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: { attributes: { 'custom:workspace_id': 'workspace-demo', email: 'demo@example.com', name: 'Demo' }, groups: [], isSystemAdmin: false, username: 'demo@example.com', workspaceMemberStatus: 'active', workspaceRole: 'member' } }))
  await page.route('**/api/teams/projects**', (route) => route.fulfill({ json: { teams: projectDirectoryFixtures } }))
  await page.route('**/api/projects/quick-access', (route) => route.fulfill({ json: { items: [], revision: 0 } }))
  await page.route('**/api/notifications/unread-count', (route) => route.fulfill({ json: { unreadCount: 0 } }))
  await page.route('**/api/workspace/access', (route) => route.fulfill({ status: 403, json: { message: 'Forbidden' } }))
  await mockTaskViews(page)
  await page.route('**/api/teams/*/work-item-configuration', (route) => route.fulfill({
    json: { configuration: structuredClone(teamWorkItemConfigurationFixture) },
  }))
  await page.route('**/api/teams/*/work-item-hierarchy', (route) => route.fulfill({ json: {
    schemaVersion: 1,
    teamId: 'core-team',
    graphRevision: 1,
    nodes: [
      { workItemId: 'design', parentWorkItemId: null, depth: 0, wbsNumber: '1', hierarchyRank: 'a', childWorkItemIds: ['build'] },
      { workItemId: 'build', parentWorkItemId: 'design', depth: 1, wbsNumber: '1.1', hierarchyRank: 'a', childWorkItemIds: [] },
      { workItemId: 'roadmap', parentWorkItemId: null, depth: 0, wbsNumber: '2', hierarchyRank: 'b', childWorkItemIds: [] },
    ],
  } }))
  await page.route('**/api/teams/*/projects/*/schedule-baseline', (route) => {
    const [, , , teamId = '', , projectId = ''] = new URL(route.request().url()).pathname.split('/')
    return route.fulfill({ json: {
      teamId,
      projectId,
      baseline: projectId === 'refero'
        ? { revision: 1, capturedAt: '2026-11-30T00:00:00.000Z', entries: [{ workItemId: 'build', startDate: '2026-12-07', endDate: '2026-12-15' }] }
        : null,
    } })
  })
  await page.route('**/api/teams/*/projects/*/raid-log', (route) => {
    const [, , , teamId = '', , projectId = ''] = new URL(route.request().url()).pathname.split('/')
    if (projectId === 'product-roadmap') return route.fulfill({ status: 403, json: { message: 'Forbidden' } })
    return route.fulfill({ json: { teamId, projectId, entries: [changeRequest] } })
  })
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    const params = new URL(route.request().url()).searchParams
    listQueries.push(params)
    const teamId = params.get('teamId')
    const projectId = params.get('projectId')
    const mine = params.get('involvement') === 'mine'
    return route.fulfill({
      json: {
        workItems: served.filter((workItem) =>
          (!teamId || workItem.teamId === teamId) &&
          (!projectId || workItem.assignedProjectId === projectId) &&
          (!mine || workItem.assigneeUserId === 'demo@example.com'),
        ),
      },
    })
  })
  return listQueries
}

/**
 * Serves saved task views and keeps the ones the page saves, so a test can open them again.
 *
 * @param page - Browser page whose API requests are intercepted.
 * @param savedViews - Views the list starts with; saved views are added to it.
 * @returns Bodies of every view creation and the query of every view list request.
 */
async function mockTaskViews(page: Page, savedViews: SavedTaskView[] = []) {
  const created: CreateSavedTaskViewInput[] = []
  const listQueries: URLSearchParams[] = []
  await page.route((url) => url.pathname === '/api/task-views', async (route) => {
    if (route.request().method() === 'POST') {
      const input: CreateSavedTaskViewInput = route.request().postDataJSON()
      created.push(input)
      const view: SavedTaskView = {
        schemaVersion: 1,
        id: `view-${created.length}`,
        name: input.name,
        visibility: input.visibility,
        ownerUserId: 'demo@example.com',
        ...(input.teamId ? { teamId: input.teamId } : {}),
        definition: input.definition,
        revision: 1,
        canEdit: true,
        preference: { favorite: false, pinned: false, isDefault: false, isPersonalDefault: false, isTeamDefault: false, isProjectDefault: false },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }
      savedViews.push(view)
      return route.fulfill({ status: 201, json: view })
    }
    const query = new URL(route.request().url()).searchParams
    listQueries.push(query)
    return route.fulfill({ json: {
      views: savedViews.filter((view) => view.definition.surface === query.get('surface')),
      capabilities: {
        canWrite: true,
        canManageSharedViews: false,
        canSetTeamDefault: false,
        canSetProjectDefault: false,
        writableTeamIds: ['core-team'],
        writableProjectScopes: [],
      },
    } })
  })
  return { created, listQueries }
}

test('Issue #866: shows the WBS, baseline, and changes awaiting approval on one line and switches the scope', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  await page.goto('/home')

  await page.getByLabel('メインサイドバー').getByRole('button', { name: 'タスク', exact: true }).first().click()
  await expect(page).toHaveURL('/teams/core-team/tasks')

  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(3)
  expect(listQueries.at(-1)?.get('teamId')).toBe('core-team')
  expect(listQueries.at(-1)?.get('open')).toBe('true')
  const build = rows.filter({ hasText: 'Build the plan screen' })
  await expect(build).toContainText('1.1')
  await expect(build).toContainText('承認待ち: 12/10 に移動')
  await expect(build).toContainText('ベースラインから +3 日')
  await expect(build.getByTestId('plan-bar-planned')).toHaveCount(1)
  await expect(build.getByTestId('plan-bar-baseline')).toHaveCount(1)
  await expect(build.getByTestId('plan-bar-pending')).toHaveCount(1)
  await expect(page.getByTestId('plan-project-records-unavailable')).toContainText('1 件のプロジェクトはベースラインか承認待ちの変更を読めませんでした。')
  await page.screenshot({ path: test.info().outputPath('plan-team.png'), fullPage: true })

  await page.getByTestId('plan-scope-project').click()
  await expect(page).toHaveURL('/teams/core-team/tasks?scope=project&projectId=refero')
  await expect.poll(() => listQueries.at(-1)?.get('projectId')).toBe('refero')
  await expect(rows).toHaveCount(2)

  await page.getByTestId('plan-scope-mine').click()
  await expect(page).toHaveURL('/teams/core-team/tasks?scope=mine')
  await expect.poll(() => listQueries.at(-1)?.get('involvement')).toBe('mine')
  await expect(rows.first()).toContainText('コアチーム · Refero')
  await expect(rows).toHaveCount(2)

  await rows.first().click()
  await expect(page).toHaveURL('/teams/core-team/issues?issueId=design')
})

test('Issue #866: folds each line into a list with a small bar at phone width', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await page.setViewportSize({ width: 390, height: 844 })
  await mockWorkspace(page)
  await page.goto('/home')

  await page.getByRole('link', { name: /タスク/ }).click()
  await expect(page).toHaveURL('/teams/core-team/tasks')
  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(3)
  const build = rows.filter({ hasText: 'Build the plan screen' })
  await expect(build).toContainText('Sato · 12/7–12/18 · ベースラインから +3 日')
  await expect(build.getByTestId('plan-track')).toBeVisible()
  for (const scope of ['mine', 'team', 'project']) {
    const box = await page.getByTestId(`plan-scope-${scope}`).boundingBox()
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
  }
  const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(pageWidth).toBeLessThanOrEqual(390)
  await page.screenshot({ path: test.info().outputPath('plan-mobile.png'), fullPage: true })
})

/**
 * Answers schedule previews and confirmations for the Work Item `build`: a move pushes `roadmap`
 * by the same days, and a confirmation commits both.
 *
 * @param page - Browser page whose API requests are intercepted.
 * @param served - Work Items the list returns; when given, a confirmation saves the new dates
 * into it so the next read shows them.
 * @returns Bodies of every preview and confirmation request.
 */
async function mockScheduleChanges(page: Page, served?: CanonicalWorkItem[]) {
  const previews: PreviewWorkItemScheduleInput[] = []
  const confirms: unknown[] = []
  /**
   * Works out the dates a change gives one Work Item: a move keeps a deadline a deadline, and a
   * replacement takes the schedule it brings.
   *
   * @param target - Work Item being changed.
   * @param operation - Change asked for.
   * @returns The schedule after the change.
   */
  const scheduleAfter = (target: CanonicalWorkItem, operation: PreviewWorkItemScheduleInput['operation']): CanonicalWorkItem['schedule'] => {
    if (operation.type === 'replace') return operation.schedule
    if (operation.type === 'move') {
      return target.schedule.mode === 'due-date' ? createDefaultDueDateWorkItemSchedule(operation.targetDate) : range(operation.targetDate, '2026-12-21')
    }
    return range('2026-12-07', operation.type === 'resize' ? operation.endDate : '2026-12-18')
  }
  await page.route(/\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/preview$/, async (route) => {
    const body: PreviewWorkItemScheduleInput = route.request().postDataJSON()
    previews.push(body)
    const [, , , teamId = '', , workItemId = ''] = new URL(route.request().url()).pathname.split('/')
    const target = (served ?? workItems).find((workItem) => workItem.id === workItemId)
    if (!target) return route.fulfill({ status: 404, json: { message: 'Not found' } })
    // A test that serves its own Work Items gets dates that follow each change; the others keep
    // the fixed answer they were written against.
    const after = served ? scheduleAfter(target, body.operation) : body.operation.type === 'move'
      ? range(body.operation.targetDate, '2026-12-21')
      : range('2026-12-07', body.operation.type === 'resize' ? body.operation.endDate : '2026-12-18')
    const roadmap = workItems.find((workItem) => workItem.id === 'roadmap')
    const preview: WorkItemScheduleChangePreview = {
      expectedRevision: target.revision,
      impacts: [
        { teamId, workItemId, kind: 'direct', expectedRevision: target.revision, before: target.schedule, after, dateDeltaDays: 3 },
        ...(roadmap && workItemId === 'build' ? [{
          teamId,
          workItemId: 'roadmap',
          kind: 'dependency' as const,
          expectedRevision: roadmap.revision,
          before: roadmap.schedule,
          after: createDefaultDueDateWorkItemSchedule('2026-12-25'),
          dateDeltaDays: 3,
        }] : []),
      ],
      evaluatedRevisions: [{ teamId, workItemId, expectedRevision: target.revision }],
      relationGraphRevision: 1,
      planningRevision: 1,
      conflicts: [],
      affectedProjects: [],
      affectedMilestoneIds: [],
      requiresConfirmation: true,
      warnings: [],
    }
    return route.fulfill({ json: preview })
  })
  await page.route(/\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/confirm$/, async (route) => {
    const body: PreviewWorkItemScheduleInput = route.request().postDataJSON()
    confirms.push(body)
    const [, , , teamId = '', , workItemId = ''] = new URL(route.request().url()).pathname.split('/')
    const target = workItems.find((workItem) => workItem.id === workItemId)
    const saved = served?.find((workItem) => workItem.id === workItemId)
    const schedule = saved ? scheduleAfter(saved, body.operation) : range('2026-12-10', '2026-12-21')
    if (saved) {
      saved.schedule = schedule
      saved.revision += 1
    }
    return route.fulfill({ json: { workItems: [{ id: workItemId, teamId, revision: (saved?.revision ?? (target?.revision ?? 1) + 1), schedule, dueDate: '2026-12-21' }] } })
  })
  return { previews, confirms }
}

test('Issue #866: drags a bar to move its dates, reviews what moves with it, and confirms', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  await page.goto('/teams/core-team/tasks')
  // Measure once the WBS, baselines and pending changes are read, so the lines no longer move.
  await expect(page.getByTestId('plan-output')).toBeVisible()

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  await expect(bar).toHaveAccessibleName(/Build the plan screen/u)
  await bar.scrollIntoViewIfNeeded()
  const track = await build.getByTestId('plan-track').boundingBox()
  const barBox = await bar.boundingBox()
  if (!track || !barBox) throw new Error('The bar is not drawn.')
  // The timeline covers 12/1 to 12/22 plus a week on each side for editing, 36 days in all.
  const threeDays = (track.width * 3) / 36
  await page.mouse.move(barBox.x + barBox.width / 3, barBox.y + barBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays, barBox.y + barBox.height / 2, { steps: 5 })
  await page.mouse.up()

  await expect.poll(() => changes.previews.at(-1)?.operation).toEqual({ type: 'move', targetDate: '2026-12-10' })
  const preview = page.getByTestId('plan-schedule-preview')
  await expect(preview.getByTestId('plan-schedule-preview-direct')).toContainText('Build the plan screen: 12/7–12/18 → 12/10–12/21')
  await expect(preview.getByTestId('plan-schedule-preview-dependents')).toContainText('Update the roadmap: 12/25')
  await expect(page).toHaveURL('/teams/core-team/tasks')

  const queriesBefore = listQueries.length
  await preview.getByTestId('plan-schedule-confirm').click()
  await expect(preview).toHaveCount(0)
  expect(changes.confirms).toHaveLength(1)
  await expect.poll(() => listQueries.length).toBeGreaterThan(queriesBefore)
})

/**
 * Builds a planning snapshot whose graph holds "Design" finishing before "Build" starts.
 *
 * @returns The snapshot that the planning read answers with.
 */
function createDependencySnapshot(): PlanningSnapshot {
  return {
    schemaVersion: PLANNING_SCHEMA_VERSION,
    revision: 1,
    entities: [],
    dependencies: [],
    workItemDependencies: [{
      id: 'design-before-build',
      predecessor: { teamId: 'core-team', workItemId: 'design' },
      successor: { teamId: 'core-team', workItemId: 'build' },
      type: 'finish-to-start',
      lagDays: 0,
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
    }],
    workItemLinks: [],
    workItems: workItems.map((workItem) => ({
      id: workItem.id,
      teamId: workItem.teamId,
      title: workItem.title,
      revision: workItem.revision,
      statusCategory: workItem.statusCategory,
      schedule: workItem.schedule,
      ...(workItem.assignedProjectId ? { projectId: workItem.assignedProjectId } : {}),
      ...(workItem.dueDate ? { dueDate: workItem.dueDate } : {}),
    })),
    updateTargets: [],
    criticalPath: { entityIds: [], slackByEntityId: {}, totalDurationDays: 0 },
    capacity: { level: 'normal', liveRowCount: 1, liveRowCapacity: 20_000, warningRowCount: 16_000, liveByteCount: 1_000, liveByteCapacity: 24_000_000, warningByteCount: 19_200_000 },
    workItemDependencySummary: {
      affectedMilestoneIds: [],
      affectedProjects: [],
      conflicts: [],
      criticalPath: { slackByWorkItemKey: {}, totalDurationDays: 0, workItems: [] },
      unresolvedBlockerCount: 1,
    },
  }
}

test('Issue #866: a saved change closes its review even while the dependency graph is not read back', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  // The graph holds "Design" finishing before "Build" starts. Once the change is confirmed,
  // reading it again never answers.
  const snapshot = createDependencySnapshot()
  let hangPlanning = false
  const heldPlanning: Route[] = []
  await page.route((url) => url.pathname === '/api/planning', (route) => {
    if (!hangPlanning) return route.fulfill({ json: snapshot })
    heldPlanning.push(route)
    return undefined
  })
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-output')).toBeVisible()

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  await bar.scrollIntoViewIfNeeded()
  const track = await build.getByTestId('plan-track').boundingBox()
  const barBox = await bar.boundingBox()
  if (!track || !barBox) throw new Error('The bar is not drawn.')
  const threeDays = (track.width * 3) / 36
  await page.mouse.move(barBox.x + barBox.width / 3, barBox.y + barBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays, barBox.y + barBox.height / 2, { steps: 5 })
  await page.mouse.up()
  const preview = page.getByTestId('plan-schedule-preview')
  await expect(preview.getByTestId('plan-schedule-preview-direct')).toBeVisible()

  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()
  hangPlanning = true
  await preview.getByTestId('plan-schedule-confirm').click()
  // The lines are read again, so the review closes without waiting for the graph.
  await expect(preview).toHaveCount(0)
  expect(changes.confirms).toHaveLength(1)
  // The graph held was read before the change, so it is not shown beside the new dates.
  await expect(page.getByTestId('plan-dependencies-updating')).toBeVisible()
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependencies').getByTestId('work-item-dependency-design-before-build')).toBeHidden()

  // The read that hangs is left behind: reading again brings the graph back, even though the
  // first read never answers.
  hangPlanning = false
  await page.getByTestId('plan-dependencies-updating').getByRole('button').click()
  await expect(page.getByTestId('plan-dependencies-updating')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()

  // The read left behind fails only now. It is older than the one shown, so the graph stays.
  expect(heldPlanning.length).toBeGreaterThan(0)
  const oldReadsFailed = Promise.all(heldPlanning.map((route) => page.waitForEvent('requestfinished', (request) => request === route.request())))
  await Promise.all(heldPlanning.map((route) => route.fulfill({ status: 500, json: { error: 'InternalError' } })))
  await oldReadsFailed
  // Let the page handle the failed answers before looking at the list.
  await page.evaluate(() => new Promise<void>((resolve) => { setTimeout(resolve, 100) }))
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()
  await expect(page.getByTestId('plan-dependencies').getByTestId('work-item-dependency-design-before-build')).toBeVisible()
})

test('Issue #866: a saved change shows the dependencies again only once the lines are read too', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  await page.route((url) => url.pathname === '/api/planning', (route) => route.fulfill({ json: createDependencySnapshot() }))
  // Once the change is confirmed, the lines are read again only when they are let go.
  let holdLines = false
  const heldLines: Route[] = []
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    if (!holdLines) return route.fallback()
    heldLines.push(route)
    return undefined
  })
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-output')).toBeVisible()

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  await bar.scrollIntoViewIfNeeded()
  const track = await build.getByTestId('plan-track').boundingBox()
  const barBox = await bar.boundingBox()
  if (!track || !barBox) throw new Error('The bar is not drawn.')
  const threeDays = (track.width * 3) / 36
  await page.mouse.move(barBox.x + barBox.width / 3, barBox.y + barBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays, barBox.y + barBox.height / 2, { steps: 5 })
  await page.mouse.up()
  const preview = page.getByTestId('plan-schedule-preview')
  await expect(preview.getByTestId('plan-schedule-confirm')).toBeEnabled()
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()

  holdLines = true
  const graphRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/planning')
  await preview.getByTestId('plan-schedule-confirm').click()
  await graphRead
  await expect.poll(() => heldLines.length).toBeGreaterThan(0)
  expect(changes.confirms).toHaveLength(1)
  // The graph is read, but the lines still show the old dates, so the graph waits for them.
  await page.evaluate(() => new Promise<void>((resolve) => { setTimeout(resolve, 100) }))
  await expect(page.getByTestId('plan-dependencies-updating')).toBeVisible()
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toHaveCount(0)

  // Reading the graph again from the list still waits for the lines being read.
  const graphReadAgain = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/planning')
  await page.getByTestId('plan-dependencies-updating').getByRole('button').click()
  await graphReadAgain
  await page.evaluate(() => new Promise<void>((resolve) => { setTimeout(resolve, 100) }))
  await expect(page.getByTestId('plan-dependencies-updating')).toBeVisible()
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependencies').getByTestId('work-item-dependency-design-before-build')).toBeHidden()

  holdLines = false
  await Promise.all(heldLines.map((route) => route.fallback()))
  await expect(page.getByTestId('plan-dependencies-updating')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()
})

/**
 * Changes the end of "Build the plan screen" by two days from the keyboard and confirms it.
 *
 * @param page - Page showing the plan.
 * @param waitForClose - Whether to wait for the review to close, which it does once the lines are read.
 */
async function confirmBuildEndChange(page: Page, waitForClose = true) {
  const bar = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' }).getByTestId('plan-bar-planned')
  await bar.focus()
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Enter')
  const preview = page.getByTestId('plan-schedule-preview')
  await expect(preview.getByTestId('plan-schedule-confirm')).toBeEnabled()
  await preview.getByTestId('plan-schedule-confirm').click()
  if (waitForClose) await expect(preview).toHaveCount(0)
}

test('Issue #866: a read on focus that succeeds after a failed read for a change shows the dependencies again', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  await mockScheduleChanges(page)
  let failPlanning = false
  await page.route((url) => url.pathname === '/api/planning', (route) => failPlanning
    ? route.fulfill({ status: 500, json: { error: 'InternalError' } })
    : route.fulfill({ json: createDependencySnapshot() }))
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()

  // The graph read for the change fails.
  failPlanning = true
  await confirmBuildEndChange(page)
  await expect(page.getByTestId('plan-dependencies-error')).toBeVisible()
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toHaveCount(0)

  // A later read on focus succeeds, so the failure before it is no longer shown.
  failPlanning = false
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByTestId('plan-dependencies-error')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()
  await expect(page.getByTestId('plan-dependencies').getByTestId('work-item-dependency-design-before-build')).toBeVisible()
})

test('Issue #866: a read on focus that fails after a later read for a change keeps the dependencies', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  await mockScheduleChanges(page)
  // The read on focus is held; every other read answers.
  let holdNext = false
  const held: Route[] = []
  await page.route((url) => url.pathname === '/api/planning', (route) => {
    if (!holdNext) return route.fulfill({ json: createDependencySnapshot() })
    holdNext = false
    held.push(route)
    return undefined
  })
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()

  holdNext = true
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => held.length).toBe(1)

  // The read for the change starts after it and succeeds.
  await confirmBuildEndChange(page)
  await expect(page.getByTestId('plan-dependencies-updating')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()

  // The read on focus fails only now. It started first, so the dependencies stay.
  const [focusRead] = held
  if (!focusRead) throw new Error('The read on focus was not held.')
  const failed = page.waitForEvent('requestfinished', (request) => request === focusRead.request())
  await focusRead.fulfill({ status: 500, json: { error: 'InternalError' } })
  await failed
  await page.evaluate(() => new Promise<void>((resolve) => { setTimeout(resolve, 100) }))
  await expect(page.getByTestId('plan-dependencies-error')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()
})

test('Issue #866: a read on focus that starts while a change waits for its lines keeps its newer graph', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  await mockScheduleChanges(page)
  // Once someone else removes the dependency, the graph is read without it.
  let removed = false
  await page.route((url) => url.pathname === '/api/planning', (route) => {
    const snapshot = createDependencySnapshot()
    return route.fulfill({ json: removed ? { ...snapshot, revision: 2, workItemDependencies: [] } : snapshot })
  })
  let holdLines = false
  const heldLines: Route[] = []
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    if (!holdLines) return route.fallback()
    heldLines.push(route)
    return undefined
  })
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toBeVisible()

  // The change's graph read answers with the dependency, while its lines are held.
  holdLines = true
  const graphRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/planning')
  await confirmBuildEndChange(page, false)
  await graphRead
  await expect.poll(() => heldLines.length).toBeGreaterThan(0)

  // A read on focus starts after it and reads the graph without the dependency.
  removed = true
  const focusRead = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/planning')
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await focusRead

  holdLines = false
  await Promise.all(heldLines.map((route) => route.fallback()))
  await expect(page.getByTestId('plan-dependencies-updating')).toHaveCount(0)
  // The older graph of the change is not written over the newer one.
  await page.evaluate(() => new Promise<void>((resolve) => { setTimeout(resolve, 100) }))
  await expect(page.getByTestId('plan-dependency-arrow-design-before-build')).toHaveCount(0)
  await expect(page.getByTestId('plan-dependencies').getByTestId('work-item-dependency-design-before-build')).toHaveCount(0)
})

test('Issue #866: moves a bar and its end from the keyboard, and cancels a change', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  await page.goto('/teams/core-team/tasks')

  const bar = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' }).getByTestId('plan-bar-planned')
  await bar.focus()
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Shift+ArrowRight')
  // The dates of the line follow the change before it is reviewed.
  await expect(page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' }).getByTestId('plan-row-open')).toContainText('12/7–12/20')
  await page.keyboard.press('Enter')
  await expect.poll(() => changes.previews.at(-1)?.operation).toEqual({ type: 'resize', endDate: '2026-12-20' })
  // The review takes the focus, and gives it back to the bar when it closes.
  await expect(page.getByTestId('plan-schedule-preview')).toBeFocused()
  // Paper waits for the review, so the proposed dates never print beside the saved plan.
  await expect(page.getByTestId('plan-print-a4')).toBeDisabled()
  await expect(page.getByTestId('plan-print-waiting')).toBeVisible()
  // Confirm turns on once the preview arrives; wait for it so the Tab order is settled.
  await expect(page.getByTestId('plan-schedule-confirm')).toBeEnabled()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('plan-schedule-cancel')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  await expect(bar).toBeFocused()
  await expect(page.getByTestId('plan-print-a4')).toBeEnabled()
  await expect(page.getByTestId('plan-print-waiting')).toHaveCount(0)
  expect(changes.confirms).toHaveLength(0)

  // A deadline has a single date, so Shift with the arrows moves it instead of resizing it.
  const roadmap = page.getByTestId('plan-row').filter({ hasText: 'Update the roadmap' }).getByTestId('plan-bar-planned')
  await roadmap.focus()
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press('Enter')
  await expect.poll(() => changes.previews.at(-1)?.operation).toEqual({ type: 'move', targetDate: '2026-12-21' })
})

test('Issue #866: after a saved change, another scope read before it reads its lines again', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  await mockScheduleChanges(page)
  await page.goto('/teams/core-team/tasks')
  await page.getByTestId('plan-scope-mine').click()
  await expect.poll(() => listQueries.filter((query) => query.get('involvement') === 'mine').length).toBe(1)
  await page.getByTestId('plan-scope-team').click()

  await page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' }).getByTestId('plan-bar-planned').focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  const preview = page.getByTestId('plan-schedule-preview')
  await preview.getByTestId('plan-schedule-confirm').click()
  await expect(preview).toHaveCount(0)

  // My tasks were read before the change, so they are read again when shown, and their lines
  // from before the change do not show while that read is on its way.
  const heldReads: Route[] = []
  await page.route(/\/api\/work-items(?:\?.*)?$/u, (route) => {
    if (new URL(route.request().url()).searchParams.get('involvement') !== 'mine') return route.fallback()
    heldReads.push(route)
    return undefined
  })
  await page.getByTestId('plan-scope-mine').click()
  await expect.poll(() => heldReads.length).toBeGreaterThan(0)
  await expect(page.getByTestId('plan-row')).toHaveCount(0)
  for (const read of heldReads.splice(0)) await read.fallback()
  await page.unroute(/\/api\/work-items(?:\?.*)?$/u)
  await expect.poll(() => listQueries.filter((query) => query.get('involvement') === 'mine').length).toBe(2)
  await expect(page.getByTestId('plan-row')).toHaveCount(2)
})

test('Issue #866: a scope opened while a change is saved shows its lines only once read after it', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  await mockScheduleChanges(page)
  const heldConfirms: Route[] = []
  await page.route(/\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/confirm$/, (route) => {
    heldConfirms.push(route)
  })
  await page.goto('/teams/core-team/tasks')

  await page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' }).getByTestId('plan-bar-planned').focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await page.getByTestId('plan-schedule-preview').getByTestId('plan-schedule-confirm').click()
  await expect.poll(() => heldConfirms.length).toBe(1)

  // The scope changes while the change is on its way, and its lines are read before the change.
  await page.getByTestId('plan-scope-mine').click()
  /**
   * Counts the Workspace list requests made for my tasks.
   *
   * @returns The number of those requests so far.
   */
  const mine = () => listQueries.filter((query) => query.get('involvement') === 'mine').length
  await expect.poll(mine).toBe(1)
  await expect(page.getByTestId('plan-row')).toHaveCount(2)

  // The reads after the change are held.
  const heldReads: Route[] = []
  await page.route(/\/api\/work-items(?:\?.*)?$/u, (route) => {
    if (new URL(route.request().url()).searchParams.get('involvement') !== 'mine') return route.fallback()
    heldReads.push(route)
    return undefined
  })
  const [confirm] = heldConfirms
  if (!confirm) throw new Error('The change was not sent.')
  await confirm.fallback()
  await expect.poll(() => heldReads.length).toBeGreaterThan(0)
  // The lines read before the change do not stay on the plan beside the saved change.
  await expect(page.getByTestId('plan-row')).toHaveCount(0)

  for (const read of heldReads.splice(0)) await read.fallback()
  await page.unroute(/\/api\/work-items(?:\?.*)?$/u)
  await expect(page.getByTestId('plan-row')).toHaveCount(2)

  // The Team the change was saved from was left before the plan was read again, so going back to
  // it shows no lines until they are read after the change either.
  const heldTeamReads: Route[] = []
  await page.route(/\/api\/work-items(?:\?.*)?$/u, (route) => {
    if (new URL(route.request().url()).searchParams.get('teamId') !== 'core-team') return route.fallback()
    heldTeamReads.push(route)
    return undefined
  })
  await page.getByTestId('plan-scope-team').click()
  await expect.poll(() => heldTeamReads.length).toBeGreaterThan(0)
  await expect(page.getByTestId('plan-row')).toHaveCount(0)
  for (const read of heldTeamReads.splice(0)) await read.fallback()
  await page.unroute(/\/api\/work-items(?:\?.*)?$/u)
  await expect(page.getByTestId('plan-row')).not.toHaveCount(0)
})

test('Issue #866: asks to start over when the dates changed after the preview', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  await page.route(/\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/confirm$/, (route) => {
    changes.confirms.push(route.request().postDataJSON())
    return route.fulfill({ status: 409, json: { code: 'WorkItemSchedulePreviewStale', message: 'The preview is stale.' } })
  })
  await page.goto('/teams/core-team/tasks')

  await page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' }).getByTestId('plan-bar-planned').focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  const preview = page.getByTestId('plan-schedule-preview')
  await preview.getByTestId('plan-schedule-confirm').click()
  await expect(preview.getByTestId('plan-schedule-preview-stale')).toBeVisible()
  await expect(preview.getByTestId('plan-schedule-confirm')).toBeDisabled()
  expect(changes.confirms).toHaveLength(1)
  await preview.getByTestId('plan-schedule-cancel').click()
  await expect(preview).toHaveCount(0)
})

test('Issue #866: shows the plan on a month calendar and moves a card to another day', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = structuredClone(workItems)
  const listQueries = await mockWorkspace(page, served)
  const changes = await mockScheduleChanges(page, served)
  await page.route(/\/api\/workspace\/calendar-settings$/, (route) => route.fulfill({
    json: {
      fiscalYearStartMonth: 4,
      weekStartDay: 0,
      workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      holidays: [],
      publicHolidays: 'japan',
      timeZone: 'Asia/Tokyo',
    },
  }))
  await page.goto('/teams/core-team/tasks')

  await page.getByTestId('plan-layout-calendar').click()
  await expect(page).toHaveURL('/teams/core-team/tasks?layout=calendar')
  const calendar = page.getByTestId('plan-calendar')
  await expect(calendar.getByTestId('plan-calendar-month')).toHaveText('2026年12月')
  /**
   * Finds one day cell of the calendar.
   *
   * @param date - Day as `YYYY-MM-DD`.
   * @returns The cell of that day.
   */
  const day = (date: string) => calendar.locator(`[data-testid="plan-calendar-day"][data-date="${date}"]`)
  // The Workspace week starts on Sunday, and December 2026 starts on a Tuesday.
  await expect(calendar.getByTestId('plan-calendar-days').locator('li').nth(2)).toHaveAttribute('data-date', '2026-12-01')
  await expect(page.getByTestId('plan-calendar-settings-error')).toHaveCount(0)
  await expect(day('2026-12-07').getByTestId('plan-calendar-card')).toHaveText('Build the plan screen')
  await expect(day('2026-12-22').getByTestId('plan-calendar-card')).toHaveText('Update the roadmap')

  await day('2026-12-07').getByTestId('plan-calendar-card').dragTo(day('2026-12-10'))
  await expect.poll(() => changes.previews.at(-1)?.operation).toEqual({ type: 'move', targetDate: '2026-12-10' })
  const preview = page.getByTestId('plan-schedule-preview')
  await expect(preview.getByTestId('plan-schedule-preview-direct')).toContainText('Build the plan screen: 12/7–12/18 → 12/10–12/21')
  const queriesBefore = listQueries.length
  await preview.getByTestId('plan-schedule-confirm').click()
  await expect(preview).toHaveCount(0)
  expect(changes.confirms).toHaveLength(1)
  await expect.poll(() => listQueries.length).toBeGreaterThan(queriesBefore)

  // From the keyboard a card moves a day with left and right and a week with up and down.
  const roadmap = day('2026-12-22').getByTestId('plan-calendar-card')
  await roadmap.focus()
  await page.keyboard.press('ArrowUp')
  await expect(day('2026-12-15').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(day('2026-12-22').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  await expect.poll(() => changes.previews.at(-1)?.operation).toEqual({ type: 'move', targetDate: '2026-12-14' })
  await expect(page.getByTestId('plan-schedule-preview')).toBeFocused()
  await page.getByTestId('plan-schedule-cancel').click()
  await expect(day('2026-12-22').getByTestId('plan-calendar-card')).toBeFocused()

  // A card moved into another month takes the calendar with it, and Esc brings both back.
  const design = day('2026-12-01').getByTestId('plan-calendar-card')
  await design.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(calendar.getByTestId('plan-calendar-month')).toHaveText('2026年11月')
  await expect(day('2026-11-30').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(calendar.getByTestId('plan-calendar-month')).toHaveText('2026年12月')
  await expect(day('2026-12-01').getByTestId('plan-calendar-card')).toHaveText('Design the plan screen')
  await expect(day('2026-12-01').getByTestId('plan-calendar-card')).toBeFocused()

  // Cancelling the review of a move into another month brings the card's month back too.
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('plan-schedule-preview')).toBeFocused()
  await page.getByTestId('plan-schedule-cancel').click()
  await expect(calendar.getByTestId('plan-calendar-month')).toHaveText('2026年12月')
  await expect(day('2026-12-01').getByTestId('plan-calendar-card')).toBeFocused()

  // After a confirmed keyboard move the card keeps the focus once the plan is read again.
  const confirmsBefore = changes.confirms.length
  const queriesBeforeKeyboard = listQueries.length
  await day('2026-12-22').getByTestId('plan-calendar-card').focus()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  await page.getByTestId('plan-schedule-confirm').click()
  await expect.poll(() => changes.confirms.length).toBe(confirmsBefore + 1)
  await expect.poll(() => listQueries.length).toBeGreaterThan(queriesBeforeKeyboard)
  await expect(day('2026-12-21').getByTestId('plan-calendar-card')).toHaveText('Update the roadmap')
  // A deadline moved stays a deadline.
  expect(served.find((workItem) => workItem.id === 'roadmap')?.schedule).toMatchObject({ mode: 'due-date', dueDate: '2026-12-21' })
  await expect(day('2026-12-21').getByTestId('plan-calendar-card')).toBeFocused()

  await calendar.getByTestId('plan-calendar-next').click()
  await expect(calendar.getByTestId('plan-calendar-month')).toHaveText('2027年1月')
  await expect(calendar.getByTestId('plan-calendar-card')).toHaveCount(0)
  await calendar.getByTestId('plan-calendar-today').click()
  await expect(calendar.getByTestId('plan-calendar-month')).toHaveText('2026年12月')
})

test('Issue #866: lists only the days that hold tasks on the calendar at phone width', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-07T10:00:00+09:00'))
  await page.setViewportSize({ width: 390, height: 844 })
  await mockWorkspace(page)
  await page.route(/\/api\/workspace\/calendar-settings$/, (route) => route.fulfill({ status: 500, json: { message: 'Unavailable' } }))
  await page.goto('/teams/core-team/tasks?layout=calendar')
  // Without the Workspace week start the calendar starts weeks on Monday and says so.
  await expect(page.getByTestId('plan-calendar-settings-error')).toBeVisible()

  const calendar = page.getByTestId('plan-calendar')
  await expect(calendar.getByTestId('plan-calendar-card')).toHaveCount(3)
  const visibleDays = calendar.locator('[data-testid="plan-calendar-day"]:visible')
  await expect(visibleDays).toHaveCount(3)
  await expect(visibleDays.first()).toContainText('12/1 火')
  // Today's mark grows to hold the longer phone label instead of letting it spill over the cards.
  const todayLabel = calendar.locator('[data-testid="plan-calendar-day"][data-date="2026-12-07"]').getByTestId('plan-calendar-day-label')
  await expect(todayLabel).toContainText('12/7 月')
  expect(await todayLabel.evaluate((label) => label.scrollWidth <= label.clientWidth)).toBe(true)
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(390)
})

test('Issue #866: Esc drops a drag in progress, and a refused preview says the change is not allowed', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  await page.goto('/teams/core-team/tasks')
  // Measure once the WBS, baselines and pending changes are read, so the lines no longer move.
  await expect(page.getByTestId('plan-output')).toBeVisible()

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  await bar.scrollIntoViewIfNeeded()
  const track = await build.getByTestId('plan-track').boundingBox()
  const barBox = await bar.boundingBox()
  if (!track || !barBox) throw new Error('The bar is not drawn.')
  const threeDays = (track.width * 3) / 36
  await page.mouse.move(barBox.x + barBox.width / 3, barBox.y + barBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays, barBox.y + barBox.height / 2, { steps: 5 })
  await expect(build.getByTestId('plan-row-open')).toContainText('12/10–')
  await page.keyboard.press('Escape')
  await expect(build.getByTestId('plan-row-open')).toContainText('12/7–12/18')
  await page.mouse.up()
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  expect(changes.previews).toHaveLength(0)

  await page.route(/\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/preview$/, (route) =>
    route.fulfill({ status: 403, json: { code: 'ProjectAccessDenied', message: 'Denied.' } }))
  await bar.focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('plan-schedule-preview-forbidden')).toBeVisible()
  await expect(page.getByTestId('plan-schedule-confirm')).toBeDisabled()
})

test('Issue #866: keeps the timeline scale while a bar is dragged and a wider baseline arrives', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  let releaseBaseline: () => void = () => undefined
  const baselineHeld = new Promise<void>((resolve) => {
    releaseBaseline = resolve
  })
  await page.route('**/api/teams/*/projects/*/schedule-baseline', async (route) => {
    const [, , , teamId = '', , projectId = ''] = new URL(route.request().url()).pathname.split('/')
    await baselineHeld
    return route.fulfill({ json: {
      teamId,
      projectId,
      // A baseline a month earlier widens the plan's timeline once it is read.
      baseline: projectId === 'refero'
        ? { revision: 1, capturedAt: '2026-10-30T00:00:00.000Z', entries: [{ workItemId: 'build', startDate: '2026-11-02', endDate: '2026-11-13' }] }
        : null,
    } })
  })
  await page.goto('/teams/core-team/tasks')

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  const track = await build.getByTestId('plan-track').boundingBox()
  const barBox = await bar.boundingBox()
  if (!track || !barBox) throw new Error('The bar is not drawn.')
  const threeDays = (track.width * 3) / 36
  const y = barBox.y + barBox.height / 2
  await page.mouse.move(barBox.x + barBox.width / 3, y)
  await page.mouse.down()
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays, y, { steps: 5 })
  const draggedX = (await bar.boundingBox())?.x ?? 0

  releaseBaseline()
  await expect(build.getByTestId('plan-bar-baseline')).toHaveCount(1)
  // The bar stays under the pointer: the timeline did not take the wider range mid-drag.
  expect(Math.abs(((await bar.boundingBox())?.x ?? 0) - draggedX)).toBeLessThan(2)
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays + 1, y)
  await page.mouse.up()
  await expect.poll(() => changes.previews.at(-1)?.operation).toEqual({ type: 'move', targetDate: '2026-12-10' })

  // Once the change is dropped the timeline takes the wider range.
  await page.getByTestId('plan-schedule-cancel').click()
  await expect.poll(async () => (await bar.boundingBox())?.x ?? 0).toBeGreaterThan(draggedX + 10)
})

test('Issue #866: gives a card with no dates a date and clears dates from the keyboard on the calendar', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const loose = createWorkItem({ id: 'loose', key: 'CORE-4', teamId: 'core-team', assignedProjectId: 'refero', title: 'Write the release notes', schedule: createDefaultUnscheduledWorkItemSchedule() })
  const served = [...structuredClone(workItems), loose]
  await mockWorkspace(page, served)
  const changes = await mockScheduleChanges(page, served)
  await page.route(/\/api\/workspace\/calendar-settings$/, (route) => route.fulfill({ status: 500, json: { message: 'Unavailable' } }))
  await page.goto('/teams/core-team/tasks?layout=calendar')

  const calendar = page.getByTestId('plan-calendar')
  /**
   * Finds one day cell of the calendar.
   *
   * @param date - Day as `YYYY-MM-DD`.
   * @returns The cell of that day.
   */
  const day = (date: string) => calendar.locator(`[data-testid="plan-calendar-day"][data-date="${date}"]`)
  const card = calendar.getByTestId('plan-calendar-unscheduled').getByTestId('plan-calendar-card')
  await expect(card).toHaveText('Write the release notes')
  await expect(card).toHaveAccessibleName(/日付なし。矢印キーで日付を置いて/u)
  await card.focus()
  // The first arrow places the card on today; the next ones move it.
  await page.keyboard.press('ArrowRight')
  await expect(day('2026-12-03').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(day('2026-12-04').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => changes.previews.at(-1)?.operation).toMatchObject({ type: 'replace', schedule: { mode: 'due-date', dueDate: '2026-12-04' } })
  await expect(page.getByTestId('plan-schedule-confirm')).toBeEnabled()
  await page.getByTestId('plan-schedule-cancel').click()
  await expect(calendar.getByTestId('plan-calendar-unscheduled').getByTestId('plan-calendar-card')).toBeFocused()

  // A card with no dates moved into another month brings the month it started from back when the
  // move is dropped, from Esc or from the review.
  const month = calendar.getByTestId('plan-calendar-month')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowUp')
  await expect(month).toHaveText('2026年11月')
  await expect(day('2026-11-26').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(month).toHaveText('2026年12月')
  await expect(calendar.getByTestId('plan-calendar-unscheduled').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowUp')
  await expect(month).toHaveText('2026年11月')
  await page.keyboard.press('Enter')
  await expect.poll(() => changes.previews.at(-1)?.operation).toMatchObject({ type: 'replace', schedule: { mode: 'due-date', dueDate: '2026-11-26' } })
  await page.getByTestId('plan-schedule-cancel').click()
  await expect(month).toHaveText('2026年12月')
  await expect(calendar.getByTestId('plan-calendar-unscheduled').getByTestId('plan-calendar-card')).toBeFocused()

  // A move that was not reviewed is dropped when the scope changes with the card still focused, as
  // going back in history does, even when the other scope was read before and shows the same version
  // of the Work Item.
  await page.getByTestId('plan-scope-mine').click()
  await expect(calendar.getByTestId('plan-calendar-card')).toHaveCount(2)
  await page.getByTestId('plan-scope-team').click()
  await expect(calendar.getByTestId('plan-calendar-card')).toHaveCount(4)
  await day('2026-12-22').getByTestId('plan-calendar-card').focus()
  await page.keyboard.press('ArrowRight')
  await expect(day('2026-12-23').getByTestId('plan-calendar-card')).toBeFocused()
  await page.goBack()
  await expect(page).toHaveURL(/scope=mine/u)
  await expect(day('2026-12-22').getByTestId('plan-calendar-card')).toHaveText('Update the roadmap')
  await expect(day('2026-12-23').getByTestId('plan-calendar-card')).toHaveCount(0)
  await page.goForward()
  await expect(calendar.getByTestId('plan-calendar-card')).toHaveCount(4)

  await day('2026-12-22').getByTestId('plan-calendar-card').focus()
  await page.keyboard.press('Delete')
  await expect.poll(() => changes.previews.at(-1)?.operation).toMatchObject({ type: 'replace', schedule: { mode: 'unscheduled' } })
})

test('Issue #866: drops a bar change when a reload brings another version of the Work Item', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  let reads = 0
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    reads += 1
    // From the second read on, someone else has moved the build to start a week later.
    const served = reads === 1
      ? workItems
      : workItems.map((workItem) => workItem.id === 'build' ? { ...workItem, revision: workItem.revision + 1, schedule: range('2026-12-14', '2026-12-25') } : workItem)
    return route.fulfill({ json: { workItems: served } })
  })
  await page.goto('/teams/core-team/tasks')

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  await bar.focus()
  await page.keyboard.press('ArrowRight')
  await expect(bar).toHaveClass(/ring-2/u)

  await page.getByTestId('plan-project-records-unavailable').getByRole('button').click()
  await expect(build).toContainText('12/14')
  // The change was made against the old dates, so it is not moved onto the new ones.
  await expect(bar).not.toHaveClass(/ring-2/u)
  await bar.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  expect(changes.previews).toHaveLength(0)
})

test('Issue #866: drops a calendar move when a reload brings another version of the Work Item', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  let reads = 0
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    reads += 1
    // From the second read on, someone else has moved the roadmap a week later.
    const served = reads === 1
      ? workItems
      : workItems.map((workItem) => workItem.id === 'roadmap' ? { ...workItem, revision: workItem.revision + 1, schedule: createDefaultDueDateWorkItemSchedule('2026-12-29') } : workItem)
    return route.fulfill({ json: { workItems: served } })
  })
  await page.goto('/teams/core-team/tasks?layout=calendar')

  const calendar = page.getByTestId('plan-calendar')
  const month = calendar.getByTestId('plan-calendar-month')
  const card = calendar.getByTestId('plan-calendar-card').filter({ hasText: 'Update the roadmap' })
  await expect(card).toBeVisible()
  await card.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(month).toHaveText('2027年1月')
  await expect(calendar.locator('[data-date="2027-01-05"]').getByTestId('plan-calendar-card')).toBeFocused()

  // The plan is read again without the card losing focus, as when the window regains focus.
  const readsBefore = reads
  // Past the ten seconds a read is reused, regaining focus reads the plan again.
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => reads).toBeGreaterThan(readsBefore)
  // The move was made against the old date, so it is dropped and the month it began in comes back.
  await expect(month).toHaveText('2026年12月')
  // The card keeps the focus on its new day, once its month is drawn again.
  await expect(calendar.locator('[data-date="2026-12-29"]').getByTestId('plan-calendar-card')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  expect(changes.previews).toHaveLength(0)
})

test('Issue #866: selects lines and changes their priority together after a preview', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = structuredClone(workItems)
  const listQueries = await mockWorkspace(page, served)
  const requests: { path: string; body: unknown }[] = []
  /**
   * Lists the Work Items a bulk request names.
   *
   * @param body - Bulk request body.
   * @returns Team, Work Item, and revision of each target.
   */
  const readItems = (body: unknown) => {
    if (typeof body !== 'object' || body === null || !('items' in body) || !Array.isArray(body.items)) throw new Error('Bulk request has no items.')
    return body.items.map((item: unknown) => {
      if (typeof item !== 'object' || item === null || !('workItemId' in item) || !('expectedRevision' in item)) throw new Error('Bulk item is incomplete.')
      return { expectedRevision: item.expectedRevision, teamId: 'core-team', workItemId: item.workItemId }
    })
  }
  await page.route(/\/api\/bulk-operations\/preview$/u, (route) => {
    const body: unknown = route.request().postDataJSON()
    requests.push({ path: 'preview', body })
    return route.fulfill({
      json: {
        action: { type: 'edit', patch: { priority: 'high' } },
        canApply: true,
        items: readItems(body).map((item) => ({ ...item, retryable: false, status: 'ready', undoable: false })),
        operationToken: 'preview-1',
      },
    })
  })
  await page.route(/\/api\/bulk-operations$/u, (route) => {
    const body: unknown = route.request().postDataJSON()
    requests.push({ path: 'apply', body })
    const items = readItems(body)
    for (const item of items) {
      const target = served.find((workItem) => workItem.id === item.workItemId)
      if (target) Object.assign(target, { priority: 'high', revision: target.revision + 1 })
    }
    return route.fulfill({
      json: {
        action: { type: 'edit', patch: { priority: 'high' } },
        actorMemberKey: 'demo@example.com',
        createdAt: '2026-12-03T01:00:00.000Z',
        id: 'bulk-operation-1',
        items: items.map((item) => ({ ...item, resultingRevision: item.expectedRevision + 1, retryable: false, status: 'succeeded', undoable: true })),
        revision: 1,
        schemaVersion: AUTOMATION_SCHEMA_VERSION,
        status: 'succeeded',
        updatedAt: '2026-12-03T01:00:01.000Z',
        workspaceId: 'workspace-demo',
      },
    })
  })
  let archivedReads = 0
  await page.route((url) => url.pathname === '/api/teams/core-team/issues', (route) => {
    archivedReads += 1
    return route.fulfill({ json: { issues: [] } })
  })
  await page.goto('/teams/core-team/tasks')

  const rows = page.getByTestId('plan-rows').locator('li')
  await expect(rows).toHaveCount(3)
  await page.getByTestId('archived-work-items').getByText('アーカイブ済み Work Item', { exact: true }).click()
  await expect.poll(() => archivedReads).toBeGreaterThan(0)
  const toolbar = page.getByTestId('bulk-operation-toolbar')
  await expect(toolbar).toContainText('一括操作するタスクを選択してください。')
  await rows.filter({ hasText: 'Design the plan screen' }).getByTestId('plan-row-select').check()
  await rows.filter({ hasText: 'Build the plan screen' }).getByTestId('plan-row-select').check()
  await expect(page.getByTestId('bulk-selected-count')).toHaveText('2件を選択中')
  // Someone else changes a selected line and the plan is read again: the selection keeps the
  // revision it was made at, so the server can report the conflict.
  const design = served.find((workItem) => workItem.id === 'design')
  const selectedRevision = design?.revision
  if (design) design.revision += 5
  const beforeReload = listQueries.length
  await page.getByTestId('plan-project-records-unavailable').getByRole('button').click()
  await expect.poll(() => listQueries.length).toBeGreaterThan(beforeReload)

  await toolbar.getByRole('combobox', { name: '変更する項目' }).selectOption('priority')
  await toolbar.getByRole('combobox', { name: '変更後の値' }).selectOption('high')
  await toolbar.getByRole('button', { name: '変更内容を確認', exact: true }).click()
  const preview = page.getByRole('region', { name: '一括操作の事前確認' })
  await expect(preview).toBeVisible()
  expect(requests.at(-1)).toMatchObject({ path: 'preview', body: { action: { type: 'edit', patch: { priority: 'high' } } } })
  expect(readItems(requests.at(-1)?.body).map((item) => item.workItemId).sort()).toEqual(['build', 'design'])
  expect(readItems(requests.at(-1)?.body).find((item) => item.workItemId === 'design')?.expectedRevision).toBe(selectedRevision)

  const reads = listQueries.length
  const archivedReadsBeforeApply = archivedReads
  await preview.getByRole('button', { name: '適用', exact: true }).click()
  await expect(page.getByRole('region', { name: '一括操作の実行結果' })).toBeVisible()
  expect(requests.at(-1)?.path).toBe('apply')
  // The plan is read again, and the lines the change reached are no longer selected. A bulk
  // change can archive lines too, so the archived list under the plan is read again as well.
  await expect.poll(() => listQueries.length).toBeGreaterThan(reads)
  await expect.poll(() => archivedReads).toBeGreaterThan(archivedReadsBeforeApply)
  await expect(page.getByTestId('plan-row-select').first()).not.toBeChecked()
  await expect(page.getByTestId('plan-row-select').nth(1)).not.toBeChecked()
  // The result and its undo survive a trip to the calendar.
  await page.getByTestId('plan-layout-calendar').click()
  await expect(page.getByTestId('bulk-operation-toolbar')).toBeHidden()
  await page.getByTestId('plan-layout-timeline').click()
  await expect(page.getByRole('region', { name: '一括操作の実行結果' })).toBeVisible()

  // The calendar has no checkboxes, and switching the scope clears the selection.
  await rows.filter({ hasText: 'Update the roadmap' }).getByTestId('plan-row-select').check()
  await page.getByTestId('plan-scope-mine').click()
  await expect(rows).toHaveCount(2)
  await expect(page.getByTestId('bulk-selected-count')).toHaveText('0件を選択中')
  await page.getByTestId('plan-layout-calendar').click()
  await expect(page.getByTestId('plan-row-select')).toHaveCount(0)
  await expect(page.getByTestId('bulk-operation-toolbar')).toBeHidden()
})

test('Issue #866: lists the Team\'s archived Work Items under the plan and restores one', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = structuredClone(workItems)
  const listQueries = await mockWorkspace(page, served)
  const [source] = served
  if (!source) throw new Error('Expected a Work Item fixture.')
  // The views grant the Team itself, so the archived Work Item is one in no Project.
  const unassigned = structuredClone(source)
  delete unassigned.assignedProjectId
  let archived: CanonicalWorkItem | undefined = { ...unassigned, id: 'old-research', title: 'Old research', archivedAt: '2026-12-01T00:00:00.000Z' }
  const archiveActions: unknown[] = []
  await page.route((url) => url.pathname === '/api/teams/core-team/issues', (route) => route.fulfill({
    json: { issues: archived ? [archived] : [] },
  }))
  await page.route(/\/api\/bulk-operations\/preview$/u, (route) => {
    const body: unknown = route.request().postDataJSON()
    if (typeof body === 'object' && body !== null && 'action' in body) archiveActions.push(body.action)
    return route.fulfill({ json: {
      action: { type: 'archive', archived: false },
      canApply: true,
      items: [{ expectedRevision: source.revision, retryable: false, status: 'ready', teamId: 'core-team', undoable: false, workItemId: 'old-research' }],
      operationToken: 'restore-preview',
    } })
  })
  await page.route(/\/api\/bulk-operations$/u, (route) => {
    archived = undefined
    return route.fulfill({ json: {
      action: { type: 'archive', archived: false },
      actorMemberKey: 'demo@example.com',
      createdAt: '2026-12-03T01:00:00.000Z',
      id: 'restore-operation',
      items: [{ expectedRevision: source.revision, resultingRevision: source.revision + 1, retryable: false, status: 'succeeded', teamId: 'core-team', undoable: false, workItemId: 'old-research' }],
      revision: 1,
      schemaVersion: AUTOMATION_SCHEMA_VERSION,
      status: 'succeeded',
      updatedAt: '2026-12-03T01:00:01.000Z',
      workspaceId: 'workspace-demo',
    } })
  })
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-rows').locator('li')).toHaveCount(3)

  // Archived Work Items leave the plan, so the Team's are listed under it.
  const panel = page.getByTestId('archived-work-items')
  await panel.getByText('アーカイブ済み Work Item', { exact: true }).click()
  const item = panel.getByTestId('archived-work-item-old-research')
  await expect(item).toContainText('Old research')
  const reads = listQueries.length
  await item.getByRole('button', { name: /^復元/u }).click()
  await expect(item).toHaveCount(0)
  expect(archiveActions).toEqual([{ type: 'archive', archived: false }])
  // The restored Work Item comes back to the plan, so the plan is read again.
  await expect.poll(() => listQueries.length).toBeGreaterThan(reads)

  // Across Teams there is no single list to restore from.
  await page.getByTestId('plan-scope-mine').click()
  await expect(panel).toHaveCount(0)
})

test('Issue #866: moves a line in the Team WBS with Alt+Shift and the arrow keys', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  const moves: { workItemId: string; body: unknown }[] = []
  let answer: 'ok' | 'conflict' = 'ok'
  await page.route(/\/api\/teams\/core-team\/issues\/([^/]+)\/parent$/u, (route) => {
    const workItemId = /\/issues\/([^/]+)\/parent$/u.exec(new URL(route.request().url()).pathname)?.[1] ?? ''
    moves.push({ workItemId, body: route.request().postDataJSON() })
    if (answer === 'conflict') {
      return route.fulfill({ status: 409, json: { code: 'WorkItemRelationGraphConflict', message: 'The hierarchy changed.' } })
    }
    return route.fulfill({ json: { previousParentWorkItemId: 'design', parentWorkItemId: null, graphRevision: 2 } })
  })
  await page.goto('/teams/core-team/tasks')
  const rows = page.getByTestId('plan-rows').locator('li')
  await expect(rows).toHaveCount(3)
  await expect(page.getByTestId('plan-hierarchy-move-hint')).toBeVisible()
  const status = page.getByTestId('plan-hierarchy-move-status')

  // A top-level line has no level above it, so nothing is sent.
  await rows.filter({ hasText: 'Design the plan screen' }).getByTestId('plan-row-open').focus()
  await page.keyboard.press('Alt+Shift+ArrowLeft')
  await expect(status).toHaveText('最上位の Work Item は 1 つ上の階層に移せません。')
  expect(moves).toHaveLength(0)

  // The child moves up a level, against the revision the hierarchy was read at, and the plan is read again.
  const build = rows.filter({ hasText: 'Build the plan screen' }).getByTestId('plan-row-open')
  await build.focus()
  const reads = listQueries.length
  await page.keyboard.press('Alt+Shift+ArrowLeft')
  await expect(status).toHaveText('「Build the plan screen」を移動しました。')
  expect(moves).toEqual([{ workItemId: 'build', body: expect.objectContaining({ parentWorkItemId: null, expectedGraphRevision: 1 }) }])
  await expect.poll(() => listQueries.length).toBeGreaterThan(reads)
  // The next move waits until the plan is read again.
  await expect(status).not.toHaveAttribute('aria-busy', 'true')
  await expect(build).toBeFocused()

  // A hierarchy someone else changed is refused, not overwritten.
  answer = 'conflict'
  await page.keyboard.press('Alt+Shift+ArrowLeft')
  await expect(status).not.toHaveText('「Build the plan screen」を移動しました。')
  await expect(status).not.toHaveText('')
  expect(moves).toHaveLength(2)

  // Across Teams the lines follow the dates, so they cannot be moved in a WBS.
  await page.getByTestId('plan-scope-mine').click()
  await expect(page.getByTestId('plan-hierarchy-move-hint')).toHaveCount(0)
})

test('Issue #866: a Work Item moved in the WBS reads its detail again when it is opened next', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await page.route(/\/api\/teams\/core-team\/issues\/build\/parent$/u, (route) =>
    route.fulfill({ json: { previousParentWorkItemId: 'design', parentWorkItemId: null, graphRevision: 2 } }))
  // The Work Item page reads the Team's list and then the opened Work Item's detail.
  const coreTeamItems = workItems.filter((workItem) => workItem.teamId === 'core-team')
  await page.route((url) => url.pathname === '/api/teams/core-team/issues', (route) =>
    route.fulfill({ json: { teamId: 'core-team', issues: coreTeamItems } }))
  await page.route((url) => url.pathname === '/api/teams/core-team/issues/build', (route) =>
    route.fulfill({ json: { issue: coreTeamItems.find((workItem) => workItem.id === 'build'), activity: [] } }))
  const detailReads: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/teams/core-team/issues/build') detailReads.push(request.url())
  })
  await page.goto('/teams/core-team/tasks')
  const rows = page.getByTestId('plan-rows').locator('li')
  await expect(rows).toHaveCount(3)

  // The detail is read once when the Work Item opens, then the plan comes back.
  await rows.filter({ hasText: 'Build the plan screen' }).getByTestId('plan-row-open').click()
  await expect(page).toHaveURL(/issueId=build/u)
  await expect.poll(() => detailReads.length).toBeGreaterThan(0)
  await page.goBack()
  const build = rows.filter({ hasText: 'Build the plan screen' }).getByTestId('plan-row-open')
  await build.focus()
  await page.keyboard.press('Alt+Shift+ArrowLeft')
  await expect(page.getByTestId('plan-hierarchy-move-status')).toHaveText('「Build the plan screen」を移動しました。')

  // Opening it again reads the detail with its new parent instead of reusing the one from before.
  const readsBefore = detailReads.length
  await build.click()
  await expect(page).toHaveURL(/issueId=build/u)
  await expect.poll(() => detailReads.length).toBeGreaterThan(readsBefore)
})

test('Issue #866: a WBS move finished after leaving the plan still shows its new place on return', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  let moved = false
  await page.route('**/api/teams/*/work-item-hierarchy', (route) => route.fulfill({ json: {
    schemaVersion: 1,
    teamId: 'core-team',
    graphRevision: moved ? 2 : 1,
    nodes: moved
      ? [
          { workItemId: 'design', parentWorkItemId: null, depth: 0, wbsNumber: '1', hierarchyRank: 'a', childWorkItemIds: [] },
          { workItemId: 'build', parentWorkItemId: null, depth: 0, wbsNumber: '2', hierarchyRank: 'b', childWorkItemIds: [] },
          { workItemId: 'roadmap', parentWorkItemId: null, depth: 0, wbsNumber: '3', hierarchyRank: 'c', childWorkItemIds: [] },
        ]
      : [
          { workItemId: 'design', parentWorkItemId: null, depth: 0, wbsNumber: '1', hierarchyRank: 'a', childWorkItemIds: ['build'] },
          { workItemId: 'build', parentWorkItemId: 'design', depth: 1, wbsNumber: '1.1', hierarchyRank: 'a', childWorkItemIds: [] },
          { workItemId: 'roadmap', parentWorkItemId: null, depth: 0, wbsNumber: '2', hierarchyRank: 'b', childWorkItemIds: [] },
        ],
  } }))
  const answer = { release: () => {} }
  const held = new Promise<void>((resolve) => { answer.release = resolve })
  await page.route(/\/api\/teams\/core-team\/issues\/build\/parent$/u, async (route) => {
    await held
    moved = true
    await route.fulfill({ json: { previousParentWorkItemId: 'design', parentWorkItemId: null, graphRevision: 2 } })
  })
  const coreTeamItems = workItems.filter((workItem) => workItem.teamId === 'core-team')
  await page.route((url) => url.pathname === '/api/teams/core-team/issues', (route) =>
    route.fulfill({ json: { teamId: 'core-team', issues: coreTeamItems } }))
  await page.route((url) => /^\/api\/teams\/core-team\/issues\/[^/]+$/u.test(url.pathname), (route) =>
    route.fulfill({ json: coreTeamItems.find((workItem) => route.request().url().includes(`/issues/${workItem.id}`)) }))
  await page.goto('/teams/core-team/tasks')
  const rows = page.getByTestId('plan-rows').locator('li')
  const build = rows.filter({ hasText: 'Build the plan screen' })
  await expect(build).toContainText('1.1')

  // The move is sent, and the person opens another Work Item before its answer comes back.
  await build.getByTestId('plan-row-open').focus()
  await page.keyboard.press('Alt+Shift+ArrowLeft')
  await rows.filter({ hasText: 'Update the roadmap' }).getByTestId('plan-row-open').click()
  await expect(page).toHaveURL(/issueId=roadmap/u)
  answer.release()

  // Back on the plan, the WBS is the one saved by the move, not the one from before it.
  await page.waitForResponse((response) => response.url().endsWith('/work-item-hierarchy') && moved)
  await page.goBack()
  await expect(build.locator('span.font-mono').first()).toHaveText('2')
})

test('Issue #866: sends a bulk apply again when its answer was lost, whatever is selected now', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = structuredClone(workItems)
  await mockWorkspace(page, served)
  const applies: unknown[] = []
  const firstApply = { release: () => {} }
  const firstApplyHeld = new Promise<void>((resolve) => { firstApply.release = resolve })
  await page.route(/\/api\/bulk-operations\/preview$/u, (route) => route.fulfill({
    json: {
      action: { type: 'move', targetProjectId: 'refero' },
      canApply: true,
      items: [{ expectedRevision: 1, teamId: 'core-team', workItemId: 'roadmap', retryable: false, status: 'ready', undoable: false }],
      operationToken: 'preview-1',
    },
  }))
  await page.route(/\/api\/bulk-operations$/u, (route) => {
    applies.push(route.request().postDataJSON())
    const roadmap = served.find((workItem) => workItem.id === 'roadmap')
    if (roadmap && roadmap.assignedProjectId !== 'refero') Object.assign(roadmap, { assignedProjectId: 'refero', revision: roadmap.revision + 1 })
    // The server saves the move, but the first answer never reaches the browser.
    if (applies.length === 1) return firstApplyHeld.then(() => route.abort('connectionreset'))
    return route.fulfill({
      json: {
        action: { type: 'move', targetProjectId: 'refero' },
        actorMemberKey: 'demo@example.com',
        createdAt: '2026-12-03T01:00:00.000Z',
        id: 'bulk-operation-1',
        items: [{ expectedRevision: 1, teamId: 'core-team', workItemId: 'roadmap', resultingRevision: 2, retryable: false, status: 'succeeded', undoable: true }],
        revision: 1,
        schemaVersion: AUTOMATION_SCHEMA_VERSION,
        status: 'succeeded',
        updatedAt: '2026-12-03T01:00:01.000Z',
        workspaceId: 'workspace-demo',
      },
    })
  })
  await page.goto('/teams/core-team/tasks?scope=project&projectId=product-roadmap')

  await page.getByTestId('plan-row-select').check()
  const toolbar = page.getByTestId('bulk-operation-toolbar')
  await toolbar.getByRole('button', { name: '一括移動', exact: true }).click()
  await toolbar.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('refero')
  await toolbar.getByRole('button', { name: '変更内容を確認', exact: true }).click()
  const preview = page.getByRole('region', { name: '一括操作の事前確認' })
  await preview.getByRole('button', { name: '適用', exact: true }).click()
  await expect.poll(() => applies.length).toBe(1)
  // While the request is on its way, the controls that would replace it are disabled.
  await expect(toolbar.getByRole('combobox', { name: '移動先プロジェクト' })).toBeDisabled()
  // Closing would drop the request it may need to send again, so it waits for the answer.
  await expect(preview.getByRole('button', { name: '閉じる', exact: true })).toBeDisabled()
  // Opening another page while it is on its way asks first too. The dialog is dismissed as soon as
  // it opens, since the click does not settle while it is up.
  const leavingWhileSending = page.waitForEvent('dialog').then((dialog) => dialog.dismiss())
  await page.getByTestId('plan-row').first().click()
  await leavingWhileSending
  await expect(page).toHaveURL(/\/teams\/core-team\/tasks/)
  firstApply.release()

  // The selection no longer builds the same request, but the unconfirmed one can still be sent.
  await page.getByTestId('plan-row-select').uncheck()
  await expect(page.getByTestId('bulk-selected-count')).toHaveText('0件を選択中')
  // No new preview replaces the only copy of the unconfirmed request until it is sent or closed.
  await expect(page.getByTestId('bulk-unconfirmed-apply')).toBeVisible()
  await page.getByTestId('plan-row-select').check()
  await expect(toolbar.getByRole('button', { name: '変更内容を確認', exact: true })).toBeDisabled()
  // The controls that would replace the request stay disabled too.
  await expect(toolbar.getByRole('combobox', { name: '移動先プロジェクト' })).toBeDisabled()
  await expect(toolbar.getByRole('button', { name: '一括編集', exact: true })).toBeDisabled()
  await page.getByTestId('plan-row-select').uncheck()
  // Opening another page asks first, as the request would be lost; staying keeps it.
  const leaving = page.waitForEvent('dialog').then(async (dialog) => {
    const message = dialog.message()
    await dialog.dismiss()
    return message
  })
  await page.getByTestId('plan-row').first().click()
  expect(await leaving).toContain('適用結果をまだ確かめていません')
  await expect(page).toHaveURL(/\/teams\/core-team\/tasks/)
  // Closing would drop it too, so it asks first; staying keeps the request.
  const closing = page.waitForEvent('dialog').then(async (dialog) => {
    const message = dialog.message()
    await dialog.dismiss()
    return message
  })
  await preview.getByRole('button', { name: '閉じる', exact: true }).click()
  expect(await closing).toContain('保存されている場合があります')
  await expect(page.getByTestId('bulk-unconfirmed-apply')).toBeVisible()
  await preview.getByRole('button', { name: '適用', exact: true }).click()
  await expect(page.getByRole('region', { name: '一括操作の実行結果' })).toBeVisible()
  await expect(page.getByTestId('bulk-unconfirmed-apply')).toHaveCount(0)
  expect(applies).toHaveLength(2)
  expect(applies[1]).toEqual(applies[0])
})

test('Issue #866: keeps the plan tab and its unconfirmed bulk apply when a second Team starts owning the Project', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  const served = structuredClone(workItems)
  await mockWorkspace(page, served)
  await page.route(/\/api\/bulk-operations\/preview$/u, (route) => route.fulfill({
    json: {
      action: { type: 'move', targetProjectId: 'refero' },
      canApply: true,
      items: [{ expectedRevision: 1, teamId: 'core-team', workItemId: 'roadmap', retryable: false, status: 'ready', undoable: false }],
      operationToken: 'preview-1',
    },
  }))
  const applies: unknown[] = []
  const idempotencyKeys: (string | undefined)[] = []
  await page.route(/\/api\/bulk-operations$/u, (route) => {
    applies.push(route.request().postDataJSON())
    idempotencyKeys.push(route.request().headers()['idempotency-key'])
    // The server may have saved the move, but the first answer never reaches the browser.
    if (applies.length === 1) return route.abort('connectionreset')
    return route.fulfill({
      json: {
        action: { type: 'move', targetProjectId: 'refero' },
        actorMemberKey: 'demo@example.com',
        createdAt: '2026-12-03T01:00:00.000Z',
        id: 'bulk-operation-1',
        items: [{ expectedRevision: 1, teamId: 'core-team', workItemId: 'roadmap', resultingRevision: 2, retryable: false, status: 'succeeded', undoable: true }],
        revision: 1,
        schemaVersion: AUTOMATION_SCHEMA_VERSION,
        status: 'succeeded',
        updatedAt: '2026-12-03T01:00:01.000Z',
        workspaceId: 'workspace-demo',
      },
    })
  })
  await page.goto('/projects/product-roadmap/plan')
  await expect(page.getByTestId('plan')).toBeVisible()
  // The plan names the Team it shows, so the URL alone keeps opening this plan.
  await expect(page).toHaveURL('/projects/product-roadmap/plan?teamId=core-team')

  await page.getByTestId('plan-row-select').check()
  const toolbar = page.getByTestId('bulk-operation-toolbar')
  await toolbar.getByRole('button', { name: '一括移動', exact: true }).click()
  await toolbar.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('refero')
  await toolbar.getByRole('button', { name: '変更内容を確認', exact: true }).click()
  const preview = page.getByRole('region', { name: '一括操作の事前確認' })
  await preview.getByRole('button', { name: '適用', exact: true }).click()
  await expect(page.getByTestId('bulk-unconfirmed-apply')).toBeVisible()

  // A directory reload now finds a second owner, which alone would open the list for this URL.
  // It also lists a new core-team Project, which shows up as a move target once the reload is in use.
  const sharedDirectory = projectDirectoryFixtures.map((team) => {
    if (team.id === 'design-team') return { ...team, projects: [...team.projects, { id: 'product-roadmap', name: 'プロダクトロードマップ', tone: 'green' }] }
    if (team.id === 'core-team') return { ...team, projects: [...team.projects, { id: 'directory-marker', name: '再読み込み後のプロジェクト', tone: 'blue' }] }
    return team
  })
  let directoryReloads = 0
  await page.route('**/api/teams/projects**', (route) => {
    directoryReloads += 1
    return route.fulfill({ json: { teams: sharedDirectory } })
  })
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => directoryReloads).toBeGreaterThan(0)
  await expect(toolbar.getByRole('combobox', { name: '移動先プロジェクト' }).getByRole('option', { name: '再読み込み後のプロジェクト' })).toHaveCount(1)

  await expect(page).toHaveURL('/projects/product-roadmap/plan?teamId=core-team')
  await expect(page.getByTestId('plan')).toBeVisible()
  await expect(page.getByTestId('bulk-unconfirmed-apply')).toBeVisible()
  await expect(page.getByTestId('tasks-heading')).toHaveCount(0)
  // Opening the other owner's plan of this Project, or a URL that names no Team and so picks the
  // owner again, asks first, and staying keeps this plan.
  for (const [key, path] of [
    ['other-owner-plan', '/projects/product-roadmap/plan?teamId=design-team'],
    ['unnamed-owner-plan', '/projects/product-roadmap/plan'],
  ]) {
    const leaving = page.waitForEvent('dialog').then(async (dialog) => {
      const message = dialog.message()
      await dialog.dismiss()
      return message
    })
    await page.evaluate(({ entryKey, entryPath }) => {
      const currentState: unknown = window.history.state
      window.history.pushState({
        ...(typeof currentState === 'object' ? currentState : null),
        idx: (typeof currentState === 'object' && currentState !== null && 'idx' in currentState &&
          typeof currentState.idx === 'number' ? currentState.idx : 0) + 1,
        key: entryKey,
      }, '', entryPath)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }, { entryKey: key, entryPath: path })
    expect(await leaving).toContain('適用結果をまだ確かめていません')
    await expect(page).toHaveURL('/projects/product-roadmap/plan?teamId=core-team')
    await expect(page.getByTestId('bulk-unconfirmed-apply')).toBeVisible()
  }
  // The plan stays on the Team the apply was sent from, so the same request can still be sent,
  // and its result stays once it is known.
  await preview.getByRole('button', { name: '適用', exact: true }).click()
  await expect(page.getByRole('region', { name: '一括操作の実行結果' })).toBeVisible()
  expect(applies).toHaveLength(2)
  expect(applies[1]).toEqual(applies[0])
  expect(idempotencyKeys[0]).toBeTruthy()
  expect(idempotencyKeys[1]).toBe(idempotencyKeys[0])
})

test('Issue #866: keeps the bulk result and its undo when the change empties the plan or the scope changes', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = structuredClone(workItems)
  await mockWorkspace(page, served)
  const undone: string[] = []
  /**
   * Builds the operation the mocked bulk API returns for the roadmap move.
   *
   * @param status - Status of the operation and its item.
   * @returns A bulk operation record.
   */
  const operation = (status: 'succeeded' | 'undone') => ({
    action: { type: 'move', targetProjectId: 'refero' },
    actorMemberKey: 'demo@example.com',
    createdAt: '2026-12-03T01:00:00.000Z',
    id: 'bulk-operation-1',
    items: [{ expectedRevision: 1, teamId: 'core-team', workItemId: 'roadmap', resultingRevision: 2, retryable: false, status, undoable: status === 'succeeded' }],
    revision: status === 'succeeded' ? 1 : 2,
    schemaVersion: AUTOMATION_SCHEMA_VERSION,
    status,
    updatedAt: '2026-12-03T01:00:01.000Z',
    workspaceId: 'workspace-demo',
  })
  await page.route(/\/api\/bulk-operations\/preview$/u, (route) => route.fulfill({
    json: {
      action: { type: 'move', targetProjectId: 'refero' },
      canApply: true,
      items: [{ expectedRevision: 1, teamId: 'core-team', workItemId: 'roadmap', retryable: false, status: 'ready', undoable: false }],
      operationToken: 'preview-1',
    },
  }))
  await page.route(/\/api\/bulk-operations$/u, (route) => {
    const roadmap = served.find((workItem) => workItem.id === 'roadmap')
    if (roadmap) Object.assign(roadmap, { assignedProjectId: 'refero', revision: roadmap.revision + 1 })
    return route.fulfill({ json: operation('succeeded') })
  })
  await page.route(/\/api\/bulk-operations\/bulk-operation-1\/undo$/u, (route) => {
    undone.push('bulk-operation-1')
    return route.fulfill({ json: operation('undone') })
  })
  await page.goto('/teams/core-team/tasks?scope=project&projectId=product-roadmap')

  await expect(page.getByTestId('plan-row')).toHaveCount(1)
  await page.getByTestId('plan-row-select').check()
  const toolbar = page.getByTestId('bulk-operation-toolbar')
  await toolbar.getByRole('button', { name: '一括移動', exact: true }).click()
  await toolbar.getByRole('combobox', { name: '移動先プロジェクト' }).selectOption('refero')
  await toolbar.getByRole('button', { name: '変更内容を確認', exact: true }).click()
  await page.getByRole('region', { name: '一括操作の事前確認' }).getByRole('button', { name: '適用', exact: true }).click()

  // The moved Work Item leaves this Project's plan, but the result and its undo stay.
  await expect(page.getByTestId('plan-empty')).toBeVisible()
  const result = page.getByRole('region', { name: '一括操作の実行結果' })
  await expect(result).toBeVisible()
  // Switching to the user's own lines, which offer no Project to move to, keeps the result too.
  await page.getByTestId('plan-scope-mine').click()
  await expect(result).toBeVisible()
  await expect(toolbar.getByRole('button', { name: '一括移動', exact: true })).toHaveCount(0)
  // The move chosen before the switch gives way to editing once a line is selected again.
  await expect(page.getByTestId('plan-row')).not.toHaveCount(0)
  await page.getByTestId('plan-row-select').first().check()
  await expect(toolbar.getByRole('combobox', { name: '移動先プロジェクト' })).toHaveCount(0)
  await expect(toolbar.getByRole('button', { name: '一括編集', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await result.getByRole('button', { name: '成功分を取り消す' }).click()
  await expect.poll(() => undone).toEqual(['bulk-operation-1'])
})

test('Issue #866: filters the plan, saves the filters as a view, and opens the view again', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const views = await mockTaskViews(page)
  await page.goto('/teams/core-team/tasks')

  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(3)
  await page.getByTestId('plan-filter-assignee').selectOption('sato@example.com')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Build the plan screen')
  await expect(page.getByTestId('task-view-dirty-state')).toHaveText('一時的な変更あり')

  await page.getByRole('button', { name: '新しいビューとして保存' }).click()
  await page.getByLabel('View 名').fill('Sato の作業')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect.poll(() => views.created.length).toBe(1)
  expect(views.created[0]).toMatchObject({
    name: 'Sato の作業',
    definition: {
      surface: 'team',
      scope: { kind: 'team', teamId: 'core-team' },
      filters: { assigneeUserIds: ['sato@example.com'] },
      layout: { displayOptions: { showCompleted: false } },
    },
  })
  const toolbar = page.getByTestId('task-view-toolbar')
  await expect(toolbar.getByRole('button', { name: 'Sato の作業' })).toBeVisible()

  await page.getByTestId('plan-filter-clear').click()
  await expect(rows).toHaveCount(3)
  // Typed key by key, the space between words stays in the box and both words are searched.
  await page.getByTestId('plan-filter-keyword').pressSequentially('build plan')
  await expect(page.getByTestId('plan-filter-keyword')).toHaveValue('build plan')
  await expect(rows).toHaveCount(1)
  // A keyword also matches what the lists show, such as the priority name, as on the Project list.
  await page.getByTestId('plan-filter-keyword').fill('高')
  await expect(rows).toHaveCount(3)
  // On the Team scope it also matches the Project's name, as on the Team list.
  await page.getByTestId('plan-filter-keyword').fill('ロードマップ')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Update the roadmap')
  await page.getByTestId('plan-filter-keyword').fill('nothing matches this')
  await expect(page.getByTestId('plan-empty')).toContainText('絞り込みに合うタスクはありません。')
  await page.getByTestId('plan-empty-clear-filters').click()
  await expect(rows).toHaveCount(3)

  // The cleared filters are a temporary change of the saved view, kept in the URL across a reload.
  await page.reload()
  await expect(rows).toHaveCount(3)
  await toolbar.getByRole('button', { name: '変更をリセット' }).click()
  await expect(rows).toHaveCount(1)
  await expect(page.getByTestId('plan-filter-assignee')).toHaveValue('sato@example.com')
  await toolbar.getByRole('button', { name: /Sato の作業/ }).click()
  await page.getByRole('menu', { name: 'Saved views' }).getByText('標準の計画').click()
  await expect(rows).toHaveCount(3)
  await expect(page.getByTestId('plan-filter-assignee')).toHaveValue('all')

  // A view belongs to one scope, so the Project scope opens without it and reads its own views.
  await page.getByTestId('plan-scope-project').click()
  await expect(page).toHaveURL('/teams/core-team/tasks?scope=project&projectId=refero')
  await expect(rows).toHaveCount(2)
  await expect.poll(() => views.listQueries.at(-1)?.get('surface')).toBe('project')
})

test('Issue #866: opens a view saved on the old Team list with its filters and completed setting', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  await mockTaskViews(page, [{
    schemaVersion: 1,
    id: 'old-list-view',
    name: 'ロードマップ',
    visibility: 'team',
    teamId: 'core-team',
    ownerUserId: 'demo@example.com',
    definition: {
      surface: 'team',
      scope: { kind: 'team', teamId: 'core-team' },
      filters: { keyword: 'roadmap', priorities: ['medium', 'high'], includeArchived: true },
      layout: {
        mode: 'table',
        sort: [{ field: 'actualEndDate', direction: 'asc' }],
        columns: [{ field: 'title' }, { field: 'status' }, { field: 'completionDelayDays' }],
        density: 'comfortable',
        displayOptions: { showCompleted: true, showArchived: true },
      },
    },
    revision: 1,
    canEdit: true,
    preference: { favorite: false, pinned: false, isDefault: true, isPersonalDefault: true, isTeamDefault: false, isProjectDefault: false, defaultSource: 'personal' },
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  }])
  // While the Team settings and the view are still on their way, the plan says it is loading.
  let releaseConfiguration = () => {}
  const configurationHeld = new Promise<void>((resolve) => { releaseConfiguration = resolve })
  await page.route('**/api/teams/*/work-item-configuration', async (route) => {
    await configurationHeld
    await route.fulfill({ json: { configuration: structuredClone(teamWorkItemConfigurationFixture) } })
  })
  await page.goto('/teams/core-team/tasks')

  await expect(page.getByTestId('plan-loading')).toBeVisible()
  await expect(page.getByTestId('plan-empty')).toHaveCount(0)
  releaseConfiguration()
  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Update the roadmap')
  await expect(page.getByTestId('task-view-toolbar').getByRole('button', { name: 'ロードマップ' })).toBeVisible()
  await expect(page.getByTestId('plan-filter-keyword')).toHaveValue('roadmap')
  await expect(page.getByTestId('plan-include-completed')).toBeChecked()
  // The plan waits for the view, so it never read the open Work Items only, and it reads the
  // archived ones the view shows.
  expect(listQueries.every((query) => query.get('open') === null)).toBe(true)
  expect(listQueries.every((query) => query.get('includeArchived') === 'true')).toBe(true)
  // A view saved as a table keeps its layout instead of being reset with a warning.
  await expect(page.getByTestId('task-view-toolbar').locator('.bg-amber-50')).toHaveCount(0)
})

test('Issue #866: says when the Workspace members cannot be read and reads them again', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  let membersFail = true
  await page.route('**/api/workspace/access', (route) => membersFail
    ? route.fulfill({ status: 500, json: { message: 'Unavailable' } })
    : route.fulfill({ status: 403, json: { message: 'Forbidden' } }))
  await page.goto('/teams/core-team/tasks')

  await expect(page.getByTestId('plan-row')).toHaveCount(3)
  const notice = page.getByTestId('plan-views-members-error')
  await expect(notice).toContainText('メンバーを読めなかった')
  membersFail = false
  await notice.getByRole('button', { name: '再読み込み' }).click()
  // A member who may not list the Workspace is not told about it.
  await expect(notice).toHaveCount(0)
})

test('Issue #866: shows the standard plan while saved views cannot be read, and opens them after a retry', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const savedViews: SavedTaskView[] = [{
    schemaVersion: 1,
    id: 'status-view',
    name: '進行中',
    visibility: 'personal',
    ownerUserId: 'demo@example.com',
    definition: {
      surface: 'team',
      scope: { kind: 'team', teamId: 'core-team' },
      filters: { keyword: 'build' },
      layout: { mode: 'gantt', sort: [], columns: [{ field: 'title' }], density: 'comfortable', displayOptions: { showCompleted: false } },
    },
    revision: 1,
    canEdit: true,
    preference: { favorite: false, pinned: false, isDefault: true, isPersonalDefault: true, isTeamDefault: false, isProjectDefault: false, defaultSource: 'personal' },
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  }]
  await mockTaskViews(page, savedViews)
  let viewsFail = true
  await page.route((url) => url.pathname === '/api/task-views', (route) => viewsFail
    ? route.fulfill({ status: 500, json: { message: 'Unavailable' } })
    : route.fallback())
  // Every Project's records read, so only the saved views hold the files back.
  await page.route('**/api/teams/*/projects/product-roadmap/raid-log', (route) => {
    const [, , , teamId = ''] = new URL(route.request().url()).pathname.split('/')
    return route.fulfill({ json: { teamId, projectId: 'product-roadmap', entries: [] } })
  })
  await page.goto('/teams/core-team/tasks')

  const rows = page.getByTestId('plan-row')
  const keyword = page.getByTestId('plan-filters').getByLabel('キーワード')
  await expect(page.getByTestId('plan-views-load-error')).toContainText('保存ビューを読めなかった')
  await expect(rows).toHaveCount(3)
  // A change made now would replace the default view once it is read, so the filters wait for the retry.
  await expect(keyword).toBeDisabled()
  await expect(page.getByTestId('plan-include-completed')).toBeDisabled()
  // The three lines may include ones the default view hides, so nothing is exported or printed yet.
  await expect(page.getByTestId('plan-export-view-unsettled')).toBeVisible()
  await expect(page.getByTestId('plan-export-table-csv')).toHaveCount(0)
  await expect(page.getByTestId('plan-print-a4')).toBeDisabled()
  viewsFail = false
  await page.getByTestId('plan-views-load-error').getByRole('button', { name: '再読み込み' }).click()
  await expect(page.getByTestId('plan-views-load-error')).toHaveCount(0)
  await expect(page.getByTestId('task-view-toolbar').getByRole('button', { name: /進行中/ })).toBeVisible()
  await expect(rows).toHaveCount(1)
  await expect(keyword).toBeEnabled()
  await expect(keyword).toHaveValue('build')
  await expect(page.getByTestId('plan-export-view-unsettled')).toHaveCount(0)
  await expect(page.getByTestId('plan-print-a4')).toBeEnabled()
  const csvDownload = page.waitForEvent('download')
  await page.getByTestId('plan-export-table-csv').click()
  const csvFile = await csvDownload
  const csv = await readFile(await csvFile.path(), 'utf8')
  // Each line names the view, so a reader can tell the file from the whole plan.
  expect(csv).toContain('ビュー')
  expect(csv).toContain('Build the plan screen,Sato,2026-12-07,2026-12-18')
  expect(csv).toMatch(/,保存ビュー「進行中」\r?\n/u)
  expect(csv).not.toContain('Design the plan screen')
  expect(csv).not.toContain('Update the roadmap')
})

test('Issue #866: keeps saved views closed while the Team settings cannot be read, and opens them after a retry', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await mockTaskViews(page, [{
    schemaVersion: 1,
    id: 'status-view',
    name: '進行中',
    visibility: 'personal',
    ownerUserId: 'demo@example.com',
    definition: {
      surface: 'team',
      scope: { kind: 'team', teamId: 'core-team' },
      filters: { keyword: 'build' },
      layout: { mode: 'gantt', sort: [], columns: [{ field: 'title' }], density: 'comfortable', displayOptions: { showCompleted: false } },
    },
    revision: 1,
    canEdit: true,
    preference: { favorite: false, pinned: false, isDefault: true, isPersonalDefault: true, isTeamDefault: false, isProjectDefault: false, defaultSource: 'personal' },
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  }])
  let configurationFails = true
  await page.route('**/api/teams/*/work-item-configuration', (route) => configurationFails
    ? route.fulfill({ status: 500, json: { message: 'Unavailable' } })
    : route.fulfill({ json: { configuration: structuredClone(teamWorkItemConfigurationFixture) } }))
  await page.goto('/teams/core-team/tasks')

  const rows = page.getByTestId('plan-row')
  const keyword = page.getByTestId('plan-filters').getByLabel('キーワード')
  await expect(page.getByTestId('plan-views-configuration-error')).toContainText('保存ビューを開けません')
  await expect(rows).toHaveCount(3)
  await expect(keyword).toBeDisabled()
  await expect(page.getByTestId('plan-include-completed')).toBeDisabled()
  // Choosing the standard plan cannot settle the lines without the settings, so the note asks for them.
  await expect(page.getByTestId('plan-export-view-unsettled')).toContainText('チームの設定を読み直してください')
  await expect(page.getByTestId('plan-print-a4')).toBeDisabled()
  configurationFails = false
  await page.getByTestId('plan-views-configuration-error').getByRole('button', { name: '再読み込み' }).click()
  await expect(page.getByTestId('plan-views-configuration-error')).toHaveCount(0)
  await expect(page.getByTestId('task-view-toolbar').getByRole('button', { name: /進行中/ })).toBeVisible()
  await expect(rows).toHaveCount(1)
  await expect(keyword).toBeEnabled()
  await expect(keyword).toHaveValue('build')
  await expect(page.getByTestId('plan-export-view-unsettled')).toHaveCount(0)
})

test('Issue #866: downloads the plan as a table and an image, and prints only the plan', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-row')).toHaveCount(3)
  const output = page.getByTestId('plan-output')
  await expect(output).toBeVisible()
  // One Project's pending changes could not be read, so a file would leave them blank: files wait
  // for a reload, while printing keeps the warning on paper.
  await expect(page.getByTestId('plan-export-incomplete')).toBeVisible()
  await expect(page.getByTestId('plan-export-table-csv')).toHaveCount(0)
  await expect(page.getByTestId('plan-export-svg')).toHaveCount(0)
  await expect(page.getByTestId('plan-print-a4')).toBeEnabled()
  // Once the roadmap line is filtered out, the shown lines are whole and the files come back.
  const keyword = page.getByTestId('plan-filters').getByLabel('キーワード')
  await keyword.fill('Build')
  await expect(page.getByTestId('plan-row')).toHaveCount(1)
  await expect(page.getByTestId('plan-export-incomplete')).toHaveCount(0)
  await expect(page.getByTestId('plan-export-table-csv')).toBeVisible()
  await keyword.fill('')
  await expect(page.getByTestId('plan-row')).toHaveCount(3)
  await expect(page.getByTestId('plan-export-incomplete')).toBeVisible()
  await page.evaluate(() => {
    window.print = () => {
      const root = document.querySelector<HTMLElement>('[data-print-root="plan"]')
      document.body.dataset.e2ePrinted = [document.documentElement.dataset.printTarget, root?.dataset.printPaper, root?.style.getPropertyValue('zoom')].join(',')
    }
  })
  const viewport = page.viewportSize()
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.getByTestId('plan-print-a4').click()
  // The lines need 52rem, which fits across A4, so the plan is not shrunk to the screen width.
  await expect(page.locator('body')).toHaveAttribute('data-e2e-printed', 'plan,a4,1')

  await page.emulateMedia({ media: 'print' })
  await expect(page.getByTestId('plan-row').first()).toBeVisible()
  await expect(output).toBeHidden()
  await expect(page.getByTestId('plan-print-title')).toBeVisible()
  await expect(page.getByTestId('plan-print-title')).toHaveText('計画（標準の計画・2026-12-03 時点）')
  // The warning stays on paper; only its reload button is left off.
  await expect(page.getByTestId('plan-project-records-unavailable')).toBeVisible()
  // A hidden button leaves the accessibility tree, so it is found as an element.
  await expect(page.getByTestId('plan-project-records-unavailable').locator('button')).toHaveCount(1)
  await expect(page.getByTestId('plan-project-records-unavailable').locator('button')).toBeHidden()
  await expect(page.getByTestId('plan-scope-team')).toBeHidden()
  // Without the selection column on paper, the heading starts where the lines start.
  const origins = await page.getByTestId('plan-rows').evaluate((list) => {
    const heading = list.previousElementSibling
    const line = list.querySelector('[data-testid="plan-row"]')
    return [
      heading ? getComputedStyle(heading).paddingInlineStart : 'heading',
      line ? getComputedStyle(line).paddingInlineStart : 'line',
      heading?.getBoundingClientRect().left,
      line?.getBoundingClientRect().left,
    ]
  })
  expect(origins[0]).toBe(origins[1])
  expect(origins[2]).toBe(origins[3])
  await expect(page.getByLabel('メインサイドバー')).toBeHidden()

  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await expect(page.locator('html')).not.toHaveAttribute('data-print-target', /.*/)
  // A browser print of the page, without the plan's print button, carries no title.
  await expect(page.getByTestId('plan-print-title')).toBeHidden()
  await page.emulateMedia({ media: 'screen' })
  await expect(output).toBeVisible()
  await expect(page.getByTestId('plan-print-title')).toBeHidden()
  await expect(page.getByTestId('plan-project-records-unavailable').getByRole('button')).toBeVisible()
  if (viewport) await page.setViewportSize(viewport)

  await page.route('**/api/teams/*/projects/product-roadmap/raid-log', (route) => {
    const [, , , teamId = ''] = new URL(route.request().url()).pathname.split('/')
    return route.fulfill({ json: { teamId, projectId: 'product-roadmap', entries: [] } })
  })
  await page.getByTestId('plan-project-records-unavailable').getByRole('button').click()
  await expect(page.getByTestId('plan-export-incomplete')).toHaveCount(0)

  const csvDownload = page.waitForEvent('download')
  await page.getByTestId('plan-export-table-csv').click()
  const csvFile = await csvDownload
  expect(csvFile.suggestedFilename()).toMatch(/^plan-\d{8}\.csv$/u)
  const csv = await readFile(await csvFile.path(), 'utf8')
  expect(csv).toContain('ベースライン開始日')
  expect(csv).toContain('Build the plan screen')
  expect(csv).toContain('Build the plan screen,Sato,2026-12-07,2026-12-18,2026-12-07,2026-12-15,3,,,,Push the build back: 2026-12-10 に移動,標準の計画')

  const svgDownload = page.waitForEvent('download')
  await page.getByTestId('plan-export-svg').click()
  const svgFile = await svgDownload
  expect(svgFile.suggestedFilename()).toBe('plan-2026-12-03.svg')
  const svg = await readFile(await svgFile.path(), 'utf8')
  expect(svg).toMatch(/計画（標準の計画） 2026-\d{2}-\d{2}〜20\d{2}-\d{2}-\d{2}（2026-12-03 時点）/u)
  expect(svg).toContain('Build the plan screen')

  const pngDownload = page.waitForEvent('download')
  await page.getByTestId('plan-export-png').click()
  const png = await readFile(await (await pngDownload).path())
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await expect(page.getByTestId('plan-export-image-error')).toHaveCount(0)

})

test('Issue #866: leaves lines the server lists as read-only out of editing, selecting, and the calendar moves', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served: CanonicalWorkItem[] = workItems.map((item) =>
    Object.assign({}, item, { viewerCanEdit: item.title !== 'Build the plan screen' }))
  await mockWorkspace(page, served)
  await page.goto('/teams/core-team/tasks')

  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(3)
  const build = page.getByTestId('plan-rows').locator('li').filter({ hasText: 'Build the plan screen' })
  const design = page.getByTestId('plan-rows').locator('li').filter({ hasText: 'Design the plan screen' })
  await expect(build.getByTestId('plan-row-read-only')).toHaveText('閲覧のみ（変更できません）')
  await expect(build.getByTestId('plan-row-select')).toHaveCount(0)
  await expect(build.getByRole('button', { name: /Build the plan screen の日程/u })).toHaveCount(0)
  await expect(design.getByTestId('plan-row-read-only')).toHaveCount(0)
  await expect(design.getByTestId('plan-row-select')).toBeVisible()
  await expect(design.getByRole('button', { name: /Design the plan screen の日程/u })).toBeVisible()
  await expect(page.getByTestId('plan-row-select')).toHaveCount(2)

  await page.getByTestId('plan-layout-calendar').click()
  const buildCard = page.getByTestId('plan-calendar-card').filter({ hasText: 'Build the plan screen' })
  await expect(buildCard).toHaveAttribute('draggable', 'false')
  await expect(page.getByTestId('plan-calendar-card').filter({ hasText: 'Design the plan screen' })).toHaveAttribute('draggable', 'true')
})

test('Issue #866: drops a calendar move when a reload makes the card read-only', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  let reads = 0
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    reads += 1
    // On the second read the viewer may no longer change the roadmap, and from the third read on
    // they may again. Its revision stays the same throughout.
    const served = reads !== 2
      ? workItems
      : workItems.map((workItem) => workItem.id === 'roadmap' ? Object.assign({}, workItem, { viewerCanEdit: false }) : workItem)
    return route.fulfill({ json: { workItems: served } })
  })
  await page.goto('/teams/core-team/tasks?layout=calendar')

  const calendar = page.getByTestId('plan-calendar')
  const month = calendar.getByTestId('plan-calendar-month')
  const card = calendar.getByTestId('plan-calendar-card').filter({ hasText: 'Update the roadmap' })
  await expect(card).toBeVisible()
  await card.focus()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(month).toHaveText('2027年1月')

  const readsBefore = reads
  // Past the ten seconds a read is reused, regaining focus reads the plan again.
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => reads).toBeGreaterThan(readsBefore)
  // The move is dropped: the month it began in and the saved day come back, and the card can no longer be moved.
  await expect(month).toHaveText('2026年12月')
  const saved = calendar.locator('[data-date="2026-12-22"]').getByTestId('plan-calendar-card')
  await expect(saved).toHaveAttribute('draggable', 'false')
  await expect(saved).toBeFocused()

  // When the card becomes editable again, the dropped move does not come back.
  const readsWhileReadOnly = reads
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => reads).toBeGreaterThan(readsWhileReadOnly)
  await expect(saved).toHaveAttribute('draggable', 'true')
  await expect(month).toHaveText('2026年12月')
  await expect(calendar.locator('[data-date="2027-01-05"]')).toHaveCount(0)
  await saved.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  expect(changes.previews).toHaveLength(0)
})

test('Issue #866: drops a calendar drag when a reload makes the card read-only, even after it becomes editable again', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  let reads = 0
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    reads += 1
    // On the second read the viewer may no longer change the build; from the third read on they may again.
    const served = reads !== 2
      ? workItems
      : workItems.map((workItem) => workItem.id === 'build' ? Object.assign({}, workItem, { viewerCanEdit: false }) : workItem)
    return route.fulfill({ json: { workItems: served } })
  })
  await page.goto('/teams/core-team/tasks?layout=calendar')

  const calendar = page.getByTestId('plan-calendar')
  /**
   * Finds the calendar cell of a day.
   *
   * @param date - Day as `YYYY-MM-DD`.
   * @returns The cell of that day.
   */
  const day = (date: string) => calendar.locator(`[data-date="${date}"]`)
  const card = day('2026-12-07').getByTestId('plan-calendar-card')
  await expect(card).toHaveAttribute('draggable', 'true')
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
  await card.dispatchEvent('dragstart', { dataTransfer })

  /** Reads the plan again, as regaining focus does once the ten seconds a read is reused pass. */
  const reload = async () => {
    const readsBefore = reads
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => reads).toBeGreaterThan(readsBefore)
  }
  await reload()
  await expect(card).toHaveAttribute('draggable', 'false')
  await reload()
  await expect(card).toHaveAttribute('draggable', 'true')

  // Letting go of the drag begun before no longer reviews a move.
  await day('2026-12-10').dispatchEvent('dragover', { dataTransfer })
  await day('2026-12-10').dispatchEvent('drop', { dataTransfer })
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  expect(changes.previews).toHaveLength(0)
})

test('Issue #866: stops a drag when a reload makes the line read-only, even after it becomes editable again', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  let reads = 0
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    reads += 1
    // On the second read the viewer may no longer change the build; from the third read on they may again.
    const served = reads !== 2
      ? workItems
      : workItems.map((workItem) => workItem.id === 'build' ? Object.assign({}, workItem, { viewerCanEdit: false }) : workItem)
    return route.fulfill({ json: { workItems: served } })
  })
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-output')).toBeVisible()

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  await bar.scrollIntoViewIfNeeded()
  const track = await build.getByTestId('plan-track').boundingBox()
  const barBox = await bar.boundingBox()
  if (!track || !barBox) throw new Error('The bar is not drawn.')
  const threeDays = (track.width * 3) / 36
  const y = barBox.y + barBox.height / 2
  await page.mouse.move(barBox.x + barBox.width / 3, y)
  await page.mouse.down()
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays, y, { steps: 5 })
  await expect(build.getByTestId('plan-row-open')).toContainText('12/10–')

  /** Reads the plan again, as regaining focus does once the ten seconds a read is reused pass. */
  const reload = async () => {
    const readsBefore = reads
    await page.clock.fastForward(15_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect.poll(() => reads).toBeGreaterThan(readsBefore)
  }
  await reload()
  await expect(build.getByTestId('plan-row-read-only')).toBeVisible()
  await expect(build.getByTestId('plan-row-open')).toContainText('12/7–12/18')
  await reload()
  await expect(build.getByTestId('plan-row-read-only')).toHaveCount(0)

  // The pointer moving on and letting go no longer carries the drag begun before.
  await page.mouse.move(barBox.x + barBox.width / 3 + threeDays * 2, y, { steps: 5 })
  await page.mouse.up()
  await expect(build.getByTestId('plan-row-open')).toContainText('12/7–12/18')
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  expect(changes.previews).toHaveLength(0)
  // The Esc listener of the dropped drag is gone too, so Esc keeps its default action.
  const escapePrevented = await page.evaluate(() => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(escapePrevented).toBe(false)
})

test('Issue #866: says a reviewed change cannot be saved once the line turns read-only, and lets a refused save be sent again', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  // Whether reads now say the viewer may not change the build.
  let readOnly = false
  await page.route((url) => url.pathname === '/api/work-items', (route) => {
    const served = !readOnly
      ? workItems
      : workItems.map((workItem) => workItem.id === 'build' ? Object.assign({}, workItem, { viewerCanEdit: false }) : workItem)
    return route.fulfill({ json: { workItems: served } })
  })
  await page.goto('/teams/core-team/tasks')

  const build = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' })
  const bar = build.getByTestId('plan-bar-planned')
  await bar.focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  const confirm = page.getByTestId('plan-schedule-confirm')
  await expect(confirm).toBeEnabled()

  readOnly = true
  await page.getByTestId('plan-project-records-unavailable').getByRole('button').click()
  await expect(build.getByTestId('plan-row-read-only')).toBeVisible()
  await expect(page.getByTestId('plan-schedule-preview-forbidden')).toBeVisible()
  await expect(confirm).toBeDisabled()
  await page.getByTestId('plan-schedule-cancel').click()
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)

  // The server still refuses the save on a line the list shows as editable.
  readOnly = false
  await page.getByTestId('plan-project-records-unavailable').getByRole('button').click()
  await expect(build.getByTestId('plan-row-read-only')).toHaveCount(0)
  const refused: unknown[] = []
  // Whether the server refuses a save; once it takes them, saves reach the usual mock.
  let refuse = true
  await page.route(/\/api\/teams\/[^/]+\/issues\/[^/]+\/schedule\/confirm$/, (route) => {
    if (!refuse) return route.fallback()
    refused.push(route.request().postDataJSON())
    return route.fulfill({ status: 403, json: { code: 'ProjectAccessDenied', message: 'Denied.' } })
  })
  await bar.focus()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await confirm.click()
  await expect(page.getByTestId('plan-schedule-preview-forbidden')).toBeVisible()
  await expect(page.getByTestId('plan-schedule-preview-retry')).toBeVisible()
  expect(refused).toHaveLength(1)
  expect(changes.confirms).toHaveLength(0)

  // The sent change may already be saved, so a reload that makes the line read-only still lets it
  // be sent again, and once the server takes it the review closes with its result.
  readOnly = true
  await page.getByTestId('plan-project-records-unavailable').getByRole('button').click()
  await expect(build.getByTestId('plan-row-read-only')).toBeVisible()
  await expect(page.getByTestId('plan-schedule-preview-retry')).toBeVisible()
  await expect(confirm).toBeEnabled()
  refuse = false
  await confirm.click()
  await expect(page.getByTestId('plan-schedule-preview')).toHaveCount(0)
  expect(refused).toHaveLength(1)
  expect(changes.confirms).toHaveLength(1)
})

test('Issue #866: keeps the filters waiting until the saved view in the link is read', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const savedViews: SavedTaskView[] = [{
    schemaVersion: 1,
    id: 'build-view',
    name: 'ビルド',
    visibility: 'personal',
    ownerUserId: 'demo@example.com',
    definition: {
      surface: 'team',
      scope: { kind: 'team', teamId: 'core-team' },
      filters: { keyword: 'build' },
      layout: { mode: 'gantt', sort: [], columns: [{ field: 'title' }], density: 'comfortable', displayOptions: { showCompleted: false } },
    },
    revision: 1,
    canEdit: true,
    preference: { favorite: false, pinned: false, isDefault: false, isPersonalDefault: false, isTeamDefault: false, isProjectDefault: false },
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  }]
  await mockTaskViews(page, savedViews)
  let releaseViews: () => void = () => undefined
  const viewsHeld = new Promise<void>((resolve) => {
    releaseViews = resolve
  })
  await page.route((url) => url.pathname === '/api/task-views', async (route) => {
    await viewsHeld
    await route.fallback()
  })
  await page.goto('/teams/core-team/tasks?view=build-view')

  // While the view is read, a change would replace its filters, so the filters and the completed switch wait.
  const keyword = page.getByTestId('plan-filters').getByLabel('キーワード')
  await expect(keyword).toBeDisabled()
  await expect(page.getByTestId('plan-include-completed')).toBeDisabled()
  releaseViews()
  await expect(keyword).toBeEnabled()
  await expect(keyword).toHaveValue('build')
  await expect(page.getByTestId('plan-include-completed')).toBeEnabled()
  await expect(page.getByTestId('plan-row')).toHaveCount(1)
  await expect(page).toHaveURL(/view=build-view/u)
})

test('Issue #866: an old Team list link with a saved view opens the same view on the tasks', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await mockTaskViews(page, [{
    schemaVersion: 1,
    id: 'build-view',
    name: 'ビルド',
    visibility: 'personal',
    ownerUserId: 'demo@example.com',
    definition: {
      surface: 'team',
      scope: { kind: 'team', teamId: 'core-team' },
      filters: { keyword: 'build' },
      layout: { mode: 'gantt', sort: [], columns: [{ field: 'title' }], density: 'comfortable', displayOptions: { showCompleted: false } },
    },
    revision: 1,
    canEdit: true,
    preference: { favorite: false, pinned: false, isDefault: false, isPersonalDefault: false, isTeamDefault: false, isProjectDefault: false },
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  }])
  await page.goto('/teams/core-team/issues?view=build-view')

  await expect(page).toHaveURL('/teams/core-team/tasks?view=build-view')
  await expect(page.getByTestId('plan-filters').getByLabel('キーワード')).toHaveValue('build')
  await expect(page.getByTestId('plan-row')).toHaveCount(1)

  // A Work Item opened with the view in its link goes back to the same view.
  const coreTeamItems = workItems.filter((workItem) => workItem.teamId === 'core-team')
  await page.route((url) => url.pathname === '/api/teams/core-team/issues', (route) =>
    route.fulfill({ json: { teamId: 'core-team', issues: coreTeamItems } }))
  await page.route((url) => url.pathname === '/api/teams/core-team/issues/build', (route) =>
    route.fulfill({ json: { issue: coreTeamItems.find((workItem) => workItem.id === 'build'), activity: [] } }))
  await page.goto('/teams/core-team/issues?issueId=build&view=build-view')
  await expect(page.getByTestId('work-item-page-back').first()).toHaveAttribute('href', '/teams/core-team/tasks?view=build-view')
})

test('Issue #866: the command menu create from a saved view of the tasks keeps the view for going back', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await mockTaskViews(page, [{
    schemaVersion: 1,
    id: 'build-view',
    name: 'ビルド',
    visibility: 'personal',
    ownerUserId: 'demo@example.com',
    definition: {
      surface: 'team',
      scope: { kind: 'team', teamId: 'core-team' },
      filters: { keyword: 'build' },
      layout: { mode: 'gantt', sort: [], columns: [{ field: 'title' }], density: 'comfortable', displayOptions: { showCompleted: false } },
    },
    revision: 1,
    canEdit: true,
    preference: { favorite: false, pinned: false, isDefault: false, isPersonalDefault: false, isTeamDefault: false, isProjectDefault: false },
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  }])
  await page.goto('/teams/core-team/tasks?view=build-view')
  await expect(page.getByTestId('plan-filters').getByLabel('キーワード')).toHaveValue('build')

  await page.keyboard.press('ControlOrMeta+K')
  const commandMenu = page.getByRole('dialog', { name: 'Workspace command menu' })
  await commandMenu.getByRole('option', { name: /この一覧で Work Item を作成/u }).click()
  await expect(page).toHaveURL(/\/teams\/core-team\/issues\?(?:.*&)?view=build-view/u)
})

test('Issue #866: the command menu create from a Project\'s saved view goes back to that Project\'s tasks', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await mockTaskViews(page, [{
    schemaVersion: 1,
    id: 'roadmap-view',
    name: 'ロードマップ',
    visibility: 'personal',
    ownerUserId: 'demo@example.com',
    definition: {
      surface: 'project',
      scope: { kind: 'project', teamId: 'core-team', projectId: 'product-roadmap' },
      filters: { keyword: 'roadmap' },
      layout: { mode: 'gantt', sort: [], columns: [{ field: 'title' }], density: 'comfortable', displayOptions: { showCompleted: false } },
    },
    revision: 1,
    canEdit: true,
    preference: { favorite: false, pinned: false, isDefault: false, isPersonalDefault: false, isTeamDefault: false, isProjectDefault: false },
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
  }])
  await page.goto('/teams/core-team/tasks?scope=project&projectId=product-roadmap&view=roadmap-view')
  await expect(page.getByTestId('plan-filters').getByLabel('キーワード')).toHaveValue('roadmap')

  await page.keyboard.press('ControlOrMeta+K')
  const commandMenu = page.getByRole('dialog', { name: 'Workspace command menu' })
  await commandMenu.getByRole('option', { name: /この一覧で Work Item を作成/u }).click()
  await page.getByRole('button', { name: 'キャンセル', exact: true }).click()

  // The way back opens the same Project's tasks, where the view was saved, not the Team's.
  await expect(page).toHaveURL('/teams/core-team/tasks?projectId=product-roadmap&scope=project&view=roadmap-view')
  await expect(page.getByTestId('plan-filters').getByLabel('キーワード')).toHaveValue('roadmap')
})

test('Issue #866: holds files and printing while the view in the link cannot be found, until the standard plan is chosen', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await mockTaskViews(page, [])
  await page.route('**/api/teams/*/projects/product-roadmap/raid-log', (route) => {
    const [, , , teamId = ''] = new URL(route.request().url()).pathname.split('/')
    return route.fulfill({ json: { teamId, projectId: 'product-roadmap', entries: [] } })
  })
  await page.goto('/teams/core-team/tasks?view=gone-view')

  // The saved views were read but the linked one is not among them, so the standard plan stands in
  // for it and its lines may include ones the view hides.
  await expect(page.getByTestId('plan-row')).toHaveCount(3)
  await expect(page.getByTestId('plan-export-view-unsettled')).toBeVisible()
  await expect(page.getByTestId('plan-export-table-csv')).toHaveCount(0)
  await expect(page.getByTestId('plan-print-a4')).toBeDisabled()

  await page.getByTestId('task-view-toolbar').getByRole('button', { name: '標準の計画' }).click()
  await page.getByRole('menuitemradio', { name: /標準の計画/u }).click()
  await expect(page.getByTestId('plan-export-view-unsettled')).toHaveCount(0)
  await expect(page.getByTestId('plan-export-table-csv')).toBeVisible()
  await expect(page.getByTestId('plan-print-a4')).toBeEnabled()
})

test('Issue #866: changes dates on the Project plan tab for the Work Item and Team of the line', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  const changes = await mockScheduleChanges(page)
  const scheduleRequests: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (/\/schedule\/(?:preview|confirm)$/u.test(pathname)) scheduleRequests.push(pathname)
  })
  await page.goto('/projects/refero/plan?teamId=core-team')

  const bar = page.getByTestId('plan-row').filter({ hasText: 'Build the plan screen' }).getByTestId('plan-bar-planned')
  await bar.focus()
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('Enter')
  await expect.poll(() => changes.previews.at(-1)?.operation).toEqual({ type: 'resize', endDate: '2026-12-20' })
  await page.getByTestId('plan-schedule-confirm').click()
  await expect.poll(() => changes.confirms.at(-1)).toMatchObject({ operation: { type: 'resize', endDate: '2026-12-20' } })
  // Both requests name the line's own Team and Work Item.
  expect(scheduleRequests).toEqual([
    '/api/teams/core-team/issues/build/schedule/preview',
    '/api/teams/core-team/issues/build/schedule/confirm',
  ])
})

test('Issue #866: shows the plan with its editing in the Project plan tab, fixed to the Project', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  await page.goto('/projects/refero/plan?teamId=core-team')

  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(2)
  expect(listQueries.at(-1)?.get('projectId')).toBe('refero')
  await expect(page.getByTestId('plan-scope-team')).toHaveCount(0)
  const build = rows.filter({ hasText: 'Build the plan screen' })
  await expect(build).toContainText('承認待ち: 12/10 に移動')
  // The same editing as a Team's Tasks: bars move and lines can be selected together.
  await expect(build.getByRole('button', { name: /Build the plan screen の日程/u })).toBeVisible()
  await expect(page.getByTestId('plan-row-select')).toHaveCount(2)
  await expect(page.getByTestId('plan-layout-calendar')).toBeVisible()

  // Opening a Work Item shows it on its own page in the Team, and going back shows the plan again.
  await build.getByTestId('plan-row-open').click()
  await expect(page).toHaveURL('/teams/core-team/issues?issueId=build')
  await expect(page.getByTestId('plan')).toHaveCount(0)
  await page.goBack()
  await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team')
  await expect(rows).toHaveCount(2)

  // A plan tab link to a Work Item goes on to the Team's page.
  await page.goto('/projects/refero/plan?teamId=core-team&issueId=build')
  await expect(page).toHaveURL('/teams/core-team/issues?issueId=build')
})

test('Issue #866: a Team settings read refused by an ended session for the progress line leads to signing in again', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await page.route('**/api/auth/refresh', (route) => route.fulfill({ status: 401, json: { code: 'InvalidRefreshToken', message: 'Sign in again.' } }))
  await page.goto('/teams/core-team/tasks?scope=mine')
  await expect(page.getByTestId('plan-row')).toHaveCount(2)

  // Each Team's settings are read on their own, so the refused read reaches the session handling too.
  await page.route('**/api/teams/*/work-item-configuration', (route) => route.fulfill({ status: 401, json: { code: 'Unauthorized', message: 'Unauthorized' } }))
  await page.getByTestId('plan-display').getByRole('button', { name: '進捗線' }).click()
  await expect(page).toHaveURL(/returnTo=/u)
})

test('Issue #866: draws the progress line across Teams with each Team settings, and says when they cannot be read', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  // The design Team counts progress from the rate entered by hand, the core Team from the status,
  // so a line read with the other Team's settings would stand elsewhere.
  const brand = createWorkItem({ id: 'brand', key: 'DES-1', teamId: 'design-team', assignedProjectId: 'brand-refresh', title: 'Refresh the brand', assigneeUserId: 'demo@example.com', assigneeName: 'Demo', progressPercent: 20, schedule: range('2026-12-01', '2026-12-10') })
  await mockWorkspace(page, [...workItems, brand])
  await page.goto('/teams/core-team/tasks?scope=mine')

  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(3)
  let designFails = true
  await page.route('**/api/teams/*/work-item-configuration', (route) => {
    const isDesign = new URL(route.request().url()).pathname.startsWith('/api/teams/design-team/')
    if (isDesign && designFails) return route.fulfill({ status: 500, json: { message: 'Unavailable' } })
    return route.fulfill({ json: { configuration: { ...structuredClone(teamWorkItemConfigurationFixture), progressMode: isDesign ? 'manual' : 'status-category' } } })
  })
  await page.getByTestId('plan-display').getByRole('button', { name: '進捗線' }).click()

  const notice = page.getByTestId('plan-progress-settings-error')
  await expect(notice).toContainText('チームの設定を読み込めなかった')
  const summary = page.getByRole('region', { name: '進捗線の状況', exact: true })
  // Without its Team's settings the design line's rate is not known, and it is in none of the counts.
  await expect(summary).toContainText('今日時点で遅れ 0 件、先行 2 件、予定どおり 0 件')
  await expect(summary.getByRole('listitem')).toHaveText([
    'Design the plan screen: 1 日先行',
    'Refresh the brand: 予定日または進捗率なし',
    'Update the roadmap: 20 日先行',
  ])
  designFails = false
  await notice.getByRole('button', { name: '再読み込み' }).click()
  await expect(notice).toHaveCount(0)
  await expect(page.getByTestId('plan-progress-line')).toBeAttached()
  // Its hand-entered 20% of ten days is two days done by the third day; read with the core Team's
  // settings, its started status would count as half done and three days ahead.
  await expect(summary).toContainText('今日時点で遅れ 0 件、先行 2 件、予定どおり 1 件')
  await expect(summary.getByRole('listitem')).toHaveText([
    'Design the plan screen: 1 日先行',
    'Refresh the brand: 予定どおり',
    'Update the roadmap: 20 日先行',
  ])
})

test('Issue #866: counts no progress on a Team plan while a re-read of its settings fails, and offers a reload', async ({ page }) => {
  // A running clock lets a window focus read the settings again once the earlier read has aged.
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-row')).toHaveCount(3)
  await page.getByTestId('plan-display').getByRole('button', { name: '進捗線' }).click()
  const summary = page.getByRole('region', { name: '進捗線の状況', exact: true })
  const counted = '今日時点で遅れ 0 件、先行 3 件、予定どおり 0 件'
  await expect(summary).toContainText(counted)

  // The settings held from before may be out of date, so no line is counted from them.
  let fails = true
  await page.route('**/api/teams/core-team/work-item-configuration', (route) => fails
    ? route.fulfill({ status: 500, json: { message: 'Unavailable' } })
    : route.fallback())
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const notice = page.getByTestId('plan-progress-settings-error')
  await expect(notice).toBeVisible()
  await expect(summary).toContainText('今日時点で遅れ 0 件、先行 0 件、予定どおり 0 件')

  fails = false
  await notice.getByRole('button', { name: '再読み込み' }).click()
  await expect(notice).toHaveCount(0)
  await expect(summary).toContainText(counted)
})

test('Issue #866: counts no progress on a Project plan while a re-read of its Team settings fails, and offers a reload', async ({ page }) => {
  // A running clock lets a window focus read the settings again once the earlier read has aged.
  await page.clock.install({ time: new Date('2026-12-03T10:00:00+09:00') })
  await mockWorkspace(page)
  await page.goto('/projects/refero/plan?teamId=core-team')
  await expect(page.getByTestId('plan-row')).toHaveCount(2)
  await page.getByTestId('plan-display').getByRole('button', { name: '進捗線' }).click()
  const summary = page.getByRole('region', { name: '進捗線の状況', exact: true })
  const counted = '今日時点で遅れ 0 件、先行 2 件、予定どおり 0 件'
  await expect(summary).toContainText(counted)

  // The Project plan reads the progress settings of its Team, so a failed re-read counts nothing.
  let fails = true
  await page.route('**/api/teams/core-team/work-item-configuration', (route) => fails
    ? route.fulfill({ status: 500, json: { message: 'Unavailable' } })
    : route.fallback())
  await page.clock.fastForward(15_000)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  const notice = page.getByTestId('plan-progress-settings-error')
  await expect(notice).toBeVisible()
  await expect(summary).toContainText('今日時点で遅れ 0 件、先行 0 件、予定どおり 0 件')

  fails = false
  await notice.getByRole('button', { name: '再読み込み' }).click()
  await expect(notice).toHaveCount(0)
  await expect(summary).toContainText(counted)
})

test('Issue #866: prints the plan on the timeline fitted to the paper, whatever scale the screen shows', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page)
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-row')).toHaveCount(3)

  await page.getByTestId('plan-display').getByLabel('表示倍率').selectOption('day')
  const timeline = page.getByTestId('plan-timeline')
  await expect(timeline.getByTestId('plan-timeline-column').first()).toBeAttached()
  await page.evaluate(() => {
    window.print = () => {
      const panel = document.querySelector<HTMLElement>('[data-testid="plan-timeline"]')
      // What reaches the paper is what is laid out when the print dialog opens.
      document.body.dataset.e2ePrinted = [
        String(panel?.querySelectorAll('[data-testid="plan-timeline-column"], [data-testid="plan-today-column"]').length ?? -1),
        panel?.style.getPropertyValue('--plan-track') ?? '',
      ].join(',')
    }
  })
  await page.getByTestId('plan-print-a4').click()
  await expect(page.locator('body')).toHaveAttribute('data-e2e-printed', '0,')

  // Once the print dialog closes, the screen shows the chosen scale again.
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')))
  await expect(timeline.getByTestId('plan-timeline-column').first()).toBeAttached()
  await expect(page.getByTestId('plan-display').getByLabel('表示倍率')).toHaveValue('day')
})

test('Issue #866: lines up the actual dates under the plan and narrows the plan to work finished late', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-10T10:00:00+09:00'))
  const served = workItems.map((item) => {
    if (item.id === 'design') {
      return { ...item, actualStartDate: '2026-12-01', actualEndDate: '2026-12-08', statusCategory: 'completed', workflowStatusId: 'done' } satisfies CanonicalWorkItem
    }
    if (item.id === 'build') return { ...item, actualStartDate: '2026-12-09' } satisfies CanonicalWorkItem
    return item
  })
  await mockWorkspace(page, served)
  await page.goto('/teams/core-team/tasks')

  const rows = page.getByTestId('plan-row')
  await page.getByTestId('plan-include-completed').click()
  const design = rows.filter({ hasText: 'Design the plan screen' })
  const build = rows.filter({ hasText: 'Build the plan screen' })
  await expect(design.getByTestId('plan-actual-dates')).toHaveText('実績 12/1–12/8')
  await expect(design.getByTestId('plan-completion-delay')).toHaveText('完了: 3 日遅れ')
  await expect(design.getByTestId('plan-bar-actual')).toHaveCount(1)
  await expect(build.getByTestId('plan-actual-dates')).toHaveText('実績 12/9〜 進行中')
  await expect(build.getByTestId('plan-completion-delay')).toHaveCount(0)

  await page.getByTestId('plan-filter-due-date').selectOption('completed-late')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Design the plan screen')
})

test('Issue #866: gives a line with no dates its first bar from a date on the timeline', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = [
    ...workItems.map((item) => structuredClone(item)),
    createWorkItem({ id: 'research', key: 'CORE-4', teamId: 'core-team', assignedProjectId: 'refero', title: 'Research the rivals', schedule: createDefaultUnscheduledWorkItemSchedule() }),
  ]
  await mockWorkspace(page, served)
  const changes = await mockScheduleChanges(page, served)
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-output')).toBeVisible()

  const research = page.getByTestId('plan-row').filter({ hasText: 'Research the rivals' })
  await expect(research.getByTestId('plan-bar-planned')).toHaveCount(0)
  const field = research.getByLabel('Research the rivals の日付を置く')
  // A day off has no working day for the bar, so it is named instead of being sent.
  await field.fill('2026-12-05')
  await expect(research.getByTestId('plan-bar-place-non-working')).toBeVisible()
  await expect(research.getByTestId('plan-bar-place-submit')).toBeDisabled()
  await field.fill('2026-12-08')
  expect(changes.previews).toHaveLength(0)
  await research.getByTestId('plan-bar-place-submit').click()

  await expect.poll(() => changes.previews.at(-1)?.operation).toMatchObject({
    type: 'replace',
    schedule: { mode: 'date-range', startDate: '2026-12-08', endDate: '2026-12-08' },
  })
  const preview = page.getByTestId('plan-schedule-preview')
  await preview.getByTestId('plan-schedule-confirm').click()
  await expect(preview).toHaveCount(0)
  expect(changes.confirms).toHaveLength(1)
  await expect(research.getByTestId('plan-bar-planned')).toHaveCount(1)
  await expect(research.getByTestId('plan-bar-place')).toHaveCount(0)
})

test('Issue #866: draws a timeline from today when no line has dates yet, so the first bar can be placed', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = [
    createWorkItem({ id: 'research', key: 'CORE-4', teamId: 'core-team', assignedProjectId: 'refero', title: 'Research the rivals', schedule: createDefaultUnscheduledWorkItemSchedule() }),
  ]
  await mockWorkspace(page, served)
  await mockScheduleChanges(page, served)
  await page.goto('/teams/core-team/tasks')

  const research = page.getByTestId('plan-row').filter({ hasText: 'Research the rivals' })
  await expect(research.getByTestId('plan-track')).toBeVisible()
  await expect(research.getByLabel('Research the rivals の日付を置く')).toBeVisible()
  // The timeline covers the four weeks from today, without the margin added around saved dates.
  await page.getByTestId('plan-display').getByLabel('表示倍率').selectOption('day')
  const columns = page.getByTestId('plan-timeline').locator('[data-testid="plan-timeline-column"], [data-testid="plan-today-column"]')
  await expect(columns).toHaveCount(28)
  await expect(columns.first()).toHaveAttribute('title', '2026-12-03')
  await expect(columns.last()).toHaveAttribute('title', '2026-12-30')
})

test('Issue #866: keeps the date field of a line with no dates inside its line on a narrow screen in one-line view', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await page.setViewportSize({ width: 390, height: 844 })
  const served = [
    ...workItems.map((item) => structuredClone(item)),
    createWorkItem({ id: 'research', key: 'CORE-4', teamId: 'core-team', assignedProjectId: 'refero', title: 'Research the rivals', schedule: createDefaultUnscheduledWorkItemSchedule() }),
  ]
  await mockWorkspace(page, served)
  await mockScheduleChanges(page, served)
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-output')).toBeVisible()
  await page.getByTestId('plan-display').getByRole('button', { name: '1 行表示' }).click()

  const row = page.getByTestId('plan-rows').locator('li').filter({ hasText: 'Research the rivals' })
  const submit = row.getByTestId('plan-bar-place-submit')
  await expect(submit).toBeVisible()
  const rowBox = await row.boundingBox()
  const fieldBox = await row.getByTestId('plan-bar-place').boundingBox()
  const submitBox = await submit.boundingBox()
  expect(rowBox && fieldBox && submitBox).toBeTruthy()
  if (!rowBox || !fieldBox || !submitBox) return
  // The field and its button end inside their own line, so the next line's top stays clickable.
  expect(fieldBox.y + fieldBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height)
  expect(submitBox.y + submitBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height)
})

test('Issue #866: keeps the dates typed for lines with no dates while another line is reviewed', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const served = [
    ...workItems.map((item) => structuredClone(item)),
    createWorkItem({ id: 'research', key: 'CORE-4', teamId: 'core-team', assignedProjectId: 'refero', title: 'Research the rivals', schedule: createDefaultUnscheduledWorkItemSchedule() }),
    createWorkItem({ id: 'interview', key: 'CORE-5', teamId: 'core-team', assignedProjectId: 'refero', title: 'Interview the users', schedule: createDefaultUnscheduledWorkItemSchedule() }),
  ]
  await mockWorkspace(page, served)
  await mockScheduleChanges(page, served)
  await page.goto('/teams/core-team/tasks')
  await expect(page.getByTestId('plan-output')).toBeVisible()

  const research = page.getByLabel('Research the rivals の日付を置く')
  const interview = page.getByLabel('Interview the users の日付を置く')
  await research.fill('2026-12-08')
  await interview.fill('2026-12-09')
  await page.getByTestId('plan-row').filter({ hasText: 'Research the rivals' }).getByTestId('plan-bar-place-submit').click()

  const preview = page.getByTestId('plan-schedule-preview')
  await expect(preview).toBeVisible()
  // While one line is reviewed, the other keeps its date but cannot be sent.
  await expect(interview).toHaveValue('2026-12-09')
  await expect(interview).toBeDisabled()
  await preview.getByTestId('plan-schedule-cancel').click()
  await expect(preview).toHaveCount(0)
  await expect(research).toHaveValue('2026-12-08')
  await expect(interview).toHaveValue('2026-12-09')
  await expect(interview).toBeEnabled()
})

test('Issue #866: keeps the calendar of an empty plan, so its first Work Item can be made over two days', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  await mockWorkspace(page, [])
  await page.goto('/teams/core-team/tasks?layout=calendar')

  await expect(page.getByTestId('plan-empty')).toBeVisible()
  await page.getByTestId('plan-calendar-range-create').click()
  await page.getByRole('button', { name: '12/8（火）から始める', exact: true }).click()
  await page.getByRole('button', { name: '12/9（水）で終える', exact: true }).click()
  await expect(page).toHaveURL('/teams/core-team/issues')
})
