import { expect, test, type Page } from '@playwright/test'
import {
  SAVED_VIEW_SCHEMA_VERSION,
  SEARCH_SCHEMA_VERSION,
  type CreateSavedWorkspaceViewInput,
  type SavedWorkspaceView,
  type UpdateSavedWorkspaceViewInput,
  type WorkspaceSearchFilters,
  type WorkspaceSearchResult,
} from '@mukuroji/contracts'
import { projectDirectoryFixtures } from '../src/projects/fixtures'
import { teamWorkItemConfigurationFixture } from '../src/work-items/fixtures'

const authSession = {
  accessToken: 'test-access-token',
  expiresAt: Date.now() + 60 * 60 * 1000,
  remember: true,
  tokenType: 'Bearer',
}

const firstSearchResult = {
  assigneeUserId: 'demo@example.com',
  dueDate: '2026-07-20',
  entityType: 'work-item',
  highlights: [{
    field: 'title',
    fragments: [
      { matched: false, text: 'Workspace ' },
      { matched: true, text: 'launch' },
      { matched: false, text: ' review' },
    ],
  }],
  id: 'launch-review',
  projectId: 'refero',
  status: 'review',
  subtitle: 'Refero · Demo User',
  teamId: 'core-team',
  title: 'Workspace launch review',
  updatedAt: '2026-07-12T08:00:00.000Z',
  url: '/projects/refero/plan?teamId=core-team&issueId=launch-review&mode=list',
} satisfies WorkspaceSearchResult

const secondSearchResult = {
  creatorUserId: 'sato@example.com',
  entityType: 'comment',
  highlights: [{
    field: 'body',
    fragments: [
      { matched: false, text: 'Ready for ' },
      { matched: true, text: 'launch' },
    ],
  }],
  id: 'comment-2',
  parentId: 'team/core-team/issue/launch-review',
  projectId: 'refero',
  teamId: 'core-team',
  title: 'Launch approval comment',
  body: 'Ready for launch',
  updatedAt: '2026-07-12T09:00:00.000Z',
  url: '/projects/refero/plan?teamId=core-team&issueId=launch-review&mode=list#comment-comment-2',
} satisfies WorkspaceSearchResult

/**
 * SearchPage が使う認証・directory・search・saved view API を差し替えます。
 */
async function mockAuthenticatedSearchPage(page: Page) {
  const searchRequests: WorkspaceSearchFilters[] = []
  const savedViewMutations: Array<CreateSavedWorkspaceViewInput | UpdateSavedWorkspaceViewInput> = []
  const savedViews: SavedWorkspaceView[] = []

  await page.addInitScript((session) => {
    window.localStorage.setItem('mukuroji.locale', 'ja')
    window.localStorage.setItem('mukuroji.auth', JSON.stringify(session))
  }, authSession)

  await page.route('**/api/auth/me', async (route) => {
    await route.fulfill({
      json: {
        attributes: { email: 'demo@example.com', name: 'Demo User' },
        groups: ['mukuroji-system-admins'],
        isSystemAdmin: true,
        username: 'demo@example.com',
        workspaceMemberStatus: 'active',
        workspaceRole: 'owner',
      },
    })
  })

  await page.route('**/api/teams/projects**', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer test-access-token')
    await route.fulfill({ json: { teams: projectDirectoryFixtures } })
  })

  await page.route('**/api/projects/quick-access', async (route) => {
    await route.fulfill({ json: { items: [], revision: 0 } })
  })

  await page.route('**/api/teams/*/work-item-configuration', async (route) => {
    const teamId = decodeURIComponent(
      new URL(route.request().url()).pathname.split('/')[3] ?? '',
    )
    await route.fulfill({
      json: {
        configuration: {
          ...structuredClone(teamWorkItemConfigurationFixture),
          scopeId: teamId,
        },
      },
    })
  })

  await page.route('**/api/projects/*/members', async (route) => {
    await route.fulfill({
      json: {
        projectId: decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2) ?? ''),
        members: [{
          email: 'ada@example.com',
          id: 'member-ada',
          name: 'Ada Lovelace',
          role: 'member',
          updatedAt: '2026-07-12T09:00:00.000Z',
          workspaceStatus: 'active',
        }],
      },
    })
  })

  await page.route(/.*\/api\/search(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url())
    const encodedFilters = url.searchParams.get('filters')
    const filters = encodedFilters ? JSON.parse(encodedFilters) as WorkspaceSearchFilters : {}
    searchRequests.push(filters)
    const cursor = url.searchParams.get('cursor')

    await route.fulfill({
      json: {
        schemaVersion: SEARCH_SCHEMA_VERSION,
        results: cursor ? [secondSearchResult] : [firstSearchResult],
        ...(cursor ? {} : { nextCursor: 'search/page-2' }),
      },
    })
  })

  await page.route(/.*\/api\/saved-views(?:\/[^/?]+)?(?:\?.*)?$/, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const viewId = url.pathname.split('/').at(-1)

    if (request.method() === 'GET') {
      await route.fulfill({ json: { views: savedViews } })
      return
    }

    if (request.method() === 'POST') {
      const input = request.postDataJSON() as CreateSavedWorkspaceViewInput
      savedViewMutations.push(input)
      const view = createSavedView('saved-launch-view', input)
      savedViews.push(view)
      await route.fulfill({ status: 201, json: view })
      return
    }

    if (request.method() === 'PATCH') {
      const input = request.postDataJSON() as UpdateSavedWorkspaceViewInput
      savedViewMutations.push(input)
      const view = savedViews.find((candidate) => candidate.id === viewId)
      if (!view) {
        await route.fulfill({ status: 404, json: { message: 'missing' } })
        return
      }
      Object.assign(view, {
        favorite: input.favorite ?? view.favorite,
        isDefault: input.isDefault ?? view.isDefault,
        pinned: input.pinned ?? view.pinned,
        updatedAt: '2026-07-12T10:00:00.000Z',
      })
      await route.fulfill({ json: view })
      return
    }

    await route.fulfill({ status: 204 })
  })

  return { savedViewMutations, searchRequests }
}

test('Workspace search keeps the search field and results within a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 })
  await mockAuthenticatedSearchPage(page)
  await page.goto('/search?v=1&q=launch&type=work-item')

  const input = page.getByTestId('workspace-search-input')
  await expect(input).toHaveValue('launch')
  await expect(page.getByText('Workspace launch review', { exact: true })).toBeVisible()
  const bounds = await input.boundingBox()
  expect(bounds).not.toBeNull()
  if (!bounds) throw new Error('The search field must be visible.')
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})

test('Workspace searchはURL state、highlight、cursor pageを復元する', async ({ page }) => {
  const state = await mockAuthenticatedSearchPage(page)
  await page.goto('/search?v=1&q=launch&type=work-item&status=review&layout=board&group=status&columns=title,status')

  await expect(page.getByRole('heading', { name: 'Workspace を横断検索' })).toBeVisible()
  await expect(page.getByTestId('workspace-search-input')).toHaveValue('launch')
  await expect(page.getByRole('button', { name: 'ボード', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('search-results-board')).toContainText('Workspace launch review')
  await expect(page.getByTestId('search-results-board').locator('mark')).toHaveText('launch')
  await expect.poll(() => state.searchRequests.some((filters) =>
    filters.keyword === 'launch' && filters.entityTypes?.includes('work-item') && filters.statuses?.includes('review'),
  )).toBe(true)

  await page.getByRole('button', { name: '続きを読み込む' }).click()
  await expect(page.getByTestId('search-results-board')).toContainText('Launch approval comment')
  await expect.poll(() => state.searchRequests.length).toBeGreaterThanOrEqual(2)
})

test('担当者・チーム・プロジェクトを名前から選んで絞り込める', async ({ page }) => {
  const state = await mockAuthenticatedSearchPage(page)
  await page.goto('/search?v=1&q=launch')

  await page.getByText('複合 filter').click()
  await page.getByTestId('search-team-filter').getByLabel('デザインチーム').click()
  await expect(page.getByTestId('search-team-filter').getByLabel('デザインチーム')).toBeChecked()
  await page.getByTestId('search-project-filter').getByLabel('名前・ID で絞り込む').fill('共通')
  await page.getByTestId('search-project-filter').getByLabel('共通ローンチ').click()
  await expect(page.getByTestId('search-project-filter').getByLabel('共通ローンチ')).toBeChecked()
  await page.getByTestId('search-assignee-filter').getByLabel('Ada Lovelace').click()
  await expect(page.getByTestId('search-assignee-filter').getByLabel('Ada Lovelace')).toBeChecked()

  await expect(page).toHaveURL(/team=design-team/)
  await expect(page).toHaveURL(/project=shared-launch/)
  await expect(page).toHaveURL(/assignee=member-ada/)
  await expect.poll(() => state.searchRequests.some((filters) =>
    filters.teamIds?.includes('design-team') &&
      filters.projectIds?.includes('shared-launch') &&
      filters.assigneeUserIds?.includes('member-ada'),
  )).toBe(true)

  await page.getByTestId('search-creator-filter').getByLabel('名前・ID で絞り込む').fill('legacy-user')
  await page.getByTestId('search-creator-filter').getByRole('button', { name: 'ID「legacy-user」で絞り込む' }).click()
  await expect(page).toHaveURL(/creator=legacy-user/)
})

test('メンバーの読み込みに失敗したら再取得できる', async ({ page }) => {
  await mockAuthenticatedSearchPage(page)
  let failMembers = true
  await page.route('**/api/projects/*/members', async (route) => {
    if (failMembers) {
      await route.fulfill({ status: 500, json: { message: 'temporary' } })
      return
    }
    await route.fallback()
  })
  await page.goto('/search?v=1&q=launch')

  await page.getByText('複合 filter').click()
  const assigneeFilter = page.getByTestId('search-assignee-filter')
  await expect(assigneeFilter).toContainText('一部のメンバーを読み込めませんでした')
  failMembers = false
  await assigneeFilter.getByRole('button', { name: 'メンバーを再取得' }).click()
  await expect(assigneeFilter.getByLabel('Ada Lovelace')).toBeVisible()
  await expect(assigneeFilter.getByRole('button', { name: 'メンバーを再取得' })).toHaveCount(0)
})

test('Saved viewを作成しfavorite preferenceを更新できる', async ({ page }) => {
  const state = await mockAuthenticatedSearchPage(page)
  await page.goto('/search?v=1&q=launch')

  await page.getByRole('button', { name: '現在の表示を保存' }).click()
  const form = page.getByTestId('saved-view-form')
  await form.getByLabel('View 名').fill('Launch review')
  await form.getByLabel('説明').fill('ローンチ確認用')
  await form.getByRole('button', { name: '保存', exact: true }).click()

  await expect(page.getByTestId('saved-view-list')).toContainText('Launch review')
  await expect(page).toHaveURL(/view=saved-launch-view/)
  await page.getByRole('button', { name: 'お気に入り', exact: true }).click()
  await expect.poll(() => state.savedViewMutations.some((input) => 'favorite' in input && input.favorite === true)).toBe(true)
  expect(state.savedViewMutations[0]).toEqual(expect.objectContaining({
    name: 'Launch review',
    visibility: 'personal',
  }))
})

function createSavedView(
  id: string,
  input: CreateSavedWorkspaceViewInput,
): SavedWorkspaceView {
  return {
    canEdit: true,
    createdAt: '2026-07-12T09:00:00.000Z',
    favorite: input.favorite ?? false,
    filters: input.filters,
    id,
    isDefault: input.isDefault ?? false,
    layout: input.layout,
    name: input.name,
    ownerUserId: 'demo@example.com',
    pinned: input.pinned ?? false,
    revision: 1,
    schemaVersion: SAVED_VIEW_SCHEMA_VERSION,
    updatedAt: '2026-07-12T09:00:00.000Z',
    visibility: input.visibility,
  }
}
