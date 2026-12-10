import type { Meta, StoryObj } from '@storybook/react-vite'
import { MemoryRouter } from 'react-router'
import { expect, within } from 'storybook/test'
import { SWRConfig } from 'swr'
import type { CurrentUser } from '../../auth/api'
import { clearAuthSession, saveAuthSession } from '../../auth/session'
import { projectDirectoryFixtures } from '../../projects/fixtures'
import { teamWorkItemConfigurationFixture } from '../../work-items/fixtures'
import { requestFormFixture } from '../../requests/fixtures'
import { RequestFormsPage } from './RequestFormsPage'

/** Request forms page Story が再現する API / permission 状態です。 */
type RequestFormsStoryScenario =
  | 'member'
  | 'forms-admin'
  | 'loading'
  | 'forms-error'
  | 'directory-error'

const storyAccessToken = 'storybook-request-forms-token'

/**
 * Request forms page の Storybook metadata です。
 */
const meta = {
  title: 'Application/Requests/Forms Page',
  component: RequestFormsPage,
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story, context) => (
      <SWRConfig value={{ dedupingInterval: 0, provider: () => new Map() }}>
        <MemoryRouter initialEntries={[
          typeof context.parameters.requestRoute === 'string'
            ? context.parameters.requestRoute
            : '/request-forms',
        ]}>
          <Story />
        </MemoryRouter>
      </SWRConfig>
    ),
  ],
} satisfies Meta<typeof RequestFormsPage>

/**
 * Request forms page の Storybook metadata です。
 */
export default meta

/**
 * Request forms page stories の型です。
 */
type Story = StoryObj<typeof meta>

/**
 * Form 管理権限を持たない member に出す案内です。
 */
export const Member: Story = {
  beforeEach: () => installRequestFormsStory('member'),
}

/**
 * Form 管理権限を持つ admin の forms 表示です。
 */
export const FormsAdministrator: Story = {
  beforeEach: () => installRequestFormsStory('forms-admin'),
}

/**
 * 認証済み Workspace shell の初期 loading 表示です。
 */
export const Loading: Story = {
  beforeEach: () => installRequestFormsStory('loading'),
}

/**
 * Form 一覧 API が失敗したときの error 表示です。
 */
export const FormsError: Story = {
  beforeEach: () => installRequestFormsStory('forms-error'),
}

/**
 * A Team manager whose Team list failed to load sees the error and a retry, not a missing-permission notice.
 */
export const TeamsLoadError: Story = {
  beforeEach: () => installRequestFormsStory('directory-error'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByText(/Team を読み込めませんでした|Could not load the Teams/u)).toBeVisible()
    await expect(canvas.queryByText(/依頼フォームを管理する権限がありません|You cannot manage request forms/u)).toBeNull()
  },
}

/**
 * Signs in a story session and answers the page's API calls for one scenario.
 *
 * @param scenario - Permission and API state to reproduce.
 * @returns Cleanup that restores fetch and clears the session.
 */
function installRequestFormsStory(scenario: RequestFormsStoryScenario) {
  const originalFetch = globalThis.fetch

  saveAuthSession({
    accessToken: storyAccessToken,
    expiresAt: Date.now() + 60 * 60 * 1_000,
    remember: false,
    tokenType: 'Bearer',
  })

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      globalThis.location.origin,
    )

    if (url.pathname === '/api/auth/me') {
      if (scenario === 'loading') return new Promise<Response>(() => undefined)
      return jsonResponse(createStoryUser(scenario === 'member' || scenario === 'directory-error' ? 'member' : 'admin'))
    }

    if (url.pathname === '/api/teams/projects') {
      return scenario === 'directory-error'
        ? jsonResponse({ message: 'Team を読み込めませんでした。' }, 503)
        : jsonResponse({ teams: projectDirectoryFixtures })
    }

    if (url.pathname === '/api/request-forms/management-scopes') {
      return jsonResponse({
        teamIds: scenario === 'directory-error' ? ['core-team'] : [],
        workspace: false,
      })
    }

    if (url.pathname === '/api/request-forms') {
      return scenario === 'forms-error'
        ? jsonResponse({ message: 'フォームを読み込めませんでした。' }, 503)
        : jsonResponse({ forms: [requestFormFixture] })
    }

    if (url.pathname === `/api/request-forms/${requestFormFixture.id}`) {
      return jsonResponse(requestFormFixture)
    }

    if (url.pathname === '/api/teams/core-team/work-item-configuration') {
      return jsonResponse({ configuration: teamWorkItemConfigurationFixture })
    }

    return jsonResponse({ message: `Unexpected Storybook request: ${url.pathname}` }, 404)
  }) as typeof fetch

  return () => {
    globalThis.fetch = originalFetch
    clearAuthSession()
  }
}

/**
 * Builds the signed-in user returned by the story's `/api/auth/me` response.
 *
 * @param role - Workspace role of the story user.
 * @returns A current-user payload.
 */
function createStoryUser(role: CurrentUser['workspaceRole']): CurrentUser {
  return {
    attributes: {
      email: role === 'admin' ? 'admin@example.com' : 'member@example.com',
      name: role === 'admin' ? 'Request administrator' : 'Request member',
    },
    groups: [],
    isSystemAdmin: false,
    username: `storybook-${role}`,
    workspaceMemberStatus: 'active',
    workspaceRole: role,
  }
}

/**
 * Wraps a value in a JSON fetch response.
 *
 * @param value - Response body.
 * @param status - HTTP status code.
 * @returns The JSON response.
 */
function jsonResponse(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json' },
    status,
  })
}
