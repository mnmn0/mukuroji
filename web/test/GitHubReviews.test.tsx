import { afterEach, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { readPullRequestInbox, saveGitHubRepositoryLink } from '../src/features/github-reviews/api/githubReviews'
import { githubReviewTeamsFixture, repositoryLinksFixture, toReviewInboxFixture } from '../src/features/github-reviews/fixtures'
import { GitHubLoginPanel } from '../src/features/github-reviews/ui/GitHubLoginPanel'
import { GitHubRepositoryLinksPanel } from '../src/features/github-reviews/ui/GitHubRepositoryLinksPanel'
import { createTranslator } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/** Callback that ignores its call. */
const noop = () => undefined

test('reads the inbox and rejects a pull request link outside GitHub', async () => {
  const requests: string[] = []
  let body: unknown = toReviewInboxFixture
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    requests.push(String(input))
    return new Response(JSON.stringify(body), { status: 200 })
  }, { preconnect: originalFetch.preconnect })
  expect((await readPullRequestInbox('token', 'to-review')).items.map((item) => item.number)).toEqual([12, 5, 31])
  expect(requests[0]).toContain('/me/pull-requests?view=to-review')
  body = { ...toReviewInboxFixture, items: [{ ...toReviewInboxFixture.items[0], url: 'https://evil.example/x' }] }
  await expect(readPullRequestInbox('token', 'to-review')).rejects.toMatchObject({ status: 502 })
})

test('sends the revision the administrator saw when moving a link', async () => {
  let sent: { url: string, body: unknown } | undefined
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    sent = { url: String(input), body: JSON.parse(String(init?.body)) }
    return new Response(JSON.stringify({ ...repositoryLinksFixture.repositories[0], teamId: 'web-team', revision: 2 }), { status: 200 })
  }, { preconnect: originalFetch.preconnect })
  const link = await saveGitHubRepositoryLink('token', '42', { teamId: 'web-team', expectedRevision: 1 }, { idempotencyKey: 'k', correlationId: 'c' })
  expect(link).toMatchObject({ teamId: 'web-team', revision: 2 })
  expect(sent?.url).toContain('/workspace/github/repositories/42')
  expect(sent?.body).toEqual({ teamId: 'web-team', expectedRevision: 1 })
})

test('renders the GitHub settings panels', () => {
  const t = createTranslator('ja')
  const login = renderToStaticMarkup(
    <GitHubLoginPanel githubLogin="demo-user" hasLoadError={false} isLoading={false} operationError="login-taken" t={t} onReload={noop} onRemove={noop} onSave={async () => true} />,
  )
  expect(login).toContain('demo-user')
  expect(login).toContain('別のメンバーが登録しています')
  const links = renderToStaticMarkup(
    <GitHubRepositoryLinksPanel hasLoadError={false} isLoading={false} listing={repositoryLinksFixture} t={t} teams={githubReviewTeamsFixture} onLink={noop} onReload={noop} onUnlink={noop} />,
  )
  expect(links).toContain('acme/app')
  expect(links).toContain('紐付けを外す')
  expect(links).toContain('非公開')
})
