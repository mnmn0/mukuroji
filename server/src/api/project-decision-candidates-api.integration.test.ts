import { afterEach, expect, test } from 'bun:test'
import { parseProjectDecisionCandidatesResponse } from '@mukuroji/contracts'
import { InMemoryGitHubActivityStore, InMemoryGitHubIntegrationStore } from '../modules/github-integration'
import { githubDocumentItemId, toGitHubActivityRecord } from '../modules/github-integration/domain/activity'
import { InMemorySlackIngestStore } from '../modules/slack-ingest/adapter-out/in-memory/in-memory-slack-ingest-store'
import { createApiTestHarness } from './test-support/api-test-harness'

const {
  app,
  configureFakeProjectClients,
  getTestAppDependencies,
  resetTestApp,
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
 * Sends an authenticated request.
 *
 * @param path - Request path.
 * @param method - HTTP method.
 * @param body - JSON body, if any.
 * @returns The response.
 */
function request(path: string, method = 'GET', body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      Authorization: 'Bearer test-token',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': 'record-candidate' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/**
 * Finds a Project of the fake Team that the demo user may use.
 *
 * @returns The Project ID.
 */
async function readProjectId(): Promise<string> {
  const { issues } = await getTestAppDependencies().workItems.teamIssues.getTeamIssues(WORKSPACE_ID, 'core-team')
  const projectId = issues.find((issue) => issue.assignedProjectId !== undefined)?.assignedProjectId
  if (!projectId) throw new Error('The fake Team has no Project Work Item.')
  return projectId
}

/**
 * Stores one Slack message in a channel mapped to a Project.
 *
 * @param store - Store.
 * @param channelId - Channel ID.
 * @param projectId - Project the channel is mapped to.
 * @param text - Message text.
 * @param hoursAgo - Age of the message.
 */
async function seedSlack(store: InMemorySlackIngestStore, channelId: string, projectId: string, text: string, hoursAgo = 1) {
  const ts = `${Math.floor(Date.now() / 1000) - hoursAgo * 3_600}.000100`
  await store.recordMembership(WORKSPACE_ID, { channelId, name: channelId.toLowerCase(), isPrivate: false, membership: 'joined', now: audit.now })
  if (!(await store.getChannel(WORKSPACE_ID, channelId))?.target) {
    await store.setChannelTarget(WORKSPACE_ID, channelId, { kind: 'project', teamId: 'core-team', projectId }, 0, audit)
  }
  const mappingRevision = (await store.getChannel(WORKSPACE_ID, channelId))?.mappingRevision ?? 1
  await store.putMessage(WORKSPACE_ID, {
    channelId,
    ts,
    userId: 'U012345678',
    text,
    version: ts,
    keys: [],
    permalink: `https://example.slack.com/archives/${channelId}/p${ts.replace('.', '')}`,
    expiresAt: 9_999_999_999,
  }, mappingRevision, 0)
}

/**
 * Links a repository to a Project and stores its documents.
 *
 * @param projectId - Project.
 * @param paths - Document paths.
 * @returns Stores to install.
 */
async function seedGitHub(projectId: string, paths: readonly string[]) {
  const store = new InMemoryGitHubIntegrationStore()
  const activity = InMemoryGitHubActivityStore.forLinks(store)
  const now = new Date().toISOString()
  await store.saveRepositoryLink({
    workspaceId: WORKSPACE_ID,
    record: { installationId: '7', repositoryId: '42', repository: 'acme/app', private: true, teamId: 'core-team', projectId, revision: 1, linkedAt: now },
  })
  for (const path of paths) {
    await activity.putActivity(WORKSPACE_ID, toGitHubActivityRecord({
      repositoryId: '42',
      repository: 'acme/app',
      itemType: 'document',
      itemId: githubDocumentItemId(path),
      kind: 'document',
      title: `Title of ${path}`,
      text: 'Body',
      url: `https://github.com/acme/app/blob/main/${path}`,
      path,
      branch: 'main',
      updatedAt: now,
      syncedAt: now,
    }, new Map()), 1)
  }
  return { store, activity }
}

test('lists decision candidates from Slack and GitHub, and hides dismissed and recorded ones', async () => {
  configureFakeProjectClients(true)
  const projectId = await readProjectId()
  const slack = new InMemorySlackIngestStore()
  await seedSlack(slack, 'C0PROJECT1', projectId, 'API の認証は Cognito にすると決めました', 2)
  await seedSlack(slack, 'C0PROJECT1', projectId, '認証はどうするか決まりましたか？', 3)
  await seedSlack(slack, 'C0PROJECT1', projectId, '今日のランチ', 4)
  await seedSlack(slack, 'C0PROJECT1', projectId, '昔の決定です', 24 * 40)
  const github = await seedGitHub(projectId, ['docs/adr/0001-use-dynamodb.md', 'docs/adr/README.md', 'docs/guide/start.md'])
  const integration = getTestAppDependencies().workItems.githubIntegration
  setTestAppDependencies({
    slackIngest: { ...getTestAppDependencies().developerPlatform.slackIngest, store: slack },
    githubIntegration: { ...integration, store: github.store, activity: { ...integration.activity, store: github.activity } },
  })
  const path = `/api/teams/core-team/projects/${projectId}/decision-candidates`

  const first = parseProjectDecisionCandidatesResponse(await (await request(path)).json())
  expect(first?.canEdit).toBe(true)
  expect(first?.candidates.map((candidate) => [candidate.kind, candidate.title])).toEqual([
    ['github-document', 'Title of docs/adr/0001-use-dynamodb.md'],
    ['slack-message', 'API の認証は Cognito にすると決めました'],
  ])
  const [document, message] = first?.candidates ?? []
  if (!document || !message) throw new Error('Expected two candidates.')
  expect(message.place).toBe('#c0project1')

  const dismissed = await request(`${path}/${document.id}/dismiss`, 'POST')
  expect(dismissed.status).toBe(204)
  const recorded = await request(`/api/teams/core-team/projects/${projectId}/decision-log/entries`, 'POST', {
    entry: {
      title: message.title,
      content: message.text,
      decidedAt: message.occurredAt,
      sources: [{ url: message.url, label: 'Slack' }],
      status: 'active',
      origin: 'project',
    },
  })
  expect(recorded.status).toBe(201)

  const after = parseProjectDecisionCandidatesResponse(await (await request(path)).json())
  expect(after?.candidates).toEqual([])
})

test('refuses a malformed candidate ID and shows nothing without sources', async () => {
  configureFakeProjectClients(true)
  const projectId = await readProjectId()
  setTestAppDependencies({
    slackIngest: { ...getTestAppDependencies().developerPlatform.slackIngest, store: new InMemorySlackIngestStore() },
  })
  const path = `/api/teams/core-team/projects/${projectId}/decision-candidates`
  const empty = parseProjectDecisionCandidatesResponse(await (await request(path)).json())
  expect(empty).toMatchObject({ candidates: [], truncated: false })
  const malformed = await request(`${path}/bad%20id/dismiss`, 'POST')
  expect(malformed.status).toBe(400)
  const missing = await request('/api/teams/core-team/projects/no-such-project/decision-candidates')
  expect(missing.status).toBe(404)
})
