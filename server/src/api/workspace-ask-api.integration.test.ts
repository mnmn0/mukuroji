import { afterEach, expect, test } from 'bun:test'
import type { EnterprisePermissionId, EnterpriseRoleAssignment } from '@mukuroji/contracts'
import type { AuthenticatedDeveloperCredential } from '../modules/developer-platform/application/ports'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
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
  expect(JSON.stringify(body)).not.toContain('C0HIDDEN01')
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
  expect(body).toMatchObject({
    candidates: [expect.objectContaining({ source: expect.objectContaining({ type: 'slack-message', channelId: 'C0VISIBLE1' }) })],
  })
  expect(JSON.stringify(body)).not.toContain('attacker')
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
    get(target, property) {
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
      return typeof value === 'function' ? value.bind(target) : value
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
