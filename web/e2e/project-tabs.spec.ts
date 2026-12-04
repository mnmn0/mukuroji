import { expect, test, type Page } from '@playwright/test'
import type { AuthSession } from '../src/auth/session'
import { projectBudgetReportFixture, projectExpensesFixture } from '../src/features/time-tracking/reportFixtures'
import { projectDeliverableFixtures } from '../src/files/fixtures'
import { projectDirectoryFixtures } from '../src/projects/fixtures'

const authSession = {
  accessToken: 'project-tabs-access-token',
  expiresAt: Date.now() + 60 * 60 * 1000,
  remember: true,
  tokenType: 'Bearer',
} satisfies AuthSession

/**
 * Signs in a Project manager and stubs the APIs every Project tab reads.
 *
 * @param page - Playwright page to prepare.
 */
async function prepareProjectTabs(page: Page) {
  await page.addInitScript((session) => {
    window.localStorage.setItem('mukuroji.auth', JSON.stringify(session))
    window.localStorage.setItem('mukuroji.locale', 'ja')
  }, authSession)
  await page.route('**/api/auth/me', async (route) => {
    await route.fulfill({
      json: {
        attributes: { 'custom:workspace_id': 'workspace-demo', email: 'sato@example.com', name: '佐藤 花子' },
        groups: [],
        isSystemAdmin: false,
        username: 'sato@example.com',
        workspaceMemberStatus: 'active',
        workspaceRole: 'member',
      },
    })
  })
  await page.route('**/api/teams/projects**', async (route) => {
    await route.fulfill({ json: { teams: projectDirectoryFixtures } })
  })
  await page.route('**/api/projects/quick-access', async (route) => {
    await route.fulfill({ json: { items: [], revision: 0 } })
  })
  await page.route('**/api/notifications/unread-count', async (route) => {
    await route.fulfill({ json: { unreadCount: 0 } })
  })
}

test('Issue #872: the budget tab leads with the forecast and its indices', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/budget-report(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { ...projectBudgetReportFixture, projectId: 'refero' } })
  })
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/expenses(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { expenses: projectExpensesFixture, viewerMemberId: 'sato@example.com' } })
  })
  await page.goto('/projects/refero/budget?teamId=core-team')

  const outlook = page.getByTestId('project-budget-outlook')
  await expect(outlook).toContainText('このままいくと、完了時に予算を')
  await expect(outlook).toContainText('理由: SPI 0.72・CPI 0.92')
  await page.screenshot({ path: 'test-results/project-tabs/budget.png', fullPage: true })

  // Phone width: the figures stack and nothing overflows sideways.
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(outlook).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.screenshot({ path: 'test-results/project-tabs/budget-mobile.png', fullPage: true })
})

test('Issue #872: the budget tab tells other viewers that only managers see it', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/budget-report(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 403, json: { code: 'Forbidden', message: 'Forbidden.' } })
  })
  await page.goto('/projects/refero/budget?teamId=core-team')

  await expect(page.getByTestId('project-budget-tab')).toContainText('この Project のマネージャーだけが見られます')
})

test('Issue #872: the members tab warns about a sole manager and shows guest access ends', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    await route.fulfill({
      json: {
        projectId: 'refero',
        members: [
          { id: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子', role: 'manager', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
          { id: 'partner@example.net', email: 'partner@example.net', name: '外部 パートナー', role: 'viewer', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'guest', accessExpiresAt: '2099-12-31T00:00:00.000Z' },
        ],
        // The signed-in user has no manager row here; the server grants management (an Enterprise role).
        viewerCanManage: true,
      },
    })
  })
  await page.route(/.*\/api\/projects\/refero\/users(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { users: [] } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page.getByTestId('permissions-sole-manager')).toContainText('マネージャーは 佐藤 花子 の 1 人だけです。')
  await expect(page.locator('#permissions-user-search')).toBeVisible()
  // A link without the Team still opens when only one Team lists the Project.
  await page.goto('/projects/refero/members')
  await expect(page.getByTestId('permissions-sole-manager')).toBeVisible()
  await page.goto('/projects/refero/members?teamId=core-team')
  await expect(page.getByTestId('permission-access-partner-example-net')).toContainText('ゲスト')
  await page.screenshot({ path: 'test-results/project-tabs/members.png', fullPage: true })

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByTestId('permissions-sole-manager')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.screenshot({ path: 'test-results/project-tabs/members-mobile.png', fullPage: true })
})

test('Issue #872: the deliverables tab lists files, pinned versions, and pull requests together', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/deliverables(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { teamId: 'core-team', projectId: 'refero', deliverables: projectDeliverableFixtures } })
  })
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/files(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { files: [] } })
  })
  await page.goto('/projects/refero/deliverables?teamId=core-team')

  const tab = page.getByTestId('project-deliverables-tab')
  await expect(tab).toContainText('project-plan.pdf')
  await expect(tab).toContainText('初回オンボーディング設計書')
  await expect(tab).toContainText('Add the onboarding survey')
  await page.screenshot({ path: 'test-results/project-tabs/deliverables.png', fullPage: true })

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(tab).toContainText('project-plan.pdf')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.screenshot({ path: 'test-results/project-tabs/deliverables-mobile.png', fullPage: true })
})

test('Issue #872: the members tab offers a reload when the member list fails to load', async ({ page }) => {
  await prepareProjectTabs(page)
  let failed = false
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    if (!failed) {
      failed = true
      await route.fulfill({ status: 500, json: { message: 'Project data is unavailable.' } })
      return
    }
    await route.fulfill({
      json: {
        projectId: 'refero',
        members: [
          { id: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子', role: 'manager', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
        ],
        viewerCanManage: false,
      },
    })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page.getByTestId('permissions-load-error')).toContainText('メンバーを読み込めませんでした。')
  await page.getByTestId('permissions-load-error').getByRole('button', { name: '再読み込み' }).click()
  await expect(page.getByTestId('permission-member-row-sato-example-com')).toBeVisible()
  await expect(page.locator('#permissions-user-search')).toHaveCount(0)
})

test('Issue #872: the members tab tells a Project viewer that only members see the list', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 403, json: { message: 'Project access is denied.' } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page.getByTestId('permissions-load-error')).toContainText('この Project のメンバーとマネージャーだけが見られます。')
  await expect(page.getByTestId('permissions-load-error').getByRole('button')).toHaveCount(0)
})
