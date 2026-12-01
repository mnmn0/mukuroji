import { createHmac } from 'node:crypto'
import { expect, test } from 'bun:test'
import type {
  SlackChannelRecord,
  SlackIngestConfig,
  SlackUserIdentity,
  SlackWebApi,
} from './application/ports/slack-ingest-ports'
import {
  receiveSlackInteraction,
  type SlackDecisionRecordRequest,
  type SlackDecisionRecordResult,
} from './application/slack-decision-shortcut'
import {
  buildSlackDecisionFormModal,
  decodeSlackDecisionModalMetadata,
  encodeSlackDecisionModalMetadata,
  slackTsToIsoTime,
  type SlackModalView,
} from './domain/slack-decision-modal'
import { SlackIngestError } from './errors'

/** Test clock. */
const NOW = new Date('2026-11-29T00:00:00.000Z')
/** Channel of the tests. */
const CHANNEL = 'C012345678'
/** Slack user of the tests. */
const USER = 'U012345678'
/** Message of the tests. */
const MESSAGE_TS = '1764300000.123456'
/** Modal of the tests. */
const VIEW_ID = 'V0123456789'

/** Settings of the tests. */
const config: SlackIngestConfig = {
  signingSecret: '0123456789abcdef0123456789abcdef',
  botToken: 'xoxb-1234567890-abcdef',
  teamId: 'T012345678',
  appId: 'A012345678',
  workspaceId: 'workspace-1',
}

/** A channel mapped to Project p-1 of Team t-1. */
const mappedChannel: SlackChannelRecord = {
  channelId: CHANNEL,
  isPrivate: false,
  membership: 'joined',
  target: { kind: 'project', teamId: 't-1', projectId: 'p-1' },
  mappingRevision: 1,
  updatedAt: NOW.toISOString(),
}

/** Recording fake of the Slack calls the shortcut makes. */
class FakeSlack implements SlackWebApi {
  /** Modals opened, by trigger ID. */
  readonly opened: Array<{ triggerId: string, view: SlackModalView }> = []
  /** Identity `users.info` returns. */
  identity: SlackUserIdentity = { teamId: 'T012345678', deleted: false, bot: false, emailConfirmed: true, email: 'Hanako@Example.com' }
  /** Error `chat.getPermalink` throws, when set. */
  permalinkError: Error | undefined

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
   * @param channelId - Channel.
   * @param messageTs - Message.
   * @returns A permalink.
   */
  async permalink(channelId: string, messageTs: string) {
    if (this.permalinkError) throw this.permalinkError
    return `https://example.slack.com/archives/${channelId}/p${messageTs.replace('.', '')}`
  }

  /**
   * Records `views.open`.
   *
   * @param triggerId - Trigger.
   * @param view - Modal.
   */
  async openView(triggerId: string, view: SlackModalView) {
    this.opened.push({ triggerId, view })
  }
}

/**
 * Builds the handler's ports.
 *
 * @param channel - Channel row the store returns, or `null` for an unknown channel.
 * @param result - What the decision log answers.
 * @returns Ports, the fake Slack, and the recorded requests.
 */
function createWorld(channel: SlackChannelRecord | null = mappedChannel, result: SlackDecisionRecordResult = { status: 'recorded' }) {
  const slack = new FakeSlack()
  const recorded: SlackDecisionRecordRequest[] = []
  const ports = {
    config: { read: async () => config },
    store: { getChannel: async () => channel ?? undefined },
    createSlackWebApi: () => slack,
    assertWorkspaceActive: async () => {},
    recordDecision: async (request: SlackDecisionRecordRequest) => {
      recorded.push(request)
      return result
    },
  }
  return { slack, recorded, ports }
}

/**
 * Signs a form body with the payload as Slack does.
 *
 * @param payload - Interaction payload.
 * @param secret - Signing secret.
 * @returns The request.
 */
function signed(payload: unknown, secret = config.signingSecret) {
  return signedRaw(new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), secret)
}

/**
 * Signs a raw form body as Slack does.
 *
 * @param rawBody - Body.
 * @param secret - Signing secret.
 * @returns The request.
 */
function signedRaw(rawBody: string, secret = config.signingSecret) {
  const timestamp = String(Math.floor(NOW.getTime() / 1000))
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`
  return { rawBody, timestamp, signature, now: NOW }
}

/**
 * Builds a message shortcut payload.
 *
 * @param text - Message text.
 * @returns The payload.
 */
function shortcut(text = '来週のリリースは金曜にします\n理由: QA が木曜に終わるため') {
  return {
    type: 'message_action',
    callback_id: 'record_decision',
    trigger_id: '12345.98765.abcd2358fdea',
    team: { id: 'T012345678' },
    user: { id: USER },
    channel: { id: CHANNEL },
    message_ts: MESSAGE_TS,
    message: { ts: MESSAGE_TS, text },
  }
}

/**
 * Builds a view submission payload.
 *
 * @param values - Submitted text by block.
 * @param metadata - `private_metadata`.
 * @returns The payload.
 */
function submission(
  values: Record<string, string> = { title: '金曜にリリース', content: '来週のリリースは金曜', rationale: 'QA が木曜に終わる' },
  metadata = encodeSlackDecisionModalMetadata({ channelId: CHANNEL, messageTs: MESSAGE_TS, teamId: 't-1', projectId: 'p-1' }),
) {
  return {
    type: 'view_submission',
    team: { id: 'T012345678' },
    user: { id: USER },
    api_app_id: 'A012345678',
    view: {
      id: VIEW_ID,
      callback_id: 'record_decision',
      private_metadata: metadata,
      state: {
        values: Object.fromEntries(Object.entries(values).map(([block, value]) => [block, { value: { type: 'plain_text_input', value } }])),
      },
    },
  }
}

test('opens a form prefilled from the message for a channel mapped to a Project', async () => {
  const { slack, ports } = createWorld()
  const response = await receiveSlackInteraction(signed(shortcut()), ports)
  expect(response).toEqual({ status: 200 })
  expect(slack.opened).toHaveLength(1)
  const view = slack.opened[0]?.view
  expect(slack.opened[0]?.triggerId).toBe('12345.98765.abcd2358fdea')
  expect(view?.callback_id).toBe('record_decision')
  expect(decodeSlackDecisionModalMetadata(view?.private_metadata ?? '')).toEqual({
    channelId: CHANNEL, messageTs: MESSAGE_TS, teamId: 't-1', projectId: 'p-1',
  })
  expect(JSON.stringify(view?.blocks)).toContain('"initial_value":"来週のリリースは金曜にします"')
})

test('explains instead of opening the form when the channel is not mapped to a Project', async () => {
  const teamChannel: SlackChannelRecord = { ...mappedChannel, target: { kind: 'team', teamId: 't-1' } }
  const leftChannel: SlackChannelRecord = { ...mappedChannel, membership: 'left' }
  for (const channel of [null, teamChannel, leftChannel]) {
    const { slack, ports } = createWorld(channel)
    await receiveSlackInteraction(signed(shortcut()), ports)
    expect(slack.opened[0]?.view.submit).toBeUndefined()
    expect(JSON.stringify(slack.opened[0]?.view)).toContain('対応づけられていない')
  }
})

test('refuses unsigned requests, other teams, and other apps', async () => {
  const { slack, ports } = createWorld()
  expect((await receiveSlackInteraction(signed(shortcut(), 'f'.repeat(32)), ports)).status).toBe(401)
  expect((await receiveSlackInteraction(signed({ ...shortcut(), team: { id: 'T999999999' } }), ports)).status).toBe(403)
  expect((await receiveSlackInteraction(signed({ ...submission(), api_app_id: 'A999999999' }), ports)).status).toBe(403)
  expect((await receiveSlackInteraction({ ...signed(shortcut()), rawBody: 'payload=%7B%7D' }, ports)).status).toBe(401)
  expect(slack.opened).toHaveLength(0)
})

test('refuses a signed body that is not an interaction', async () => {
  const { ports } = createWorld()
  for (const rawBody of ['payload=%7B', 'other=1', `payload=${encodeURIComponent('{"type":"message_action"}')}`]) {
    expect((await receiveSlackInteraction(signedRaw(rawBody), ports)).status).toBe(400)
  }
})

test('records the submission as the member with the same email, linking the message', async () => {
  const { recorded, ports } = createWorld()
  const response = await receiveSlackInteraction(signed(submission()), ports)
  expect(response.status).toBe(200)
  expect(JSON.stringify(response)).toContain('記録しました')
  expect(recorded).toEqual([{
    workspaceId: 'workspace-1',
    slackUserId: USER,
    memberKey: 'hanako@example.com',
    teamId: 't-1',
    projectId: 'p-1',
    channel: { channelId: CHANNEL, mappingRevision: 1 },
    body: {
      entry: {
        title: '金曜にリリース',
        content: '来週のリリースは金曜',
        rationale: 'QA が木曜に終わる',
        decidedAt: '2025-11-28T03:20:00.123Z',
        status: 'active',
        sources: [{ url: `https://example.slack.com/archives/${CHANNEL}/p1764300000123456`, label: 'Slack の発言' }],
      },
    },
    idempotencyKey: `slack-view:${VIEW_ID}`,
  }])
})

test('shows input errors without recording', async () => {
  const { recorded, ports } = createWorld()
  const response = await receiveSlackInteraction(signed(submission({ title: ' ', content: 'x'.repeat(2_001) })), ports)
  expect(response).toEqual({
    status: 200,
    body: { response_action: 'errors', errors: { title: '1〜200 文字で入力してください。', content: '1〜2000 文字で入力してください。' } },
  })
  expect(recorded).toHaveLength(0)
})

test('does not map Slack users from another team, deactivated users, bots, or unconfirmed emails', async () => {
  const confirmed: SlackUserIdentity = { teamId: 'T012345678', deleted: false, bot: false, emailConfirmed: true }
  for (const identity of [
    { ...confirmed, teamId: 'T999999999', email: 'hanako@example.com' },
    { ...confirmed, deleted: true, email: 'hanako@example.com' },
    { ...confirmed, bot: true, email: 'hanako@example.com' },
    { ...confirmed, emailConfirmed: false, email: 'hanako@example.com' },
    confirmed,
  ]) {
    const { slack, recorded, ports } = createWorld()
    slack.identity = identity
    const response = await receiveSlackInteraction(signed(submission()), ports)
    expect(JSON.stringify(response)).toContain('対応づけられませんでした')
    expect(recorded).toHaveLength(0)
  }
})

test('does not record when the channel mapping changed after the modal opened', async () => {
  const { recorded, ports } = createWorld({ ...mappedChannel, target: { kind: 'project', teamId: 't-1', projectId: 'p-2' } })
  const response = await receiveSlackInteraction(signed(submission()), ports)
  expect(JSON.stringify(response)).toContain('対応先がモーダルを開いたあとで変わった')
  expect(recorded).toHaveLength(0)
})

test('tells the user when the message was deleted or the log refused the decision', async () => {
  const deleted = createWorld()
  deleted.slack.permalinkError = new SlackIngestError('not-found', 'SlackMessageNotFound', 'gone')
  expect(JSON.stringify(await receiveSlackInteraction(signed(submission()), deleted.ports))).toContain('元の発言が見つからない')
  expect(deleted.recorded).toHaveLength(0)

  const refused = createWorld(mappedChannel, { status: 'refused', reason: 'forbidden' })
  expect(JSON.stringify(await receiveSlackInteraction(signed(submission()), refused.ports))).toContain('権限がありません')

  const reused = createWorld(mappedChannel, { status: 'refused', reason: 'conflict' })
  expect(JSON.stringify(await receiveSlackInteraction(signed(submission()), reused.ports))).toContain('すでに別の内容で記録')

  const fenced = createWorld(mappedChannel, { status: 'refused', reason: 'changed' })
  expect(JSON.stringify(await receiveSlackInteraction(signed(submission()), fenced.ports))).toContain('対応先か権限が変わった')
})

test('keeps the form open after a temporary failure so the same modal can be sent again', async () => {
  const { ports } = createWorld(mappedChannel, { status: 'refused', reason: 'unavailable' })
  expect(await receiveSlackInteraction(signed(submission()), ports)).toEqual({
    status: 200,
    body: {
      response_action: 'errors',
      errors: { title: '一時的に記録できませんでした。しばらくしてから、もう一度「記録」を押してください。' },
    },
  })
})

test('keeps the form open when Slack fails for a while, after telling about a removed mapping first', async () => {
  const flaky = createWorld()
  flaky.slack.permalinkError = new Error('Slack is down')
  expect(JSON.stringify(await receiveSlackInteraction(signed(submission()), flaky.ports))).toContain('"response_action":"errors"')
  expect(flaky.recorded).toHaveLength(0)

  const unmapped = createWorld(null)
  unmapped.slack.permalinkError = new Error('Slack is down')
  expect(JSON.stringify(await receiveSlackInteraction(signed(submission()), unmapped.ports))).toContain('"response_action":"update"')
})

test('refuses modal metadata the shortcut did not write', async () => {
  const { recorded, ports } = createWorld()
  const response = await receiveSlackInteraction(signed(submission(undefined, '{"channelId":"C012345678"}')), ports)
  expect(JSON.stringify(response)).toContain('保存できない形')
  expect(recorded).toHaveLength(0)
})

test('ignores other interactions and other callbacks', async () => {
  const { slack, recorded, ports } = createWorld()
  expect(await receiveSlackInteraction(signed({ type: 'view_closed', team: { id: 'T012345678' } }), ports)).toEqual({ status: 200 })
  expect(await receiveSlackInteraction(signed({ ...shortcut(), callback_id: 'other' }), ports)).toEqual({ status: 200 })
  expect(slack.opened).toHaveLength(0)
  expect(recorded).toHaveLength(0)
})

test('builds prefills without control characters and within the input limits', () => {
  const view = buildSlackDecisionFormModal(
    { channelId: CHANNEL, messageTs: MESSAGE_TS, teamId: 't-1', projectId: 'p-1' },
    `\n\n${'あ'.repeat(250)}\u0007\n${'い'.repeat(2_100)}`,
  )
  const [title, content] = view.blocks
  expect(title?.type === 'input' ? title.element.initial_value : undefined).toBe('あ'.repeat(200))
  const contentPrefill = content?.type === 'input' ? content.element.initial_value ?? '' : ''
  expect(contentPrefill).toHaveLength(2_000)
  expect(contentPrefill).not.toContain('\u0007')
  const escaped = buildSlackDecisionFormModal(
    { channelId: CHANNEL, messageTs: MESSAGE_TS, teamId: 't-1', projectId: 'p-1' },
    'A &lt; B &amp;&amp; C &gt; D &amp;lt;',
  )
  // Emoji count twice toward the decision log's limits, and the cut never splits one.
  const emoji = buildSlackDecisionFormModal(
    { channelId: CHANNEL, messageTs: MESSAGE_TS, teamId: 't-1', projectId: 'p-1' },
    `${'a'.repeat(199)}😀😀`,
  )
  const [emojiTitle] = emoji.blocks
  expect(emojiTitle?.type === 'input' ? emojiTitle.element.initial_value : undefined).toBe('a'.repeat(199))
  const [escapedTitle] = escaped.blocks
  expect(escapedTitle?.type === 'input' ? escapedTitle.element.initial_value : undefined).toBe('A < B && C > D &lt;')
  expect(slackTsToIsoTime('1764300000.999999')).toBe('2025-11-28T03:20:00.999Z')
})
