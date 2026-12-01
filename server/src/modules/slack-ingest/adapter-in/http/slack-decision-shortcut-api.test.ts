import { createHmac } from 'node:crypto'
import type { ProjectDecisionLogResponse } from '@mukuroji/contracts'
import { afterEach, expect, test } from 'bun:test'
import { createApiTestHarness } from '../../../../api/test-support/api-test-harness'
import type { SlackChannelRecord, SlackIngestConfig, SlackUserIdentity, SlackWebApi } from '../../application/ports/slack-ingest-ports'
import { encodeSlackDecisionModalMetadata, type SlackModalView } from '../../domain/slack-decision-modal'
import { InMemorySlackIngestStore } from '../../adapter-out/in-memory/in-memory-slack-ingest-store'
import { ProjectDataError } from '../../../directory'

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

/** Workspace of the test harness's demo user. */
const WORKSPACE = 'user#demo@example.com'
/** Channel of the tests. */
const CHANNEL = 'C012345678'
/** Message of the tests. */
const MESSAGE_TS = '1764300000.123456'

/** Settings of the tests. */
const config: SlackIngestConfig = {
  signingSecret: '0123456789abcdef0123456789abcdef',
  botToken: 'xoxb-1234567890-abcdef',
  teamId: 'T012345678',
  workspaceId: WORKSPACE,
}

/** Fake of the Slack calls the shortcut makes. */
class FakeSlack implements SlackWebApi {
  /** Identity `users.info` returns. */
  identity: SlackUserIdentity = { teamId: 'T012345678', deleted: false, bot: false, emailConfirmed: true, email: 'Demo@Example.com' }
  /** Modals opened. */
  readonly opened: SlackModalView[] = []

  /** @returns Never; the shortcut does not call it. */
  async authTest(): Promise<never> {
    throw new Error('unused')
  }

  /** @returns Never; the shortcut does not call it. */
  async conversationInfo(): Promise<never> {
    throw new Error('unused')
  }

  /** @returns Never; the shortcut does not call it. */
  async history(): Promise<never> {
    throw new Error('unused')
  }

  /** @returns Never; the shortcut does not call it. */
  async replies(): Promise<never> {
    throw new Error('unused')
  }

  /** @returns Never; the shortcut does not call it. */
  async userName(): Promise<never> {
    throw new Error('unused')
  }

  /**
   * Answers `users.info`.
   *
   * @returns The configured identity.
   */
  async userIdentity() {
    return this.identity
  }

  /**
   * Answers `chat.getPermalink`.
   *
   * @returns A permalink.
   */
  async permalink() {
    return `https://example.slack.com/archives/${CHANNEL}/p1764300000123456`
  }

  /**
   * Records `views.open`.
   *
   * @param _triggerId - Trigger.
   * @param view - Modal.
   */
  async openView(_triggerId: string, view: SlackModalView) {
    this.opened.push(view)
  }
}

/**
 * Finds a Project of the fake Team that the demo user is a member of.
 *
 * @returns The Project ID.
 */
async function readProjectId(): Promise<string> {
  const { issues } = await getTestAppDependencies().workItems.teamIssues.getTeamIssues(WORKSPACE, 'core-team')
  const projectId = issues.find((candidate) => candidate.assignedProjectId !== undefined)?.assignedProjectId
  if (!projectId) throw new Error('The fake Team has no Project.')
  return projectId
}

/**
 * Wires the Slack ports with a channel mapped to the Project.
 *
 * @param projectId - Project the channel is mapped to.
 * @returns The fake Slack.
 */
function useSlack(projectId: string): FakeSlack {
  const slack = new FakeSlack()
  const store = new InMemorySlackIngestStore()
  const channel: SlackChannelRecord = {
    channelId: CHANNEL,
    isPrivate: false,
    membership: 'joined',
    target: { kind: 'project', teamId: 'core-team', projectId },
    mappingRevision: 1,
    updatedAt: new Date().toISOString(),
  }
  store.getChannel = async () => channel
  setTestAppDependencies({
    slackIngest: {
      config: { read: async () => config },
      store,
      queue: { send: async () => {} },
      createSlackWebApi: () => slack,
      createChannelMappingFence: (workspaceId, channelId, mappingRevision) => ({
        ConditionCheck: {
          TableName: 'developer-platform',
          Key: { workspaceId, recordKey: `slack-ingest#channel#${channelId}` },
          ConditionExpression: 'mappingRevision = :revision',
          ExpressionAttributeValues: { ':revision': mappingRevision },
        },
      }),
    },
  })
  return slack
}

/**
 * Wraps the decision store so a test sees the fences of each creation and can fail one.
 *
 * @param failWith - Error the creation throws instead of storing, when given.
 * @returns The fences passed to each creation.
 */
function watchDecisionCreates(failWith?: Error): unknown[][] {
  const fences: unknown[][] = []
  const store = getTestAppDependencies().workItems.projectDecisionLogs
  const create = store.create.bind(store)
  store.create = async (input) => {
    fences.push([...input.callerAuthorization])
    if (failWith) throw failWith
    return await create(input)
  }
  return fences
}

/**
 * Sends a signed interactivity request.
 *
 * @param payload - Interaction payload.
 * @returns The response.
 */
function interact(payload: unknown) {
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = `v0=${createHmac('sha256', config.signingSecret).update(`v0:${timestamp}:${body}`).digest('hex')}`
  return app.request('/api/public/slack/interactions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Slack-Request-Timestamp': timestamp,
      'X-Slack-Signature': signature,
    },
    body,
  })
}

/**
 * Builds a view submission of the decision modal.
 *
 * @param projectId - Project in the modal metadata.
 * @param viewId - View ID.
 * @returns The payload.
 */
function submission(projectId: string, viewId = 'V0123456789') {
  return {
    type: 'view_submission',
    team: { id: 'T012345678' },
    user: { id: 'U012345678' },
    view: {
      id: viewId,
      callback_id: 'record_decision',
      private_metadata: encodeSlackDecisionModalMetadata({ channelId: CHANNEL, messageTs: MESSAGE_TS, teamId: 'core-team', projectId }),
      state: {
        values: {
          title: { value: { type: 'plain_text_input', value: '金曜にリリース' } },
          content: { value: { type: 'plain_text_input', value: '来週のリリースは金曜' } },
        },
      },
    },
  }
}

/**
 * Reads the Project's decision log as the demo user.
 *
 * @param projectId - Project.
 * @returns The log.
 */
async function readLog(projectId: string): Promise<ProjectDecisionLogResponse> {
  const response = await app.request(`/api/teams/core-team/projects/${projectId}/decision-log`, {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(response.status).toBe(200)
  return await response.json()
}

test('opens the decision form from the message shortcut', async () => {
  configureFakeProjectClients(true)
  const projectId = await readProjectId()
  const slack = useSlack(projectId)
  const response = await interact({
    type: 'message_action',
    callback_id: 'record_decision',
    trigger_id: '12345.98765.abcd2358fdea',
    team: { id: 'T012345678' },
    user: { id: 'U012345678' },
    channel: { id: CHANNEL },
    message: { ts: MESSAGE_TS, text: '来週のリリースは金曜にします' },
  })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('')
  expect(slack.opened[0]?.callback_id).toBe('record_decision')
})

test('records a Slack decision once as the member with the same email', async () => {
  configureFakeProjectClients(true)
  const projectId = await readProjectId()
  useSlack(projectId)
  const fences = watchDecisionCreates()

  const first = await interact(submission(projectId))
  expect(first.status).toBe(200)
  expect(JSON.stringify(await first.json())).toContain('記録しました')
  // Submitting the same modal again, as after a timeout, records nothing new.
  expect(JSON.stringify(await (await interact(submission(projectId))).json())).toContain('記録しました')

  const { entries } = await readLog(projectId)
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({
    title: '金曜にリリース',
    content: '来週のリリースは金曜',
    origin: 'slack',
    recordedByMemberId: 'demo@example.com',
    decidedAt: '2025-11-28T03:20:00.123Z',
    sources: [{ url: `https://example.slack.com/archives/${CHANNEL}/p1764300000123456`, label: 'Slack の発言' }],
  })
  // The record commits only while the channel keeps the mapping the shortcut read.
  expect(fences[0]).toContainEqual(expect.objectContaining({
    ConditionCheck: expect.objectContaining({
      Key: { workspaceId: WORKSPACE, recordKey: `slack-ingest#channel#${CHANNEL}` },
      ExpressionAttributeValues: { ':revision': 1 },
    }),
  }))
})

test('tells the user when the channel or access changed before the record committed', async () => {
  configureFakeProjectClients(true)
  const projectId = await readProjectId()
  useSlack(projectId)
  watchDecisionCreates(new ProjectDataError(409, 'ProjectDecisionEntryConflict', 'changed'))

  const response = await interact(submission(projectId))
  expect(JSON.stringify(await response.json())).toContain('対応先か権限が変わった')
})

test('keeps the form open when the record fails without an HTTP status', async () => {
  configureFakeProjectClients(true)
  const projectId = await readProjectId()
  useSlack(projectId)
  watchDecisionCreates(new Error('connection reset'))

  const response = await interact(submission(projectId))
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ response_action: 'errors' })
})

test('records once when the first record committed but its answer was lost', async () => {
  configureFakeProjectClients(true)
  const projectId = await readProjectId()
  useSlack(projectId)
  const store = getTestAppDependencies().workItems.projectDecisionLogs
  const create = store.create.bind(store)
  let lost = false
  store.create = async (input) => {
    const created = await create(input)
    if (!lost) {
      lost = true
      throw new Error('connection reset after commit')
    }
    return created
  }

  expect(await (await interact(submission(projectId))).json()).toMatchObject({ response_action: 'errors' })
  // Pressing 記録 again on the same modal sends the same idempotency key.
  expect(JSON.stringify(await (await interact(submission(projectId))).json())).toContain('記録しました')
  expect((await readLog(projectId)).entries).toHaveLength(1)
})

test('does not record for a Slack user whose email is not an active member', async () => {
  configureFakeProjectClients(true, { inactiveWorkspaceMemberKeys: ['former@example.com'] })
  const projectId = await readProjectId()
  const slack = useSlack(projectId)
  slack.identity = { ...slack.identity, email: 'Former@Example.com' }

  const response = await interact(submission(projectId))
  expect(response.status).toBe(200)
  expect(JSON.stringify(await response.json())).toContain('権限がありません')
  expect((await readLog(projectId)).entries).toHaveLength(0)
})

test('does not record for a member who may only view the Project', async () => {
  configureFakeProjectClients(true, { role: 'viewer' })
  const projectId = await readProjectId()
  useSlack(projectId)

  const response = await interact(submission(projectId))
  expect(JSON.stringify(await response.json())).toContain('権限がありません')
  expect((await readLog(projectId)).entries).toHaveLength(0)
})
