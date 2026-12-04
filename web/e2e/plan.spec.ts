import { expect, test, type Page } from '@playwright/test'
import {
  createDefaultDueDateWorkItemSchedule,
  type CanonicalWorkItem,
  type ProjectRaidEntry,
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
 * @returns Query strings of every `GET /api/work-items` request.
 */
async function mockWorkspace(page: Page) {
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
        workItems: workItems.filter((workItem) =>
          (!teamId || workItem.teamId === teamId) &&
          (!projectId || workItem.assignedProjectId === projectId) &&
          (!mine || workItem.assigneeUserId === 'demo@example.com'),
        ),
      },
    })
  })
  return listQueries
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
  await expect(page).toHaveURL(/\/projects\/refero\/plan\?teamId=core-team&issueId=design/)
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

test('Issue #866: shows the plan in the Project plan tab and opens the editable list from it', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-03T10:00:00+09:00'))
  const listQueries = await mockWorkspace(page)
  await page.goto('/projects/refero/plan?teamId=core-team')

  const rows = page.getByTestId('plan-row')
  await expect(rows).toHaveCount(2)
  expect(listQueries.at(-1)?.get('projectId')).toBe('refero')
  await expect(page.getByTestId('plan-scope-team')).toHaveCount(0)
  await expect(rows.filter({ hasText: 'Build the plan screen' })).toContainText('承認待ち: 12/10 に移動')

  await page.getByTestId('plan-open-list').click()
  await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
  await expect(page.getByTestId('plan')).toHaveCount(0)

  // A link that the list consumes, such as the permissions tab, keeps the list open afterwards.
  await page.goto('/projects/refero/plan?teamId=core-team&tab=permissions')
  await expect(page).toHaveURL('/projects/refero/plan?teamId=core-team&mode=list')
  await expect(page.getByTestId('plan')).toHaveCount(0)
})
