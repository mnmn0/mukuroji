import { afterEach, expect, test } from 'bun:test'
import type { EnterprisePermissionId, EnterpriseRoleAssignment, WorkspaceSearchResult } from '@mukuroji/contracts'
import type { AuthenticatedDeveloperCredential } from '../modules/developer-platform/application/ports'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import { InMemoryGitHubActivityStore, InMemoryGitHubIntegrationStore } from '../modules/github-integration'
import { toGitHubActivityRecord } from '../modules/github-integration/domain/activity'
import { InMemorySlackIngestStore } from '../modules/slack-ingest/adapter-out/in-memory/in-memory-slack-ingest-store'
import type { WorkspaceSearchClient, WorkspaceSearchQueryInput } from '../modules/workspace-search/workspace-search'
import { createCanonicalPublicAskService } from './routes/workspace-ask-routes'
import { createApiTestHarness } from './test-support/api-test-harness'

const {
  app,
  configureFakeProjectClients,
  getTestAppDependencies,
  resetTestApp,
  runWithTestAppDependencies,
  setTestAppDependencies,
  withTestEnvironment,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

/** Workspace the test token signs in to. */
const WORKSPACE_ID = 'user#demo@example.com'

/** Audit context of channel mapping writes. */
const audit = { context: { actor: 'admin' }, now: new Date().toISOString() }

/**
 * Posts a question to the candidate route with the test token.
 *
 * @param question - Question.
 * @returns The response.
 */
async function ask(question: unknown): Promise<Response> {
  return await app.request('/api/ask/candidates', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ question }),
  })
}

/**
 * Replaces Workspace search with a fake that answers every term with the same hits.
 *
 * @param results - Hits returned for each term.
 * @param keywords - Receives each searched keyword.
 * @returns The fake client.
 */
function createSearch(results: { entityType: 'work-item', id: string, teamId: string, title: string, body?: string }[], keywords: string[]): WorkspaceSearchClient {
  const existing = getTestAppDependencies().workItems.workspaceSearch
  return {
    ...existing,
    async search(input: WorkspaceSearchQueryInput) {
      keywords.push(input.filters?.keyword ?? '')
      return {
        schemaVersion: 1,
        results: results.map((result) => ({
          ...result,
          url: `/teams/${result.teamId}/issues?issueId=x`,
          highlights: [],
          updatedAt: '2026-11-28T00:00:00.000Z',
        })),
      }
    },
  }
}

/**
 * Stores a Slack channel mapped to a Team with one message.
 *
 * @param store - Store.
 * @param channelId - Channel ID.
 * @param teamId - Team the channel is mapped to.
 * @param text - Message text.
 * @param permalink - Stored permalink, a Slack link unless a test overrides it.
 */
async function seedSlack(
  store: InMemorySlackIngestStore,
  channelId: string,
  teamId: string,
  text: string,
  permalink = `https://example.slack.com/archives/${channelId}/p1`,
): Promise<void> {
  const ts = `${Math.floor(Date.now() / 1000) - 3_600}.000100`
  await store.recordMembership(WORKSPACE_ID, { channelId, name: channelId.toLowerCase(), isPrivate: false, membership: 'joined', now: audit.now })
  await store.setChannelTarget(WORKSPACE_ID, channelId, { kind: 'team', teamId }, 0, audit)
  await store.putMessage(WORKSPACE_ID, {
    channelId, ts, userId: 'U012345678', text, version: ts, keys: [], permalink, expiresAt: 9_999_999_999,
  }, 1, 0)
}

test('rejects an empty question and a missing token', async () => {
  configureFakeProjectClients(true)
  const empty = await ask('   ')
  expect(empty.status).toBe(400)
  expect(await empty.json()).toMatchObject({ code: 'InvalidAskRequest' })
  const anonymous = await app.request('/api/ask/candidates', { method: 'POST', body: '{"question":"x"}' })
  expect(anonymous.status).toBe(401)
})

test('finds Work Items through search and Slack messages only in readable channels', async () => {
  configureFakeProjectClients(true)
  const keywords: string[] = []
  const store = new InMemorySlackIngestStore()
  await seedSlack(store, 'C0VISIBLE1', 'core-team', 'ログイン画面の修正は明日リリース')
  await seedSlack(store, 'C0HIDDEN01', 'other-team', 'ログイン 別 Team の話')
  const slackIngest = getTestAppDependencies().developerPlatform.slackIngest
  setTestAppDependencies({
    workspaceSearch: createSearch([{
      entityType: 'work-item',
      id: 'team/core-team/issue/work-item-1',
      teamId: 'core-team',
      title: 'Login fix',
      body: 'ログイン画面が固まる',
    }], keywords),
    slackIngest: { ...slackIngest, store },
  })

  const response = await ask('ログイン画面はいつリリースされる？')
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('private, no-store')
  const body: unknown = await response.json()
  const text = JSON.stringify(body)
  expect(keywords.length).toBeGreaterThan(0)
  expect(body).toMatchObject({
    schemaVersion: 1,
    terms: expect.arrayContaining(['ログイン画面']),
    candidates: expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ type: 'work-item', teamId: 'core-team', workItemId: 'work-item-1' }) }),
      expect.objectContaining({
        source: expect.objectContaining({ type: 'slack-message', channelId: 'C0VISIBLE1', expectedRevision: 1 }),
        href: '/teams/core-team/overview',
        externalUrl: 'https://example.slack.com/archives/C0VISIBLE1/p1',
      }),
    ]),
  })
  // The channel mapped to a Team the caller cannot read is left out.
  expect(text).not.toContain('C0HIDDEN01')
})

test('drops a stored permalink that is not a Slack link', async () => {
  configureFakeProjectClients(true)
  const store = new InMemorySlackIngestStore()
  await seedSlack(store, 'C0VISIBLE1', 'core-team', 'ログイン画面の修正', 'https://slack.com.attacker.example/archives/C0VISIBLE1/p1')
  const slackIngest = getTestAppDependencies().developerPlatform.slackIngest
  setTestAppDependencies({ workspaceSearch: createSearch([], []), slackIngest: { ...slackIngest, store } })

  const response = await ask('ログイン画面')
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  const text = JSON.stringify(body)
  expect(body).toMatchObject({
    candidates: [expect.objectContaining({ source: expect.objectContaining({ type: 'slack-message', channelId: 'C0VISIBLE1' }) })],
  })
  expect(text).not.toContain('attacker')
})

/**
 * Creates an Enterprise identity whose only grant is one custom role at the refero Project.
 *
 * @param permissions - Permissions of the role.
 * @returns Enterprise identity client.
 */
async function createProjectRoleIdentity(permissions: EnterprisePermissionId[]) {
  const identity = new InMemoryEnterpriseIdentityClient()
  const now = '2026-11-29T00:00:00.000Z'
  await identity.putCustomRole({
    workspaceId: WORKSPACE_ID, roleId: 'custom:reader', name: 'reader', permissions,
    guestAssignable: false, revision: 1, createdAt: now, updatedAt: now,
  })
  return new Proxy(identity, {
    get(target, property, receiver) {
      if (property === 'getSnapshot') {
        return async (workspaceId: string) => {
          const snapshot = await target.getSnapshot(workspaceId)
          const assignment: EnterpriseRoleAssignment = {
            workspaceId: WORKSPACE_ID,
            assignmentId: 'reader-assignment',
            principalKind: 'member',
            principalId: 'demo@example.com',
            roleId: 'custom:reader',
            scope: { workspaceId: WORKSPACE_ID, kind: 'project', targetId: 'refero' },
            source: 'direct',
          }
          return { ...snapshot, roleAssignments: [assignment] }
        }
      }
      const value = Reflect.get(target, property, target)
      // Binding to the proxy keeps the patched reads visible to combined reads.
      return typeof value === 'function' ? value.bind(receiver) : value
    },
  })
}

test('a Document-only role never reads Work Items through the Public API', async () => {
  configureFakeProjectClients(true, {
    directoryId: WORKSPACE_ID,
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
    role: 'viewer',
    workspaceRole: 'member',
  })
  const credential: AuthenticatedDeveloperCredential = {
    kind: 'api-key', workspaceId: WORKSPACE_ID, credentialId: 'agent-key', subjectUserId: 'demo@example.com', scopes: ['work-items:read'],
  }
  /**
   * Asks through the Public API with one Project-scoped role.
   *
   * @param permissions - Permissions of the role.
   * @returns Candidate source types.
   */
  const askWith = async (permissions: EnterprisePermissionId[]) => {
    setTestAppDependencies({
      enterpriseIdentity: await createProjectRoleIdentity(permissions),
      workspaceSearch: createSearch([{ entityType: 'work-item', id: 'team/core-team/issue/task-1', teamId: 'core-team', title: 'Login fix' }], []),
      slackIngest: { ...getTestAppDependencies().developerPlatform.slackIngest, store: new InMemorySlackIngestStore() },
    })
    const result = await runWithTestAppDependencies(() => createCanonicalPublicAskService().findCandidates(credential, 'ログイン画面'))
    return result.candidates.map((candidate) => candidate.source.type)
  }

  expect(await askWith(['documents.read'])).toEqual([])
  expect(await askWith(['work-items.read'])).toEqual(['work-item'])
})

test('the Web route reads Work Items through a Project-scoped Enterprise role', async () => {
  configureFakeProjectClients(true, {
    directoryId: WORKSPACE_ID,
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
    role: 'viewer',
    workspaceRole: 'member',
  })
  /**
   * Asks through the Web route with one Project-scoped role.
   *
   * @param permissions - Permissions of the role.
   * @returns Candidate source types.
   */
  const askWith = async (permissions: EnterprisePermissionId[]) => {
    setTestAppDependencies({
      enterpriseIdentity: await createProjectRoleIdentity(permissions),
      workspaceSearch: createSearch([{ entityType: 'work-item', id: 'team/core-team/issue/task-1', teamId: 'core-team', title: 'Login fix' }], []),
      slackIngest: { ...getTestAppDependencies().developerPlatform.slackIngest, store: new InMemorySlackIngestStore() },
    })
    const response = await ask('ログイン画面')
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    const candidates = typeof body === 'object' && body !== null && 'candidates' in body && Array.isArray(body.candidates)
      ? body.candidates
      : []
    return candidates.map((candidate: unknown) => JSON.stringify(candidate).includes('"type":"work-item"') ? 'work-item' : 'other')
  }

  expect(await askWith(['work-items.read'])).toEqual(['work-item'])
  expect(await askWith(['documents.read'])).toEqual([])
})

test('a service account reads only the source kinds its own role grants', async () => {
  configureFakeProjectClients(true, { directoryId: WORKSPACE_ID })
  /**
   * Asks through the Web route with a service account holding the given permissions.
   *
   * @param permissions - Permissions of the account's Workspace role.
   * @returns The response.
   */
  const askWith = async (permissions: EnterprisePermissionId[]) => {
    const identity = new InMemoryEnterpriseIdentityClient()
    const now = new Date().toISOString()
    const accountId = `reader-${permissions.join('-').replaceAll('.', '-')}`
    await identity.putCustomRole({
      workspaceId: WORKSPACE_ID, roleId: 'custom:service-reader', name: 'service reader',
      permissions: ['service-accounts.use', ...permissions], guestAssignable: false, revision: 1, createdAt: now, updatedAt: now,
    })
    const issued = await identity.createServiceAccountWithToken({
      workspaceId: WORKSPACE_ID,
      accountId,
      displayName: 'Reader',
      permissions: ['service-accounts.use', ...permissions],
      roleId: 'custom:service-reader',
      scope: { workspaceId: WORKSPACE_ID, kind: 'workspace' },
      credentialLifetimeDays: 30,
      allowedSourceCidrs: [],
      status: 'active',
      credentialGeneration: 0,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }, `create-${accountId}`, `create-${accountId}-fingerprint`)
    setTestAppDependencies({
      enterpriseIdentity: identity,
      workspaceSearch: createSearch([{ entityType: 'work-item', id: 'team/core-team/issue/task-1', teamId: 'core-team', title: 'Login fix' }], []),
      slackIngest: { ...getTestAppDependencies().developerPlatform.slackIngest, store: new InMemorySlackIngestStore() },
    })
    return await app.request('/api/ask/candidates', {
      method: 'POST',
      headers: { Authorization: `Bearer ${issued.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'ログイン画面' }),
    })
  }

  await withTestEnvironment({ MUKUROJI_WORKSPACE_DIRECTORY_ID: WORKSPACE_ID }, async () => {
    const teamsOnly = await askWith(['workspace.read', 'teams.read'])
    expect(teamsOnly.status).toBe(403)
    const reader = await askWith(['workspace.read', 'teams.read', 'work-items.read'])
    expect(reader.status).toBe(200)
    expect(JSON.stringify(await reader.json())).toContain('"type":"work-item"')
  })
})

test('follows a search continuation and reports a search that stopped early', async () => {
  configureFakeProjectClients(true)
  const existing = getTestAppDependencies().workItems.workspaceSearch
  /**
   * Replaces Workspace search with pages that match only after some empty pages.
   *
   * @param emptyPages - Empty pages, each with a cursor, before the page with a match.
   * @returns Cursors the route sent.
   */
  const useSearch = (emptyPages: number) => {
    const cursors: (string | undefined)[] = []
    setTestAppDependencies({
      workspaceSearch: {
        ...existing,
        async search(input: WorkspaceSearchQueryInput) {
          cursors.push(input.cursor)
          const index = input.cursor === undefined ? 0 : Number(input.cursor)
          if (index < emptyPages) return { schemaVersion: 1, results: [], nextCursor: String(index + 1) }
          return {
            schemaVersion: 1,
            results: [{
              entityType: 'work-item', id: 'team/core-team/issue/work-item-1', teamId: 'core-team', title: 'Login fix',
              url: '/teams/core-team/issues?issueId=x', highlights: [], updatedAt: '2026-11-28T00:00:00.000Z',
            }],
          }
        },
      },
      slackIngest: { ...getTestAppDependencies().developerPlatform.slackIngest, store: new InMemorySlackIngestStore() },
    })
    return cursors
  }

  const cursors = useSearch(1)
  const found = await ask('ログイン画面')
  expect(found.status).toBe(200)
  const foundBody: unknown = await found.json()
  expect(JSON.stringify(foundBody)).toContain('"type":"work-item"')
  expect(foundBody).not.toHaveProperty('incomplete')
  expect(cursors).toContain('1')

  useSearch(10)
  const stopped = await ask('ログイン画面')
  expect(stopped.status).toBe(200)
  expect(await stopped.json()).toMatchObject({ candidates: [], incomplete: true })
})

test('shows the excerpt of the canonical read, not the search index body', async () => {
  configureFakeProjectClients(true)
  const keywords: string[] = []
  const slackIngest = getTestAppDependencies().developerPlatform.slackIngest
  setTestAppDependencies({
    workspaceSearch: createSearch([{
      entityType: 'work-item',
      id: 'team/core-team/issue/work-item-1',
      teamId: 'core-team',
      title: 'Login fix',
      body: '索引に残った古い本文',
    }], keywords),
    slackIngest: { ...slackIngest, store: new InMemorySlackIngestStore() },
  })

  const response = await ask('ログイン画面')
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  // Serialize before matching: Bun's asymmetric matchers can leave the matched value unusable.
  const text = JSON.stringify(body)
  expect(body).toMatchObject({
    candidates: expect.arrayContaining([
      expect.objectContaining({ source: expect.objectContaining({ type: 'work-item', workItemId: 'work-item-1' }) }),
    ]),
  })
  expect(text).not.toContain('索引に残った古い本文')
})

test('reports a search that reached its result limit with matches left as stopped early', async () => {
  configureFakeProjectClients(true)
  const existing = getTestAppDependencies().workItems.workspaceSearch
  setTestAppDependencies({
    workspaceSearch: {
      ...existing,
      async search(input: WorkspaceSearchQueryInput) {
        const limit = input.limit ?? 10
        return {
          schemaVersion: 1,
          results: Array.from({ length: limit }, (_, index): WorkspaceSearchResult => ({
            entityType: 'work-item',
            id: `team/core-team/issue/work-item-${index + 1}`,
            teamId: 'core-team',
            title: `Login fix ${index + 1}`,
            url: '/teams/core-team/issues?issueId=x',
            highlights: [],
            updatedAt: '2026-11-28T00:00:00.000Z',
          })),
          nextCursor: 'more',
        }
      },
    },
    slackIngest: { ...getTestAppDependencies().developerPlatform.slackIngest, store: new InMemorySlackIngestStore() },
  })

  const response = await ask('ログイン画面')
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ incomplete: true })
})

/**
 * Stores a repository linked to a Team with one pull request that mentions a key.
 *
 * @param store - Repository links.
 * @param activity - Ingested copies.
 * @param repositoryId - Repository ID.
 * @param teamId - Linked Team.
 * @param number - Pull request number.
 * @param title - Pull request title.
 * @param url - Stored GitHub link.
 */
async function seedGitHub(
  store: InMemoryGitHubIntegrationStore,
  activity: InMemoryGitHubActivityStore,
  repositoryId: string,
  teamId: string,
  number: number,
  title: string,
  url = `https://github.com/acme/app${repositoryId}/pull/${number}`,
): Promise<void> {
  const now = new Date().toISOString()
  await store.saveRepositoryLink({
    workspaceId: WORKSPACE_ID,
    record: {
      installationId: '7',
      repositoryId,
      repository: `acme/app${repositoryId}`,
      private: true,
      teamId,
      revision: 1,
      linkedAt: now,
    },
  })
  await activity.putActivity(WORKSPACE_ID, toGitHubActivityRecord({
    repositoryId,
    repository: `acme/app${repositoryId}`,
    itemType: 'issue',
    itemId: String(number),
    kind: 'pull-request',
    number,
    title,
    text: 'Fixes the frozen login screen.',
    url,
    state: 'open',
    updatedAt: now,
    syncedAt: now,
  }, new Map()), 1)
}

test('finds the GitHub pull requests of a named key only in repositories linked to a readable Team', async () => {
  configureFakeProjectClients(true, {
    directoryId: WORKSPACE_ID,
    workItemKeyLocations: { 'CORE-7': { key: 'CORE-7', teamId: 'core-team', workItemId: 'onboarding-friction' } },
    detailKeys: { 'onboarding-friction': 'CORE-7' },
  })
  const store = new InMemoryGitHubIntegrationStore()
  const activity = InMemoryGitHubActivityStore.forLinks(store)
  await seedGitHub(store, activity, '42', 'core-team', 9, 'Fix CORE-7 login')
  await seedGitHub(store, activity, '43', 'other-team', 10, 'CORE-7 in a hidden repository')
  await seedGitHub(store, activity, '44', 'core-team', 11, 'CORE-7 with a strange link', 'https://github.com.attacker.example/x')
  const integration = getTestAppDependencies().workItems.githubIntegration
  const slackIngest = getTestAppDependencies().developerPlatform.slackIngest
  setTestAppDependencies({
    workspaceSearch: createSearch([], []),
    slackIngest: { ...slackIngest, store: new InMemorySlackIngestStore() },
    githubIntegration: { ...integration, store, activity: { ...integration.activity, store: activity } },
  })

  const response = await ask('CORE-7 のログインはどうなった?')
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  // Bun's asymmetric matchers rewrite the matched value, so serialize it first.
  const text = JSON.stringify(body)
  expect(body).toMatchObject({
    workItemKey: 'CORE-7',
    candidates: expect.arrayContaining([
      expect.objectContaining({
        source: { type: 'github-activity', repositoryId: '42', itemType: 'issue', itemId: '9', expectedRevision: 1 },
        title: 'acme/app42#9 Fix CORE-7 login',
        href: '/teams/core-team/overview',
        externalUrl: 'https://github.com/acme/app42/pull/9',
      }),
    ]),
  })
  // The repository linked to a Team the caller cannot read is left out.
  expect(text).not.toContain('hidden repository')
  // A stored link that is not a GitHub link is never shown.
  expect(text).toContain('acme/app44#11')
  expect(text).not.toContain('attacker')
  // The item's state leads its excerpt, so an agent answering from it sees the outcome.
  expect(text).toContain('State: open')
})

test('returns the timeline of a named key with every member\'s recorded time', async () => {
  configureFakeProjectClients(true, {
    directoryId: WORKSPACE_ID,
    workItemKeyLocations: { 'CORE-7': { key: 'CORE-7', teamId: 'core-team', workItemId: 'onboarding-friction' } },
    detailKeys: { 'onboarding-friction': 'CORE-7' },
  })
  const store = new InMemoryGitHubIntegrationStore()
  const activity = InMemoryGitHubActivityStore.forLinks(store)
  await seedGitHub(store, activity, '42', 'core-team', 9, 'Fix CORE-7 login')
  const integration = getTestAppDependencies().workItems.githubIntegration
  const slackIngest = getTestAppDependencies().developerPlatform.slackIngest
  setTestAppDependencies({
    workspaceSearch: createSearch([], []),
    slackIngest: { ...slackIngest, store: new InMemorySlackIngestStore() },
    githubIntegration: { ...integration, store, activity: { ...integration.activity, store: activity } },
  })
  // One reference instant, so the entry lasts exactly 60 minutes.
  const referenceTime = Date.now()
  const startAt = new Date(referenceTime - 2 * 3_600_000).toISOString()
  const endAt = new Date(referenceTime - 3_600_000).toISOString()
  const recorded = await app.request('/api/teams/core-team/time-entries', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ workItemId: 'onboarding-friction', startAt, endAt, billable: false, currency: 'USD' }),
  })
  expect(recorded.status).toBe(201)

  const response = await ask('CORE-7 の状況は?')
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  const text = JSON.stringify(body)
  expect(body).toMatchObject({
    workItemKey: 'CORE-7',
    timeline: {
      effort: { recordedMinutes: 60, entryCount: 1 },
      agentRuns: { count: 0 },
    },
  })
  expect(text).toContain('"kind":"work-item-created"')
  expect(text).toContain('"kind":"github-activity"')
})

test('a role that reads Work Items but not Teams\' time gets the timeline without the recorded time', async () => {
  const keyed = {
    directoryId: WORKSPACE_ID,
    workItemKeyLocations: { 'CORE-7': { key: 'CORE-7', teamId: 'core-team', workItemId: 'onboarding-friction' } },
    detailKeys: { 'onboarding-friction': 'CORE-7' },
  }
  configureFakeProjectClients(true, keyed)
  const slackIngest = getTestAppDependencies().developerPlatform.slackIngest
  // One reference instant, so the entry lasts exactly 60 minutes.
  const referenceTime = Date.now()
  const startAt = new Date(referenceTime - 2 * 3_600_000).toISOString()
  const endAt = new Date(referenceTime - 3_600_000).toISOString()
  const recorded = await app.request('/api/teams/core-team/time-entries', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ workItemId: 'onboarding-friction', startAt, endAt, billable: false, currency: 'USD' }),
  })
  expect(recorded.status).toBe(201)
  configureFakeProjectClients(true, {
    ...keyed,
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
    role: 'viewer',
    workspaceRole: 'member',
  })
  /**
   * Asks for the key's timeline with one Project-scoped role.
   *
   * @param permissions - Permissions of the role.
   * @returns The timeline as JSON text.
   */
  const askWith = async (permissions: EnterprisePermissionId[]) => {
    setTestAppDependencies({
      enterpriseIdentity: await createProjectRoleIdentity(permissions),
      workspaceSearch: createSearch([], []),
      slackIngest: { ...slackIngest, store: new InMemorySlackIngestStore() },
    })
    const response = await ask('CORE-7 の状況は?')
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    return JSON.stringify(typeof body === 'object' && body !== null && 'timeline' in body ? body.timeline : null)
  }

  const withoutTime = await askWith(['work-items.read'])
  expect(withoutTime).toContain('"kind":"work-item-created"')
  expect(withoutTime).not.toContain('recordedMinutes')
  expect(await askWith(['work-items.read', 'teams.read'])).toContain('"recordedMinutes":60')
})

test('a question without a key returns no timeline', async () => {
  configureFakeProjectClients(true)
  const slackIngest = getTestAppDependencies().developerPlatform.slackIngest
  setTestAppDependencies({
    workspaceSearch: createSearch([], []),
    slackIngest: { ...slackIngest, store: new InMemorySlackIngestStore() },
  })
  const response = await ask('ログインの状況は?')
  const body: unknown = await response.json()
  expect(JSON.stringify(body)).not.toContain('timeline')
})
