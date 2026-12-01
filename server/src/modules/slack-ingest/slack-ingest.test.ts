import { createHmac } from 'node:crypto'
import { expect, spyOn, test } from 'bun:test'
import { InMemorySlackIngestStore } from './adapter-out/in-memory/in-memory-slack-ingest-store'
import { SlackIngestError, SlackRateLimitedError } from './errors'
import type { SlackIngestConfig, SlackIngestJob, SlackWebApi } from './application/ports/slack-ingest-ports'
import { readSlackIngestStatus, updateSlackChannelTarget, updateSlackIngestSettings } from './application/slack-ingest-admin'
import { receiveSlackEvent, SLACK_EVENT_BODY_MAX_BYTES } from './application/slack-event-receiver'
import { readSlackEventBody } from './adapter-in/http/slack-event-body'
import { runSlackIngestJob, SLACK_BACKFILL_MESSAGE_LIMIT, type SlackIngestWorkerPorts } from './application/slack-ingest-worker'
import { listWorkItemSlackMessages, readSlackMessageSource, searchSlackMessages } from './application/slack-message-read'

/** Workspace of the tests. */
const WS = 'workspace-1'
/** Channel of the tests. */
const CHANNEL = 'C012345678'
/** Bot user of the tests. */
const BOT = 'U0BOT00001'
/** Author of the tests. */
const AUTHOR = 'U012345678'
/** Test clock: 2026-11-28T00:00:00Z. */
const NOW = new Date('2026-11-28T00:00:00.000Z')
/** Slack timestamp one day before {@link NOW}. */
const RECENT_TS = `${NOW.getTime() / 1000 - 86_400}.000100`

/** Settings of the tests. */
const config: SlackIngestConfig = {
  signingSecret: '0123456789abcdef0123456789abcdef',
  botToken: 'xoxb-1234567890-abcdef',
  teamId: 'T012345678',
  workspaceId: WS,
}

/** Audit input of administrator changes. */
const audit = { context: { actor: 'admin' }, now: NOW.toISOString() }

/** Recording fake of the Slack Web API. */
class FakeSlack implements SlackWebApi {
  /** Calls made, by method. */
  readonly calls: string[] = []
  /** History pages by cursor (`''` is the first page). */
  pages = new Map<string, { messages: unknown[], nextCursor?: string }>()
  /** Replies by thread timestamp. */
  threads = new Map<string, unknown[]>()
  /** Later reply pages by thread timestamp and cursor (`<threadTs>#<cursor>`). */
  replyPages = new Map<string, { messages: unknown[], nextCursor?: string }>()
  /** Cursor returned with a thread's first replies page. */
  replyCursors = new Map<string, string>()
  /** Error thrown by the next history call. */
  historyError: Error | undefined
  /** Team ID `auth.test` reports for the bot token. */
  teamId = 'T012345678'
  /** Error thrown by the next replies call of a thread (`<threadTs>` or `<threadTs>#<cursor>`). */
  repliesErrors = new Map<string, Error>()

  /**
   * Answers `auth.test`.
   *
   * @returns The team URL and bot user.
   */
  async authTest() {
    this.calls.push('auth.test')
    return { url: 'https://example.slack.com/', userId: BOT, teamId: this.teamId }
  }

  /**
   * Answers `conversations.info`.
   *
   * @returns A public channel.
   */
  async conversationInfo() {
    this.calls.push('conversations.info')
    return { name: 'general', isPrivate: false }
  }

  /**
   * Answers `conversations.history`.
   *
   * @param _channelId - Channel.
   * @param _oldest - Oldest timestamp.
   * @param cursor - Cursor.
   * @returns The page.
   */
  async history(_channelId: string, _oldest: string, cursor?: string) {
    this.calls.push('conversations.history')
    if (this.historyError) {
      const error = this.historyError
      this.historyError = undefined
      throw error
    }
    return this.pages.get(cursor ?? '') ?? { messages: [] }
  }

  /**
   * Answers `conversations.replies`.
   *
   * @param _channelId - Channel.
   * @param threadTs - Thread.
   * @param _oldest - Oldest timestamp.
   * @param cursor - Page cursor.
   * @returns The replies.
   */
  async replies(_channelId: string, threadTs: string, _oldest?: string, cursor?: string) {
    this.calls.push('conversations.replies')
    const errorKey = cursor ? `${threadTs}#${cursor}` : threadTs
    const error = this.repliesErrors.get(errorKey)
    if (error) {
      this.repliesErrors.delete(errorKey)
      throw error
    }
    if (cursor) return this.replyPages.get(`${threadTs}#${cursor}`) ?? { messages: [] }
    const nextCursor = this.replyCursors.get(threadTs)
    return { messages: this.threads.get(threadTs) ?? [], ...(nextCursor ? { nextCursor } : {}) }
  }

  /**
   * Answers `users.info`.
   *
   * @returns A name.
   */
  async userName() {
    this.calls.push('users.info')
    return 'Hanako'
  }

  /**
   * The worker never maps users; the decision shortcut tests use their own fake.
   *
   * @returns Never.
   */
  async userIdentity(): Promise<never> {
    throw new Error('The worker does not read user identities.')
  }

  /**
   * The worker never reads permalinks.
   *
   * @returns Never.
   */
  async permalink(): Promise<never> {
    throw new Error('The worker does not read permalinks.')
  }

  /** The worker never opens modals. */
  async openView(): Promise<never> {
    throw new Error('The worker does not open modals.')
  }
}

/**
 * Builds worker ports around an in-memory store.
 *
 * @returns Ports, the store, the fake Slack, and the queued jobs.
 */
function createWorld() {
  const store = new InMemorySlackIngestStore()
  const slack = new FakeSlack()
  const queued: { job: SlackIngestJob, delaySeconds?: number }[] = []
  const queue = {
    async send(job: SlackIngestJob, delaySeconds?: number) {
      queued.push({ job, ...(delaySeconds === undefined ? {} : { delaySeconds }) })
    },
  }
  const ports: SlackIngestWorkerPorts = {
    config: { read: async () => config },
    store,
    queue,
    createSlackWebApi: () => slack,
    now: () => NOW,
    isWorkspaceActive: async () => true,
  }
  return { store, slack, queued, queue, ports }
}

/**
 * Builds a posted-message event job.
 *
 * @param ts - Message timestamp.
 * @param text - Text.
 * @returns The job.
 */
function posted(ts: string, text: string): SlackIngestJob {
  return {
    kind: 'event',
    workspaceId: WS,
    eventId: 'Ev012345',
    event: {
      kind: 'message-posted',
      channelKind: 'public',
      message: { channelId: CHANNEL, ts, userId: AUTHOR, text, version: ts },
    },
  }
}

/**
 * Signs a body like Slack does.
 *
 * @param timestamp - Request timestamp.
 * @param body - Raw body.
 * @returns The signature header.
 */
function sign(timestamp: string, body: string): string {
  return `v0=${createHmac('sha256', config.signingSecret).update(`v0:${timestamp}:${body}`).digest('hex')}`
}

test('the receiver answers not configured, rejects bad signatures and other teams, and queues events', async () => {
  const queued: SlackIngestJob[] = []
  const active: string[] = []
  const ports = {
    config: { read: async (): Promise<SlackIngestConfig | undefined> => config },
    queue: { send: async (job: SlackIngestJob) => { queued.push(job) } },
    assertWorkspaceActive: async (workspaceId: string) => { active.push(workspaceId) },
  }
  const timestamp = String(Math.floor(NOW.getTime() / 1000))
  const request = (body: string, signature = sign(timestamp, body)) => ({ rawBody: body, timestamp, signature, now: NOW })

  expect(await receiveSlackEvent(request('{}'), { ...ports, config: { read: async () => undefined } }))
    .toEqual({ status: 404, body: { code: 'SlackIngestNotConfigured' } })
  expect((await receiveSlackEvent(request('{}', 'v0=' + '0'.repeat(64)), ports)).status).toBe(401)
  expect(await receiveSlackEvent(request('{"type":"url_verification","challenge":"xyz"}'), ports))
    .toEqual({ status: 200, body: { challenge: 'xyz' } })

  const event = {
    type: 'event_callback',
    team_id: 'T012345678',
    event_id: 'Ev012345',
    event: { type: 'message', channel: CHANNEL, channel_type: 'channel', user: AUTHOR, ts: RECENT_TS, text: 'hello' },
  }
  expect((await receiveSlackEvent(request(JSON.stringify({ ...event, team_id: 'T999999999' })), ports)).status).toBe(403)
  expect(await receiveSlackEvent(request(JSON.stringify(event)), ports)).toEqual({ status: 200, body: { ok: true } })
  expect(active).toEqual([WS])
  expect(queued).toEqual([{
    kind: 'event',
    workspaceId: WS,
    teamId: 'T012345678',
    eventId: 'Ev012345',
    event: {
      kind: 'message-posted',
      channelKind: 'public',
      message: { channelId: CHANNEL, ts: RECENT_TS, userId: AUTHOR, text: 'hello', version: RECENT_TS },
    },
  }])
  expect((await receiveSlackEvent(request('not json'), ports)).status).toBe(400)
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(await receiveSlackEvent(request('{"type":"app_rate_limited","team_id":"T012345678"}'), ports))
      .toEqual({ status: 200, body: { ok: true } })
    expect(warn).toHaveBeenCalledTimes(1)
    // A notice for another team that has the same app installed is not this Workspace's.
    expect(await receiveSlackEvent(request('{"type":"app_rate_limited","team_id":"T999999999"}'), ports))
      .toEqual({ status: 200, body: { ok: true } })
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
  }
  expect(queued).toHaveLength(1)
})

test('the receiver limits the body in UTF-8 bytes, and the route reader stops at the limit', async () => {
  const ports = {
    config: { read: async (): Promise<SlackIngestConfig | undefined> => config },
    queue: { send: async () => {} },
    assertWorkspaceActive: async () => {},
  }
  const timestamp = String(Math.floor(NOW.getTime() / 1000))
  const padded = (padding: string) => `{"type":"url_verification","challenge":"xyz","padding":"${padding}"}`
  const prefixBytes = new TextEncoder().encode(padded('')).byteLength
  const ascii = padded('a'.repeat(SLACK_EVENT_BODY_MAX_BYTES - prefixBytes))
  const request = (body: string) => ({ rawBody: body, timestamp, signature: sign(timestamp, body), now: NOW })
  expect((await receiveSlackEvent(request(ascii), ports)).status).toBe(200)
  // Fewer characters than the limit, but more bytes.
  const japanese = padded('あ'.repeat(90_000))
  expect(japanese.length).toBeLessThan(SLACK_EVENT_BODY_MAX_BYTES)
  expect(await receiveSlackEvent(request(japanese), ports)).toEqual({ status: 413, body: { code: 'SlackEventTooLarge' } })
  const streamed = new Request('https://example.test/', { method: 'POST', body: japanese })
  expect(await readSlackEventBody(streamed)).toEqual({ kind: 'too-large' })
  expect(await readSlackEventBody(new Request('https://example.test/', { method: 'POST', body: ascii })))
    .toEqual({ kind: 'body', text: ascii })
  // The text keeps a leading BOM, so its bytes are the signed bytes, and bytes that are not
  // UTF-8 are refused rather than replaced.
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{}')])
  expect(await readSlackEventBody(new Request('https://example.test/', { method: 'POST', body: bom })))
    .toEqual({ kind: 'body', text: '\uFEFF{}' })
  expect(await readSlackEventBody(new Request('https://example.test/', { method: 'POST', body: new Uint8Array([0x7b, 0xff, 0x7d]) })))
    .toEqual({ kind: 'invalid-encoding' })
  // A body over the limit is still too large when cancelling the stream fails.
  const failingCancel = new Request('https://example.test/', {
    method: 'POST',
    body: new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1024)),
      cancel: () => Promise.reject(new Error('cancel failed')),
    }),
  })
  expect(await readSlackEventBody(failingCancel, 2048)).toEqual({ kind: 'too-large' })
})

test('an event accepted for another Slack team does not write after the app is reinstalled', async () => {
  const { store, ports } = createWorld()
  const job = posted(RECENT_TS, 'MK-1 hello')
  if (job.kind !== 'event') throw new Error('expected an event job')
  expect(await runSlackIngestJob({ ...job, teamId: 'T999999999' }, ports)).toBe('not-configured')
  expect(await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }])).toEqual([])
})

test('messages of an unmapped channel are not stored, and the channel appears for mapping', async () => {
  const { store, ports } = createWorld()
  expect(await runSlackIngestJob(posted(RECENT_TS, 'MK-1'), ports)).toBe('unmapped')
  expect(store.messages.size).toBe(0)
  const status = await readSlackIngestStatus(WS, { config: ports.config, store, queue: ports.queue })
  expect(status).toMatchObject({ configured: true, slackTeamId: 'T012345678', retentionDays: 90, channels: [{ channelId: CHANNEL, name: 'general', membership: 'joined' }] })
  expect(status.channels[0]?.target).toBeUndefined()
})

test('a mapped channel stores messages with keys, keeps the newest version, and honours deletion', async () => {
  const { store, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, name: 'general', isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, { config: ports.config, store, queue: ports.queue }, audit)
  expect(queued.map((entry) => entry.job.kind)).toEqual(['backfill'])
  expect(store.audits.map((entry) => entry.eventType)).toEqual(['slack_ingest.channel_mapped'])

  expect(await runSlackIngestJob(posted(RECENT_TS, 'MK-1 を見て'), ports)).toBe('stored')
  const stored = (await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }]))[0]
  expect(stored).toMatchObject({
    keys: ['MK-1'],
    authorName: 'Hanako',
    permalink: `https://example.slack.com/archives/${CHANNEL}/p${RECENT_TS.replace('.', '')}`,
  })

  const editTs = `${NOW.getTime() / 1000 - 3_600}.000000`
  const edit = (version: string, text: string): SlackIngestJob => ({
    kind: 'event', workspaceId: WS, eventId: 'Ev012346',
    event: { kind: 'message-changed', channelKind: 'public', message: { channelId: CHANNEL, ts: RECENT_TS, userId: AUTHOR, text, version, editedTs: version } },
  })
  expect(await runSlackIngestJob(edit(editTs, 'MK-2 に変更'), ports)).toBe('stored')
  // An older version that arrives late does not overwrite the edit.
  expect(await runSlackIngestJob(posted(RECENT_TS, 'MK-1 を見て'), ports)).toBe('skipped')
  expect((await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }]))[0]?.keys).toEqual(['MK-2'])

  await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev012347',
    event: { kind: 'message-deleted', channelId: CHANNEL, ts: RECENT_TS, eventTs: `${NOW.getTime() / 1000}.000000` },
  }, ports)
  expect(await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }])).toEqual([])
  expect(await runSlackIngestJob(edit(`${NOW.getTime() / 1000 - 60}.000000`, 'late'), ports)).toBe('skipped')
})

test('messages older than the retention are not stored', async () => {
  const { store, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const old = `${NOW.getTime() / 1000 - 91 * 86_400}.000000`
  expect(await runSlackIngestJob(posted(old, 'MK-1'), ports)).toBe('skipped')
})

test('the bot joining a mapped channel loads earlier messages page by page with thread replies', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'left', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'project', teamId: 'team-a', projectId: 'p1' }, 0, audit)
  const parent = `${NOW.getTime() / 1000 - 7_200}.000100`
  slack.pages.set('', {
    messages: [
      { type: 'message', user: AUTHOR, ts: parent, text: 'MK-3 parent', thread_ts: parent, reply_count: 1 },
      { type: 'message', bot_id: 'B1', ts: `${NOW.getTime() / 1000 - 7_100}.000100`, text: 'bot' },
    ],
    nextCursor: 'next',
  })
  slack.pages.set('next', { messages: [{ type: 'message', user: AUTHOR, ts: RECENT_TS, text: 'older' }] })
  // Slack ends the first replies page early; the reply on the next page is still loaded.
  slack.threads.set(parent, [{ type: 'message', user: AUTHOR, ts: parent, text: 'MK-3 parent', thread_ts: parent }])
  slack.replyCursors.set(parent, 'r2')
  slack.replyPages.set(`${parent}#r2`, {
    messages: [{ type: 'message', user: AUTHOR, ts: `${NOW.getTime() / 1000 - 7_000}.000100`, text: 'reply MK-3', thread_ts: parent }],
  })

  expect(await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev012348',
    event: { kind: 'member-joined', channelId: CHANNEL, userId: BOT },
  }, ports)).toBe('bot-joined')
  expect((await store.getChannel(WS, CHANNEL))?.membership).toBe('joined')
  const first = queued.shift()
  expect(first?.job).toEqual({ kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1, load: 'Ev012348' })
  if (!first) throw new Error('backfill was not queued')

  expect(await runSlackIngestJob(first.job, ports)).toBe('page-loaded')
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'running', importedCount: 2 })
  const second = queued.shift()
  expect(second?.job).toMatchObject({ kind: 'backfill', cursor: 'next' })
  if (!second) throw new Error('next page was not queued')
  expect(await runSlackIngestJob(second.job, ports)).toBe('completed')
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 3 })
  expect(queued).toEqual([])

  // A user other than the bot joining does nothing.
  expect(await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev012349',
    event: { kind: 'member-joined', channelId: CHANNEL, userId: AUTHOR },
  }, ports)).toBe('ignored-member')
  // auth.test runs once a day, not once per job.
  expect(slack.calls.filter((call) => call === 'auth.test')).toHaveLength(1)
})

test('an installation checked for another Slack team is checked again before it is used', async () => {
  const { store, slack, ports } = createWorld()
  // The app was installed in another team earlier today, with another bot and team URL.
  await store.putInstallation(WS, {
    teamId: 'T999999999', teamOrigin: 'https://old.slack.com', botUserId: 'U0OLDBOT01', checkedAt: NOW.toISOString(),
  })
  expect(await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev012350',
    event: { kind: 'member-joined', channelId: CHANNEL, userId: BOT },
  }, ports)).toBe('bot-joined')
  expect(slack.calls.filter((call) => call === 'auth.test')).toHaveLength(1)
  expect((await store.getInstallation(WS))?.teamId).toBe(config.teamId)
})

test('a Slack 429 queues the same job again after the delay', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  slack.historyError = new SlackRateLimitedError(42)
  const job: SlackIngestJob = { kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }
  expect(await runSlackIngestJob(job, ports)).toBe('rate-limited')
  expect(queued).toEqual([{ job, delaySeconds: 42 }])
})

test('a backfill stops after examining its message limit, even when nothing new is stored', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  slack.pages.set('', {
    messages: [1, 2, 3].map((n) => ({ type: 'message', bot_id: 'B1', ts: `${NOW.getTime() / 1000 - n * 60}.000100`, text: 'bot' })),
    nextCursor: 'next',
  })
  const job: SlackIngestJob = {
    kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1, examined: SLACK_BACKFILL_MESSAGE_LIMIT - 2,
  }
  expect(await runSlackIngestJob(job, ports)).toBe('completed')
  expect(queued).toEqual([])
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 0 })
})

test('a 429 in the middle of a page resumes after the messages already loaded', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const first = `${NOW.getTime() / 1000 - 600}.000100`
  const second = `${NOW.getTime() / 1000 - 1_200}.000100`
  slack.pages.set('', {
    messages: [
      { type: 'message', user: AUTHOR, ts: first, text: 'MK-1', thread_ts: first, reply_count: 1 },
      { type: 'message', user: AUTHOR, ts: second, text: 'MK-2', thread_ts: second, reply_count: 1 },
    ],
  })
  slack.threads.set(first, [{ type: 'message', user: AUTHOR, ts: `${NOW.getTime() / 1000 - 500}.000100`, text: 'r1', thread_ts: first }])
  slack.threads.set(second, [{ type: 'message', user: AUTHOR, ts: `${NOW.getTime() / 1000 - 1_100}.000100`, text: 'r2', thread_ts: second }])
  slack.repliesErrors.set(second, new SlackRateLimitedError(30))
  const job: SlackIngestJob = { kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }

  expect(await runSlackIngestJob(job, ports)).toBe('rate-limited')
  expect(queued).toEqual([{ job: { ...job, resumeBeforeTs: first, examined: 3, thread: { parentTs: second, count: 0, examined: 3 } }, delaySeconds: 30 }])
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'running', importedCount: 3 })
  const retry = queued.shift()
  if (!retry) throw new Error('retry was not queued')
  slack.calls.length = 0
  expect(await runSlackIngestJob(retry.job, ports)).toBe('completed')
  // The retry asks only for the unfinished thread.
  expect(slack.calls.filter((call) => call === 'conversations.replies')).toHaveLength(1)
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 4 })
})

test('a 429 on a later reply page resumes from that page without asking for earlier ones', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const parent = `${NOW.getTime() / 1000 - 600}.000100`
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: parent, text: 'MK-1', thread_ts: parent, reply_count: 2 }] })
  slack.threads.set(parent, [{ type: 'message', user: AUTHOR, ts: `${NOW.getTime() / 1000 - 500}.000100`, text: 'r1', thread_ts: parent }])
  slack.replyCursors.set(parent, 'p2')
  slack.replyPages.set(`${parent}#p2`, {
    messages: [{ type: 'message', user: AUTHOR, ts: `${NOW.getTime() / 1000 - 400}.000100`, text: 'r2', thread_ts: parent }],
  })
  slack.repliesErrors.set(`${parent}#p2`, new SlackRateLimitedError(5))
  const job: SlackIngestJob = { kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }

  expect(await runSlackIngestJob(job, ports)).toBe('rate-limited')
  const retry = queued.shift()
  expect(retry?.job).toEqual({ ...job, examined: 2, thread: { parentTs: parent, cursor: 'p2', count: 1, examined: 2 } })
  if (!retry) throw new Error('retry was not queued')
  slack.calls.length = 0
  expect(await runSlackIngestJob(retry.job, ports)).toBe('completed')
  expect(slack.calls.filter((call) => call === 'conversations.replies')).toHaveLength(1)
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 3 })
})

test('bot replies count toward the thread budget although they are not stored', async () => {
  const { store, slack, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const base = NOW.getTime() / 1000 - 5_000
  const parent = `${base}.000100`
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: parent, text: 'MK-1', thread_ts: parent, reply_count: 201 }] })
  const bots = Array.from({ length: 200 }, (_, index) => ({
    type: 'message', subtype: 'bot_message', bot_id: 'B012345678', ts: `${base + 1 + index}.000100`, text: 'bot', thread_ts: parent,
  }))
  const late = `${base + 300}.000100`
  slack.threads.set(parent, [
    { type: 'message', user: AUTHOR, ts: parent, text: 'MK-1', thread_ts: parent },
    ...bots,
    { type: 'message', user: AUTHOR, ts: late, text: 'MK-1 after the budget', thread_ts: parent },
  ])
  expect(await runSlackIngestJob({ kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }, ports)).toBe('completed')
  // The 200 bot replies use the thread's budget, so the reply after them is not read.
  expect(await store.getMessages(WS, [{ channelId: CHANNEL, ts: late }])).toEqual([])
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 1 })
})

test('a thread stopped by a 429 finishes even when its parent has left the history window', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const parent = `${NOW.getTime() / 1000 - 600}.000100`
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: parent, text: 'MK-1', thread_ts: parent, reply_count: 2 }] })
  slack.threads.set(parent, [{ type: 'message', user: AUTHOR, ts: `${NOW.getTime() / 1000 - 500}.000100`, text: 'r1', thread_ts: parent }])
  slack.replyCursors.set(parent, 'p2')
  slack.replyPages.set(`${parent}#p2`, {
    messages: [{ type: 'message', user: AUTHOR, ts: `${NOW.getTime() / 1000 - 400}.000100`, text: 'r2', thread_ts: parent }],
  })
  slack.repliesErrors.set(`${parent}#p2`, new SlackRateLimitedError(5))
  const job: SlackIngestJob = { kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }

  expect(await runSlackIngestJob(job, ports)).toBe('rate-limited')
  const retry = queued.shift()
  if (!retry) throw new Error('retry was not queued')
  // The retention cutoff passed the parent while the job waited, so history no longer lists it.
  slack.pages.set('', { messages: [] })
  expect(await runSlackIngestJob(retry.job, ports)).toBe('completed')
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 3 })
})

test('a message write after an unmap is fenced out, and cleanup runs without the Slack app', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  await updateSlackChannelTarget(WS, CHANNEL, null, admin, audit)
  const message = {
    channelId: CHANNEL, ts: RECENT_TS, userId: AUTHOR, text: 'MK-1', version: RECENT_TS,
    keys: ['MK-1'], permalink: 'https://example.slack.com/x', expiresAt: 9_999_999_999,
  }
  expect(await store.putMessage(WS, message, 1, 0)).toBe('unmapped')
  expect(store.messages.size).toBe(0)
  const purge = queued.find((entry) => entry.job.kind === 'prune')
  if (!purge) throw new Error('purge was not queued')
  const unconfigured = { ...ports, config: { read: async () => undefined } }
  expect(await runSlackIngestJob(purge.job, unconfigured)).toBe('pruned')
})

test('saving the same retention again queues its cleanup again', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  queued.length = 0
  await updateSlackIngestSettings(WS, { retentionDays: 14, expectedRevision: 0 }, admin, audit)
  await updateSlackIngestSettings(WS, { retentionDays: 14, expectedRevision: 1 }, admin, audit)
  expect(queued.filter((entry) => entry.job.kind === 'prune')).toHaveLength(2)
  queued.length = 0
  await updateSlackIngestSettings(WS, { retentionDays: 30, expectedRevision: 2 }, admin, audit)
  expect(queued).toEqual([])
})

test('a shorter retention also shortens the expiry of messages it keeps', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  await runSlackIngestJob(posted(RECENT_TS, 'MK-1 new'), ports)
  queued.length = 0
  await updateSlackIngestSettings(WS, { retentionDays: 7, expectedRevision: 0 }, admin, audit)
  const prune = queued.shift()
  if (!prune) throw new Error('prune was not queued')
  expect(await runSlackIngestJob(prune.job, ports)).toBe('pruned')
  const [kept] = await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }])
  expect(kept?.expiresAt).toBe(Math.floor(Number(RECENT_TS)) + 7 * 86_400)
})

test('retrying a saved change that could not queue its job queues it instead of conflicting', async () => {
  const { store, queued, ports } = createWorld()
  let failSend = true
  const flakyQueue = {
    async send(job: SlackIngestJob, delaySeconds?: number) {
      if (failSend) throw new Error('queue down')
      await ports.queue.send(job, delaySeconds)
    },
  }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  const admin = { config: ports.config, store, queue: flakyQueue }
  await expect(updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit))
    .rejects.toMatchObject({ code: 'SlackIngestQueueUnavailable' })
  failSend = false
  // The retry reuses the audit event, so the store reports a conflict for the same target.
  store.setChannelTarget = async () => {
    throw new SlackIngestError('conflict', 'SlackChannelMappingConflict', 'The channel changed.')
  }
  const retried = await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  expect(retried.target).toEqual({ kind: 'team', teamId: 'team-a' })
  expect(queued.map((entry) => entry.job.kind)).toEqual(['backfill'])
  await expect(updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-b' }, admin, audit))
    .rejects.toMatchObject({ code: 'SlackChannelMappingConflict' })
})

test('a message write that finds the retention changed is written with the new expiry', async () => {
  const { store, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  const putMessage = store.putMessage.bind(store)
  let changed = false
  store.putMessage = async (workspaceId, message, mappingRevision, settingsRevision) => {
    if (!changed) {
      changed = true
      await updateSlackIngestSettings(WS, { retentionDays: 7, expectedRevision: 0 }, admin, audit)
    }
    return await putMessage(workspaceId, message, mappingRevision, settingsRevision)
  }
  expect(await runSlackIngestJob(posted(RECENT_TS, 'MK-1'), ports)).toBe('stored')
  const [stored] = await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }])
  expect(stored?.expiresAt).toBe(Math.floor(Number(RECENT_TS)) + 7 * 86_400)
})

test('a superseded backfill stops, and jobs for another Workspace end', async () => {
  const { store, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  expect(await runSlackIngestJob({ kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 0 }, ports)).toBe('superseded')
  expect(await runSlackIngestJob({ kind: 'backfill', workspaceId: 'other', channelId: CHANNEL, mappingRevision: 1 }, ports)).toBe('not-configured')
  const closing = { ...ports, isWorkspaceActive: async () => false }
  expect(await runSlackIngestJob({ kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }, closing)).toBe('workspace-inactive')
})

test('a cleanup queued before a remap does not delete what the new mapping keeps', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  await updateSlackChannelTarget(WS, CHANNEL, null, admin, audit)
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-b' }, admin, audit)
  await runSlackIngestJob(posted(RECENT_TS, 'MK-1 kept'), ports)
  const purge = queued.find((entry) => entry.job.kind === 'prune')
  if (!purge) throw new Error('purge was not queued')
  expect(await runSlackIngestJob(purge.job, ports)).toBe('superseded')
  expect((await store.listMessageRefsByKey(WS, 'MK-1', 10)).refs).toHaveLength(1)
})

test('a delayed membership event never undoes a newer join or leave', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  const joined = (eventId: string, eventTs: string) => ({
    kind: 'event' as const, workspaceId: WS, eventId,
    event: { kind: 'member-joined' as const, channelId: CHANNEL, userId: BOT, eventTs },
  })
  const left = (eventId: string, eventTs: string) => ({
    kind: 'event' as const, workspaceId: WS, eventId,
    event: { kind: 'bot-left' as const, channelId: CHANNEL, eventTs },
  })
  expect(await runSlackIngestJob(joined('Ev020002', '1700000200.000100'), ports)).toBe('bot-joined')
  // The leave before that rejoin arrives late and keeps the channel joined.
  expect(await runSlackIngestJob(left('Ev020001', '1700000100.000100'), ports)).toBe('bot-left')
  expect((await store.getChannel(WS, CHANNEL))?.membership).toBe('joined')
  expect(await runSlackIngestJob(left('Ev020003', '1700000300.000100'), ports)).toBe('bot-left')
  queued.length = 0
  expect(await runSlackIngestJob(joined('Ev020002', '1700000200.000100'), ports)).toBe('stale-membership')
  expect((await store.getChannel(WS, CHANNEL))?.membership).toBe('left')
  expect(queued).toEqual([])
})

test('a redelivered join does not restart a load that already ran', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'left', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  queued.length = 0
  const join = {
    kind: 'event' as const, workspaceId: WS, eventId: 'Ev030001',
    event: { kind: 'member-joined' as const, channelId: CHANNEL, userId: BOT, eventTs: '1700000400.000100' },
  }
  expect(await runSlackIngestJob(join, ports)).toBe('bot-joined')
  const load = queued.shift()
  if (!load) throw new Error('backfill was not queued')
  expect(await runSlackIngestJob(load.job, ports)).toBe('completed')
  expect(await runSlackIngestJob(join, ports)).toBe('duplicate-join')
  expect(queued).toEqual([])
  expect((await store.getChannel(WS, CHANNEL))?.backfill?.status).toBe('completed')
})

test('a rejoin that arrives before the earlier leave loads the messages missed while out', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'left', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  queued.length = 0
  const joined = (eventId: string, eventTs: string) => ({
    kind: 'event' as const, workspaceId: WS, eventId,
    event: { kind: 'member-joined' as const, channelId: CHANNEL, userId: BOT, eventTs },
  })
  expect(await runSlackIngestJob(joined('Ev040001', '1700000100.000100'), ports)).toBe('bot-joined')
  const load = queued.shift()
  if (!load) throw new Error('backfill was not queued')
  expect(await runSlackIngestJob(load.job, ports)).toBe('completed')
  expect(await runSlackIngestJob(joined('Ev040003', '1700000300.000100'), ports)).toBe('bot-joined')
  expect(queued.map((entry) => entry.job.kind)).toEqual(['backfill'])
  expect(await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev040002',
    event: { kind: 'bot-left', channelId: CHANNEL, eventTs: '1700000200.000100' },
  }, ports)).toBe('bot-left')
  expect((await store.getChannel(WS, CHANNEL))?.membership).toBe('joined')
})

test('a deletion after unmapping removes the message before cleanup runs', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  await runSlackIngestJob(posted(RECENT_TS, 'MK-1 secret'), ports)
  queued.length = 0
  await updateSlackChannelTarget(WS, CHANNEL, null, admin, audit)
  expect(await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev040004',
    event: { kind: 'message-deleted', channelId: CHANNEL, ts: RECENT_TS, eventTs: `${NOW.getTime() / 1000}.000000` },
  }, ports)).toBe('deleted')
  expect(await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }])).toEqual([])
  expect((await store.listMessageRefsByKey(WS, 'MK-1', 10)).refs).toEqual([])
})

test('unmapping keeps deletion tombstones, so a late event cannot restore a deleted message', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  await runSlackIngestJob(posted(RECENT_TS, 'MK-1 secret'), ports)
  await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev030002',
    event: { kind: 'message-deleted', channelId: CHANNEL, ts: RECENT_TS, eventTs: `${NOW.getTime() / 1000}.000000` },
  }, ports)
  queued.length = 0
  await updateSlackChannelTarget(WS, CHANNEL, null, admin, audit)
  const purge = queued.find((entry) => entry.job.kind === 'prune')
  if (!purge) throw new Error('purge was not queued')
  expect(await runSlackIngestJob(purge.job, ports)).toBe('pruned')
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  expect(await runSlackIngestJob(posted(RECENT_TS, 'MK-1 secret'), ports)).toBe('skipped')
  expect(await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }])).toEqual([])
})

test('a remap restarts a queued retention cleanup against the new mapping', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  await runSlackIngestJob(posted(RECENT_TS, 'MK-1 new'), ports)
  queued.length = 0
  await updateSlackIngestSettings(WS, { retentionDays: 7, expectedRevision: 0 }, admin, audit)
  const prune = queued.shift()
  if (!prune) throw new Error('prune was not queued')
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-b' }, admin, audit)
  queued.length = 0
  expect(await runSlackIngestJob(prune.job, ports)).toBe('prune-restarted')
  const restarted = queued.shift()
  expect(restarted?.job).toMatchObject({ kind: 'prune', mode: 'expired', mappingRevision: 2 })
  if (!restarted) throw new Error('prune was not queued again')
  expect(await runSlackIngestJob(restarted.job, ports)).toBe('pruned')
  const [kept] = await store.getMessages(WS, [{ channelId: CHANNEL, ts: RECENT_TS }])
  expect(kept?.expiresAt).toBe(Math.floor(Number(RECENT_TS)) + 7 * 86_400)
})

test('unmapping deletes stored messages and a shorter retention prunes old ones', async () => {
  const { store, queued, ports } = createWorld()
  const admin = { config: ports.config, store, queue: ports.queue }
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await updateSlackChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, admin, audit)
  queued.length = 0
  const older = `${NOW.getTime() / 1000 - 20 * 86_400}.000000`
  await runSlackIngestJob(posted(older, 'MK-1 old'), ports)
  await runSlackIngestJob(posted(RECENT_TS, 'MK-1 new'), ports)

  expect(await updateSlackIngestSettings(WS, { retentionDays: 14, expectedRevision: 0 }, admin, audit))
    .toEqual({ retentionDays: 14, settingsRevision: 1 })
  const prune = queued.shift()
  expect(prune?.job).toEqual({ kind: 'prune', workspaceId: WS, channelId: CHANNEL, mode: 'expired', mappingRevision: 1 })
  if (!prune) throw new Error('prune was not queued')
  expect(await runSlackIngestJob(prune.job, ports)).toBe('pruned')
  expect((await store.listMessageRefsByKey(WS, 'MK-1', 10)).refs).toEqual([{ channelId: CHANNEL, ts: RECENT_TS }])

  await updateSlackChannelTarget(WS, CHANNEL, null, admin, audit)
  const purge = queued.shift()
  expect(purge?.job).toEqual({ kind: 'prune', workspaceId: WS, channelId: CHANNEL, mode: 'all', mappingRevision: 2 })
  if (!purge) throw new Error('purge was not queued')
  expect(await runSlackIngestJob(purge.job, ports)).toBe('pruned')
  expect(store.messages.size).toBe(0)
  await expect(updateSlackIngestSettings(WS, { retentionDays: 30, expectedRevision: 0 }, admin, audit)).rejects.toMatchObject({ code: 'SlackIngestSettingsConflict' })
})

test('a Work Item lists only messages in channels the caller can read, newest first', async () => {
  const { store, ports } = createWorld()
  const visible = 'C0VISIBLE1'
  const hidden = 'C0HIDDEN01'
  for (const [channelId, teamId] of [[visible, 'team-a'], [hidden, 'team-b']] as const) {
    await store.recordMembership(WS, { channelId, name: channelId.toLowerCase(), isPrivate: false, membership: 'joined', now: NOW.toISOString() })
    await store.setChannelTarget(WS, channelId, { kind: 'team', teamId }, 0, audit)
  }
  const older = `${NOW.getTime() / 1000 - 7_200}.000000`
  for (const [channelId, ts] of [[visible, older], [visible, RECENT_TS], [hidden, RECENT_TS]] as const) {
    await store.putMessage(WS, {
      channelId, ts, userId: AUTHOR, text: 'MK-9', version: ts, keys: ['MK-9'], permalink: 'https://example.slack.com/x', expiresAt: 9_999_999_999,
    }, 1, 0)
  }
  // The store answers oldest first, so only the read's own sort gives newest first.
  const readMessages = store.getMessages.bind(store)
  store.getMessages = async (workspaceId, refs) =>
    (await readMessages(workspaceId, refs)).sort((left, right) => left.ts.localeCompare(right.ts))
  const result = await listWorkItemSlackMessages(WS, 'MK-9', {
    store,
    canReadTarget: async (target) => target.teamId === 'team-a',
    now: () => NOW,
  })
  expect(result.truncated).toBe(false)
  expect(result.messages.map((message) => [message.channelId, message.ts])).toEqual([[visible, older], [visible, RECENT_TS]])
  expect(result.messages[0]).toMatchObject({ channelName: 'c0visible1', authorId: AUTHOR, text: 'MK-9' })
  expect((await listWorkItemSlackMessages(WS, 'MK-404', { store, canReadTarget: async () => true, now: () => NOW })).messages).toEqual([])
  expect(ports.config).toBeDefined()

  // An index that still points at a message whose edit removed the key does not list it.
  const edited = `${NOW.getTime() / 1000 - 3_600}.000000`
  await store.putMessage(WS, {
    channelId: visible, ts: edited, userId: AUTHOR, text: 'MK-1 only', version: edited, keys: ['MK-1'], permalink: 'https://example.slack.com/x', expiresAt: 9_999_999_999,
  }, 1, 0)
  const lagging = store.listMessageRefsByKey.bind(store)
  store.listMessageRefsByKey = async (workspaceId, key, limit) => {
    const page = await lagging(workspaceId, key, limit)
    return { ...page, refs: [...page.refs, { channelId: visible, ts: edited }] }
  }
  const stale = await listWorkItemSlackMessages(WS, 'MK-9', { store, canReadTarget: async () => true, now: () => NOW })
  expect(stale.messages.map((message) => message.ts)).not.toContain(edited)
})

test('a channel remapped while its messages are read is left out of the list', async () => {
  const { store } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  await store.putMessage(WS, {
    channelId: CHANNEL, ts: RECENT_TS, userId: AUTHOR, text: 'MK-9', version: RECENT_TS, keys: ['MK-9'], permalink: 'https://example.slack.com/x', expiresAt: 9_999_999_999,
  }, 1, 0)
  const result = await listWorkItemSlackMessages(WS, 'MK-9', {
    store,
    canReadTarget: async (target) => {
      // An administrator moves the channel to a Team the caller cannot read, after the check.
      await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-b' }, 1, audit)
      return target.teamId === 'team-a'
    },
    now: () => NOW,
  })
  expect(result.messages).toEqual([])
})

test('a remapped channel does not take places in the list from readable messages', async () => {
  const { store } = createWorld()
  const other = 'C087654321'
  for (const channelId of [CHANNEL, other]) {
    await store.recordMembership(WS, { channelId, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
    await store.setChannelTarget(WS, channelId, { kind: 'team', teamId: 'team-a' }, 0, audit)
  }
  const message = (channelId: string, ts: string) => ({
    channelId, ts, userId: AUTHOR, text: 'MK-9', version: ts, keys: ['MK-9'], permalink: 'https://example.slack.com/x', expiresAt: 9_999_999_999,
  })
  // The newest message is in the channel that is remapped; 50 older ones stay readable.
  await store.putMessage(WS, message(CHANNEL, `${NOW.getTime() / 1000 - 10}.000100`), 1, 0)
  for (let index = 0; index < 50; index += 1) {
    await store.putMessage(WS, message(other, `${NOW.getTime() / 1000 - 1000 - index}.000100`), 1, 0)
  }
  let remapped = false
  const result = await listWorkItemSlackMessages(WS, 'MK-9', {
    store,
    canReadTarget: async () => {
      if (!remapped) {
        remapped = true
        await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-b' }, 1, audit)
      }
      return true
    },
    now: () => NOW,
  })
  expect(result.messages).toHaveLength(50)
  expect(result.messages.every((view) => view.channelId === other)).toBe(true)
  expect(result.truncated).toBe(false)
})

test('a bot token from another team is refused and its installation is not saved', async () => {
  const { store, slack, ports } = createWorld()
  slack.teamId = 'T999999999'
  await expect(runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev012360',
    event: { kind: 'member-joined', channelId: CHANNEL, userId: BOT },
  }, ports)).rejects.toMatchObject({ code: 'SlackTeamMismatch' })
  expect(await store.getInstallation(WS)).toBeUndefined()
})

test('a deleted thread ends only that thread, and a repeated replies cursor stops the load', async () => {
  const { store, slack, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const base = NOW.getTime() / 1000 - 5_000
  const gone = `${base + 2}.000100`
  const older = `${base + 1}.000100`
  slack.pages.set('', {
    messages: [
      { type: 'message', user: AUTHOR, ts: gone, text: 'MK-1', thread_ts: gone, reply_count: 1 },
      { type: 'message', user: AUTHOR, ts: older, text: 'MK-1 older' },
    ],
  })
  slack.repliesErrors.set(gone, new SlackIngestError('not-found', 'SlackThreadNotFound', 'gone'))
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
  try {
    expect(await runSlackIngestJob({ kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }, ports)).toBe('completed')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('was not found'), { channelId: CHANNEL, parentTs: gone })
  } finally {
    warn.mockRestore()
  }
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 2 })

  // A cursor handed back unchanged fails the job, keeping the count of what it stored.
  const loop = `${base + 3}.000100`
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: loop, text: 'MK-1 loop', thread_ts: loop, reply_count: 2 }] })
  slack.replyCursors.set(loop, 'same')
  slack.replyPages.set(`${loop}#same`, { messages: [], nextCursor: 'same' })
  // The first load advanced to step 1, so a page of the same load carries that step.
  await expect(runSlackIngestJob({ kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1, step: 1 }, ports))
    .rejects.toMatchObject({ code: 'SlackCursorRepeated' })
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'running', importedCount: 3 })
})

test('a thread parent read with the last place of the budget does not ask for its replies', async () => {
  const { store, slack, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const parent = `${NOW.getTime() / 1000 - 600}.000100`
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: parent, text: 'MK-1', thread_ts: parent, reply_count: 1 }] })
  expect(await runSlackIngestJob({
    kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1, examined: SLACK_BACKFILL_MESSAGE_LIMIT - 1,
  }, ports)).toBe('completed')
  expect(slack.calls).not.toContain('conversations.replies')
})

test('a bot token changed within the same team is checked again before it is used', async () => {
  const { store, slack, ports } = createWorld()
  const event: SlackIngestJob = {
    kind: 'event', workspaceId: WS, eventId: 'Ev012370',
    event: { kind: 'member-joined', channelId: CHANNEL, userId: BOT },
  }
  expect(await runSlackIngestJob(event, ports)).toBe('bot-joined')
  const saved = await store.getInstallation(WS)
  expect(saved?.tokenFingerprint).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(JSON.stringify(saved)).not.toContain(config.botToken)
  expect(slack.calls.filter((call) => call === 'auth.test')).toHaveLength(1)
  // The same token reuses the checked installation.
  expect(await runSlackIngestJob({ ...event, eventId: 'Ev012371' }, ports)).toBe('bot-joined')
  expect(slack.calls.filter((call) => call === 'auth.test')).toHaveLength(1)
  // A new token of another team in the secret, with the team ID left unchanged, is refused.
  slack.teamId = 'T999999999'
  const rotated = { ...ports, config: { read: async () => ({ ...config, botToken: 'xoxb-9999999999-rotated' }) } }
  await expect(runSlackIngestJob({ ...event, eventId: 'Ev012372' }, rotated)).rejects.toMatchObject({ code: 'SlackTeamMismatch' })
  expect(slack.calls.filter((call) => call === 'auth.test')).toHaveLength(2)
  expect((await store.getInstallation(WS))?.tokenFingerprint).toBe(saved?.tokenFingerprint)
})

test('a backfill page delivered again does not fork the load, and resends a lost next page', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const base = NOW.getTime() / 1000 - 5_000
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: `${base + 2}.000100`, text: 'MK-1 new' }], nextCursor: 'p2' })
  slack.pages.set('p2', { messages: [{ type: 'message', user: AUTHOR, ts: `${base + 1}.000100`, text: 'MK-1 old' }] })
  const first: SlackIngestJob = { kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }

  // The first delivery advances the load and queues the next page once.
  expect(await runSlackIngestJob(first, ports)).toBe('page-loaded')
  expect(queued.map((entry) => entry.job)).toEqual([{ ...first, cursor: 'p2', examined: 1, step: 1 }])
  // The same page delivered again, as when its acknowledgement was lost, sends the next page
  // again instead of loading the page a second time.
  expect(await runSlackIngestJob(first, ports)).toBe('continuation-resent')
  expect(queued).toHaveLength(2)
  expect(queued[1]?.job).toEqual(queued[0]?.job)
  const next = queued[0]?.job
  if (!next) throw new Error('next page was not queued')
  // Only one of the two copies of the next page completes the load.
  expect(await runSlackIngestJob(next, ports)).toBe('completed')
  expect(await runSlackIngestJob(next, ports)).toBe('duplicate')
  expect(await runSlackIngestJob(first, ports)).toBe('duplicate')
  expect(queued).toHaveLength(2)
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 2 })
})

test('a rate-limited page from before a leave and rejoin does not advance the rejoin load', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', eventTs: '1700000000.000001', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const base = NOW.getTime() / 1000 - 5_000
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: `${base + 1}.000100`, text: 'MK-1' }] })
  // The mapping's first page is refused, so its retry waits in the queue.
  slack.historyError = new SlackRateLimitedError(30)
  expect(await runSlackIngestJob({ kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1 }, ports)).toBe('rate-limited')
  const staleRetry = queued.shift()?.job
  if (!staleRetry) throw new Error('retry was not queued')
  // The bot leaves and joins again, which starts a new load under the same mapping.
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'left', eventTs: '1700000000.000002', now: NOW.toISOString() })
  expect(await runSlackIngestJob({
    kind: 'event', workspaceId: WS, eventId: 'Ev012380',
    event: { kind: 'member-joined', channelId: CHANNEL, userId: BOT, eventTs: '1700000000.000003' },
  }, ports)).toBe('bot-joined')
  const rejoin = queued.shift()?.job
  expect(rejoin).toMatchObject({ kind: 'backfill', load: 'Ev012380' })
  if (!rejoin) throw new Error('rejoin load was not queued')
  expect(await runSlackIngestJob(staleRetry, ports)).toBe('superseded')
  expect(await runSlackIngestJob(rejoin, ports)).toBe('completed')
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'completed', importedCount: 1 })
})

test('an older join that finishes after a newer one does not replace the newer load', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'left', eventTs: '1700000000.000001', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const join = (eventId: string, eventTs: string): SlackIngestJob => ({
    kind: 'event', workspaceId: WS, eventId,
    event: { kind: 'member-joined', channelId: CHANNEL, userId: BOT, eventTs },
  })
  // While the older join reads the channel, a newer join is recorded and starts its load.
  const original = slack.conversationInfo.bind(slack)
  let newer: Promise<string> | undefined
  slack.conversationInfo = async () => {
    slack.conversationInfo = original
    newer = runSlackIngestJob(join('Ev012391', '1700000000.000003'), ports)
    await newer
    return await original()
  }
  expect(await runSlackIngestJob(join('Ev012390', '1700000000.000002'), ports)).toBe('stale-membership')
  expect(await newer).toBe('bot-joined')
  expect(queued.map((entry) => entry.job)).toEqual([
    { kind: 'backfill', workspaceId: WS, channelId: CHANNEL, mappingRevision: 1, load: 'Ev012391' },
  ])
  expect((await store.getChannel(WS, CHANNEL))?.backfillProgress).toEqual({ step: 0, load: 'Ev012391' })
})

test('a redelivered join keeps its own load once that load has advanced', async () => {
  const { store, slack, queued, ports } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'left', eventTs: '1700000000.000001', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  const base = NOW.getTime() / 1000 - 5_000
  slack.pages.set('', { messages: [{ type: 'message', user: AUTHOR, ts: `${base + 2}.000100`, text: 'MK-1' }], nextCursor: 'p2' })
  const join: SlackIngestJob = {
    kind: 'event', workspaceId: WS, eventId: 'Ev012395',
    event: { kind: 'member-joined', channelId: CHANNEL, userId: BOT, eventTs: '1700000000.000002' },
  }
  expect(await runSlackIngestJob(join, ports)).toBe('bot-joined')
  const first = queued.shift()?.job
  if (first?.kind !== 'backfill') throw new Error('first page was not queued')
  // The redelivered join reads the load as pending, and the first page runs while it waits on Slack.
  const original = slack.conversationInfo.bind(slack)
  slack.conversationInfo = async () => {
    slack.conversationInfo = original
    expect(await runSlackIngestJob(first, ports)).toBe('page-loaded')
    return await original()
  }
  expect(await runSlackIngestJob(join, ports)).toBe('duplicate-join')
  expect((await store.getChannel(WS, CHANNEL))?.backfillProgress).toMatchObject({ step: 1, load: 'Ev012395' })
  expect((await store.getChannel(WS, CHANNEL))?.backfill).toEqual({ status: 'running', importedCount: 1 })
  expect(queued.map((entry) => entry.job)).toEqual([{ ...first, cursor: 'p2', examined: 1, step: 1 }])
})

test('a question finds messages with its terms only in channels the caller can read', async () => {
  const { store } = createWorld()
  const visible = 'C0VISIBLE1'
  const hidden = 'C0HIDDEN01'
  for (const [channelId, teamId] of [[visible, 'team-a'], [hidden, 'team-b']] as const) {
    await store.recordMembership(WS, { channelId, name: channelId.toLowerCase(), isPrivate: false, membership: 'joined', now: NOW.toISOString() })
    await store.setChannelTarget(WS, channelId, { kind: 'team', teamId }, 0, audit)
  }
  const older = `${NOW.getTime() / 1000 - 7_200}.000000`
  const stale = `${NOW.getTime() / 1000 - 400 * 86_400}.000000`
  for (const [channelId, ts, text] of [
    [visible, older, 'ログイン画面のリリースは明日'],
    [visible, RECENT_TS, 'Login fix merged'],
    [visible, stale, 'ログイン 古い発言'],
    [hidden, RECENT_TS, 'ログイン 別 Team'],
  ] as const) {
    await store.putMessage(WS, {
      channelId, ts, userId: AUTHOR, text, version: ts, keys: [], permalink: 'https://example.slack.com/x', expiresAt: 9_999_999_999,
    }, 1, 0)
  }
  const ports = { store, canReadTarget: async (target: { teamId: string }) => target.teamId === 'team-a', now: () => NOW }
  const matches = await searchSlackMessages(WS, ['ログイン', 'リリース', 'login'], 8, ports)
  expect(matches.map((match) => [match.message.ts, match.score])).toEqual([[older, 2], [RECENT_TS, 1]])
  expect(matches[0]).toMatchObject({ mappingRevision: 1, target: { kind: 'team', teamId: 'team-a' } })
  expect(await searchSlackMessages(WS, [], 8, ports)).toEqual([])

  const read = await readSlackMessageSource(WS, visible, older, ports)
  expect(read).toMatchObject({ version: older, mappingRevision: 1, message: { text: 'ログイン画面のリリースは明日' } })
  expect(await readSlackMessageSource(WS, hidden, RECENT_TS, ports)).toBeUndefined()
  expect(await readSlackMessageSource(WS, visible, stale, ports)).toBeUndefined()
})

test('a channel remapped while a question reads it is left out of the matches', async () => {
  const { store } = createWorld()
  await store.recordMembership(WS, { channelId: CHANNEL, isPrivate: false, membership: 'joined', now: NOW.toISOString() })
  await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-a' }, 0, audit)
  await store.putMessage(WS, {
    channelId: CHANNEL, ts: RECENT_TS, userId: AUTHOR, text: 'deploy done', version: RECENT_TS, keys: [], permalink: 'https://example.slack.com/x', expiresAt: 9_999_999_999,
  }, 1, 0)
  const listRecent = store.listRecentChannelMessages.bind(store)
  store.listRecentChannelMessages = async (...args) => {
    const page = await listRecent(...args)
    await store.setChannelTarget(WS, CHANNEL, { kind: 'team', teamId: 'team-b' }, 1, audit)
    return page
  }
  const matches = await searchSlackMessages(WS, ['deploy'], 8, {
    store,
    canReadTarget: async () => true,
    now: () => NOW,
  })
  expect(matches).toEqual([])
})
