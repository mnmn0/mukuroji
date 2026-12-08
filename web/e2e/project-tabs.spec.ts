import { expect, test, type Page } from '@playwright/test'
import type { AuthSession } from '../src/auth/session'
import { projectAgentPolicyFixture } from '../src/features/project-agent-policy/fixtures'
import { projectBudgetReportFixture, projectExpensesFixture } from '../src/features/time-tracking/reportFixtures'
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
 * @param softwareFactoryEnabled - Whether the deployment serves Software factory.
 */
async function prepareProjectTabs(page: Page, softwareFactoryEnabled = true) {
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
        softwareFactoryEnabled,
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
          { id: 'tanaka@example.com', email: 'tanaka@example.com', name: '田中 一郎', role: 'manager', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
          { id: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子', role: 'member', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
          { id: 'partner@example.net', email: 'partner@example.net', name: '外部 パートナー', role: 'viewer', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'guest', accessExpiresAt: '2099-12-31T00:00:00.000Z' },
        ],
        // The signed-in 佐藤 is only a member here; the server grants management (an Enterprise role).
        viewerCanManage: true,
      },
    })
  })
  await page.route(/.*\/api\/projects\/refero\/users(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { users: [] } })
  })
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/agent-policy(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { ...projectAgentPolicyFixture, teamId: 'core-team', projectId: 'refero' } })
  })
  await page.route(/.*\/api\/teams\/core-team\/agent-runs\/history(?:\?.*)?$/, async (route) => {
    // The history read stopped at its bounds, so an empty result is not shown as no activity.
    await route.fulfill({ json: { teamId: 'core-team', from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', runs: [], hasMore: true } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page.getByTestId('permissions-sole-manager')).toContainText('マネージャーは 田中 一郎 の 1 人だけです。')
  // Management follows `viewerCanManage`, not a manager row of the signed-in user.
  await expect(page.locator('#permissions-user-search')).toBeVisible()
  await expect(page.getByTestId('permission-role-select-sato-example-com')).toBeEnabled()
  // A link without the Team still opens when only one Team lists the Project.
  await page.goto('/projects/refero/members')
  await expect(page.getByTestId('permissions-sole-manager')).toBeVisible()
  await page.goto('/projects/refero/members?teamId=core-team')
  await expect(page.getByTestId('permission-access-partner-example-net')).toContainText('ゲスト')
  // Which agent runtimes may work on the Project sits on the same tab (ADR 0137).
  await expect(page.getByTestId('project-agent-policy-runtimes')).toBeVisible()
  await expect(page.getByTestId('project-agent-policy-activity-empty')).toContainText('なかったとは限りません')
  await page.screenshot({ path: 'test-results/project-tabs/members.png', fullPage: true })

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByTestId('permissions-sole-manager')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  await page.screenshot({ path: 'test-results/project-tabs/members-mobile.png', fullPage: true })
})

test('Issue #872: an open members tab moves a guest badge to the warning and then to ended', async ({ page }) => {
  const start = Date.parse('2026-12-03T00:00:00.000Z')
  const day = 24 * 60 * 60 * 1000
  await page.clock.install({ time: start })
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    await route.fulfill({
      json: {
        projectId: 'refero',
        members: [
          { id: 'tanaka@example.com', email: 'tanaka@example.com', name: '田中 一郎', role: 'manager', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
          // Access ends 40 days ahead: the warning starts in 26 days, longer than one timer can wait.
          { id: 'partner@example.net', email: 'partner@example.net', name: '外部 パートナー', role: 'viewer', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'guest', accessExpiresAt: new Date(start + 40 * day).toISOString() },
        ],
        viewerCanManage: false,
      },
    })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  const badge = page.getByTestId('permission-access-partner-example-net').locator('[data-access-state]')
  await expect(badge).toHaveAttribute('data-access-state', 'scheduled')
  await page.clock.fastForward(20 * day)
  await expect(badge).toHaveAttribute('data-access-state', 'scheduled')
  await page.clock.fastForward(7 * day)
  await expect(badge).toHaveAttribute('data-access-state', 'soon')
  await page.clock.fastForward(14 * day)
  await expect(badge).toHaveAttribute('data-access-state', 'ended')
  await expect(badge).toContainText('利用期限切れ')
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

test('Issue #872: the members tab sends an idle Enterprise session to sign in, not to a permission notice', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 403, json: { code: 'EnterpriseSessionIdleTimeout', message: 'The Enterprise session is idle.' } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page).toHaveURL(/\/login\?returnTo=/)
})

test('Issue #872: an idle Enterprise session on the agent policy read leads to sign-in', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { projectId: 'refero', members: [], viewerCanManage: false } })
  })
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/agent-policy(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 403, json: { code: 'EnterpriseSessionIdleTimeout', message: 'The Enterprise session is idle.' } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page).toHaveURL(/\/login\?returnTo=/)
})

test('Issue #872: a failed recent-runs read can be retried while the policy stays editable', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/teams\/core-team\/projects\/refero\/agent-policy(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { ...projectAgentPolicyFixture, teamId: 'core-team', projectId: 'refero' } })
  })
  let historyReads = 0
  await page.route(/.*\/api\/teams\/core-team\/agent-runs\/history(?:\?.*)?$/, async (route) => {
    historyReads += 1
    if (historyReads === 1) {
      await route.fulfill({ status: 502, json: { code: 'Unavailable', message: 'Unavailable.' } })
      return
    }
    await route.fulfill({ json: { teamId: 'core-team', from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', runs: [], hasMore: false } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  const activityError = page.getByTestId('project-agent-policy-activity-error')
  await expect(activityError).toContainText('最近の Agent Run を読み込めませんでした。')
  await expect(page.getByTestId('project-agent-policy-runtimes')).toBeVisible()
  await activityError.getByRole('button', { name: '最近の実行を再読み込み' }).click()
  await expect(page.getByTestId('project-agent-policy-activity-empty')).toBeVisible()
  await expect(activityError).toHaveCount(0)
})

test('Issue #872: the members tab retries a failed member-candidate search', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    await route.fulfill({
      json: {
        projectId: 'refero',
        members: [
          { id: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子', role: 'manager', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
        ],
        viewerCanManage: true,
      },
    })
  })
  let usersFailed = false
  await page.route(/.*\/api\/projects\/refero\/users(?:\?.*)?$/, async (route) => {
    if (!usersFailed) {
      usersFailed = true
      await route.fulfill({ status: 500, json: { message: 'Directory is unavailable.' } })
      return
    }
    await route.fulfill({ json: { users: [{ id: 'kato@example.com', username: 'kato', email: 'kato@example.com', name: '加藤 次郎', workspaceStatus: 'active' }] } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page.getByTestId('permissions-users-error')).toBeVisible()
  // A failed search is not shown as "no one to add".
  await expect(page.getByText('追加できるメンバーがいません。')).toHaveCount(0)
  await page.getByTestId('permissions-retry-users').click()
  await expect(page.getByTestId('permissions-users-error')).toHaveCount(0)
  await expect(page.getByTestId('permissions-retry-users')).toHaveCount(0)
  // The search recovered: the candidate can be picked.
  await expect(page.getByTestId('permissions-user-select').getByRole('option', { name: '加藤 次郎 / kato@example.com' })).toHaveCount(1)
  await expect(page.getByTestId('permissions-user-select')).toHaveValue('kato@example.com')
})

test('Issue #872: the members tab tells a Project viewer that only members see the list', async ({ page }) => {
  // Without Software factory the agent runtime policy is neither shown nor requested.
  await prepareProjectTabs(page, false)
  let agentPolicyRequested = false
  await page.route(/.*\/agent-policy(?:\?.*)?$/, async (route) => {
    agentPolicyRequested = true
    await route.fulfill({ status: 404, json: {} })
  })
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 403, json: { message: 'Project access is denied.' } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await expect(page.getByTestId('permissions-load-error')).toContainText('この Project のメンバーとマネージャーだけが見られます。')
  await expect(page.getByTestId('permissions-load-error').getByRole('button')).toHaveCount(0)
  await expect(page.getByTestId('project-agent-policy-runtimes')).toHaveCount(0)
  expect(agentPolicyRequested).toBe(false)
})

test('Issue #872: the members tab keeps the list and offers a reload when reloading it fails', async ({ page }) => {
  await prepareProjectTabs(page)
  let requests = 0
  await page.route(/.*\/api\/projects\/refero\/members(?:\?.*)?$/, async (route) => {
    requests += 1
    if (requests === 2) {
      await route.fulfill({ status: 500, json: { message: 'Project data is unavailable.' } })
      return
    }
    await route.fulfill({
      json: {
        projectId: 'refero',
        members: [
          { id: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子', role: 'manager', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
          { id: 'tanaka@example.com', email: 'tanaka@example.com', name: '田中 一郎', role: 'member', updatedAt: '2026-11-01T00:00:00.000Z', workspaceStatus: 'active', workspaceRole: 'member' },
        ],
        viewerCanManage: true,
      },
    })
  })
  await page.route(/.*\/api\/projects\/refero\/members\/[^/?]+$/, async (route) => {
    await route.fulfill({ json: { member: { id: 'tanaka@example.com', email: 'tanaka@example.com', role: 'viewer', updatedAt: '2026-11-02T00:00:00.000Z' } } })
  })
  await page.route(/.*\/api\/projects\/refero\/users(?:\?.*)?$/, async (route) => {
    await route.fulfill({ json: { users: [] } })
  })
  await page.goto('/projects/refero/members?teamId=core-team')

  await page.getByTestId('permission-role-select-tanaka-example-com').selectOption('viewer')
  const reloadError = page.getByTestId('permissions-reload-error')
  await expect(reloadError).toContainText('メンバーの最新の状態を読み込めませんでした。')
  await expect(page.getByTestId('permission-member-row-tanaka-example-com')).toBeVisible()
  await reloadError.getByRole('button', { name: '再読み込み' }).click()
  await expect(reloadError).toHaveCount(0)
})

test('Issue #872: a Project tab whose link names no single Project links to the Project list', async ({ page }) => {
  await prepareProjectTabs(page)
  await page.goto('/projects/missing-project/members')

  const notice = page.getByTestId('project-tab-target-missing')
  await expect(notice).toContainText('このリンクからはプロジェクトを特定できません。')
  await expect(notice.getByRole('link', { name: 'プロジェクト一覧を開く' })).toHaveAttribute('href', '/projects')
  await page.goto('/projects/missing-project/budget')
  await expect(page.getByTestId('project-tab-target-missing')).toBeVisible()
})
