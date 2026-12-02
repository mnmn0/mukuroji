import { afterEach, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { listWorkItemGitHubActivity } from '../src/features/github-reviews/api/githubActivity'
import { readPullRequestInbox, saveGitHubRepositoryLink } from '../src/features/github-reviews/api/githubReviews'
import {
  githubReviewTeamsFixture,
  repositoryLinksFixture,
  toReviewInboxFixture,
  workItemGitHubActivityFixture,
} from '../src/features/github-reviews/fixtures'
import { formatDocumentPaths, keepCurrentLinkDrafts, splitDocumentPaths } from '../src/features/github-reviews/model/linkDrafts'
import { GitHubLoginPanel } from '../src/features/github-reviews/ui/GitHubLoginPanel'
import { GitHubRepositoryLinksPanel } from '../src/features/github-reviews/ui/GitHubRepositoryLinksPanel'
import { WorkItemGitHubActivityPanel } from '../src/features/github-reviews/ui/WorkItemGitHubActivityPanel'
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
  expect(links).toContain('Refero')
  expect(links).toContain('>docs/**</textarea>')
})

test('reads a Work Item\'s GitHub activity and rejects a response with an item that does not link to GitHub', async () => {
  const requests: string[] = []
  let body: unknown = workItemGitHubActivityFixture
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    requests.push(String(input))
    return new Response(JSON.stringify(body), { status: 200 })
  }, { preconnect: originalFetch.preconnect })
  const activity = await listWorkItemGitHubActivity('token', 'core-team', 'onboarding-friction')
  expect(requests[0]).toContain('/teams/core-team/issues/onboarding-friction/github-activity')
  expect(activity.items.map((item) => item.url)).toEqual(workItemGitHubActivityFixture.items.map((item) => item.url))
  expect(activity.truncated).toBe(true)
  body = { ...workItemGitHubActivityFixture, items: [...workItemGitHubActivityFixture.items, { ...workItemGitHubActivityFixture.items[0], url: 'https://evil.example/x' }] }
  await expect(listWorkItemGitHubActivity('token', 'core-team', 'onboarding-friction')).rejects.toThrow()
})

test('renders a Work Item\'s GitHub activity with each item\'s kind and place', () => {
  const t = createTranslator('ja')
  const markup = renderToStaticMarkup(
    <WorkItemGitHubActivityPanel activity={workItemGitHubActivityFixture} formatDateTime={(value) => value.slice(0, 10)} hasLoadError={false} isLoading={false} t={t} onReload={noop} />,
  )
  expect(markup).toContain('CORE-7 Fix sign-in')
  expect(markup).toContain('acme/app #12')
  expect(markup).toContain('acme/app docs/sign-in.md')
  expect(markup).toContain('ドキュメント')
  // A comment has no title, so its link falls back to a visible name.
  expect(markup).toContain('GitHub で開く</a>')
  expect(markup).toContain('一部だけを表示')
  const empty = renderToStaticMarkup(
    <WorkItemGitHubActivityPanel activity={{ items: [] }} formatDateTime={(value) => value} hasLoadError={false} isLoading={false} t={t} onReload={noop} />,
  )
  expect(empty).toContain('このキーを含む GitHub の活動はまだありません')
  expect(empty).not.toContain('一部だけを表示')
  const emptyTruncated = renderToStaticMarkup(
    <WorkItemGitHubActivityPanel activity={{ items: [], truncated: true }} formatDateTime={(value) => value} hasLoadError={false} isLoading={false} t={t} onReload={noop} />,
  )
  expect(emptyTruncated).toContain('このキーを含む GitHub の活動はまだありません')
  expect(emptyTruncated).toContain('一部だけを表示')
})

test('drops a repository link draft once another administrator links or unlinks the repository', () => {
  const unlinked = { repositoryId: '43', repository: 'acme/lib', installationId: '7', private: false }
  const draft = { teamId: 'core-team', projectId: '', documentPaths: 'docs/**' }
  const drafts = { '43': draft }
  // The listing still shows what the draft began from, so the draft stays as it is.
  expect(keepCurrentLinkDrafts(drafts, [unlinked])).toBe(drafts)
  // Another administrator links it: the draft is forgotten, so a later unlink cannot revive it.
  const afterLink = keepCurrentLinkDrafts(drafts, [{ ...unlinked, teamId: 'core-team', revision: 1 }])
  expect(afterLink).toEqual({})
  expect(keepCurrentLinkDrafts(afterLink, [unlinked])).toEqual({})
  // A draft from a saved link goes once the link's revision moves on.
  const linkedDraft = { '43': { ...draft, baseRevision: 1 } }
  expect(keepCurrentLinkDrafts(linkedDraft, [{ ...unlinked, teamId: 'core-team', revision: 2 }])).toEqual({})
  expect(keepCurrentLinkDrafts(linkedDraft, [])).toEqual({})
})

test('edits document path patterns one per line, so a saved pattern with a comma stays whole', () => {
  const saved = ['docs/a, b.md', 'guides/**']
  const text = formatDocumentPaths(saved)
  expect(splitDocumentPaths(text)).toEqual(saved)
  // An added pattern keeps the saved ones as they were.
  expect(splitDocumentPaths(`${text}\ndocs/new.md`)).toEqual(['docs/a, b.md', 'guides/**', 'docs/new.md'])
  expect(splitDocumentPaths(' docs/**\r\n\n docs/** \n*.md')).toEqual(['docs/**', '*.md'])
})
