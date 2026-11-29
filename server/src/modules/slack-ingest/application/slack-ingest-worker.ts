import {
  isSlackTs,
  readSlackMessageContent,
  type SlackMessageContent,
} from '../domain/slack-events'
import {
  buildSlackPermalink,
  extractWorkItemKeys,
  messageExpiresAt,
  readSlackTeamOrigin,
  retentionCutoffTs,
} from '../domain/slack-message'
import { slackTokenFingerprint } from '../domain/slack-token-fingerprint'
import { SlackIngestError, SlackRateLimitedError } from '../errors'
import type {
  SlackBackfillThreadCheckpoint,
  SlackChannelRecord,
  SlackHistoryPage,
  SlackIngestConfigSource,
  SlackIngestJob,
  SlackIngestQueue,
  SlackIngestStore,
  SlackIngestSettings,
  SlackInstallation,
  SlackMessageWriteOutcome,
  SlackWebApi,
} from './ports/slack-ingest-ports'

/** Most messages and replies loaded for one mapping. */
export const SLACK_BACKFILL_MESSAGE_LIMIT = 2_000

/** Most replies loaded from one thread. */
export const SLACK_BACKFILL_REPLY_LIMIT = 200

/** Most stored messages one prune job deletes before queueing the rest. */
const PRUNE_BATCH_LIMIT = 1_000

/** Seconds a deletion tombstone is kept, longer than Slack redelivers an event. */
const TOMBSTONE_SECONDS = 15 * 86_400

/** Seconds an author name is cached. */
const USER_NAME_CACHE_SECONDS = 7 * 86_400

/** Milliseconds `auth.test` results are reused. */
const INSTALLATION_MAX_AGE_MS = 86_400_000

/** Longest delay SQS accepts on a message. */
const MAX_QUEUE_DELAY_SECONDS = 900

/** Ports of the worker. */
export type SlackIngestWorkerPorts = {
  /** Slack app settings. */
  config: SlackIngestConfigSource
  /** Ingest rows. */
  store: SlackIngestStore
  /** Worker queue, for follow-up pages and retries. */
  queue: SlackIngestQueue
  /**
   * Creates a Web API client with the bot token.
   *
   * @param botToken - Bot token.
   * @returns The client.
   */
  createSlackWebApi(botToken: string): SlackWebApi
  /**
   * Reports whether the Workspace still allows normal access (not closing or closed).
   *
   * @param workspaceId - Workspace ID.
   * @returns Whether ingest may change its data.
   */
  isWorkspaceActive(workspaceId: string): Promise<boolean>
  /**
   * Returns the current time.
   *
   * @returns Now.
   */
  now(): Date
}

/** Per-job state shared by its steps. */
type JobContext = {
  /** Workspace ID. */
  workspaceId: string
  /** Ports. */
  ports: SlackIngestWorkerPorts
  /** Slack client. */
  slack: SlackWebApi
  /** Slack team the secret configures. */
  teamId: string
  /** Fingerprint of the bot token the secret configures. */
  tokenFingerprint: string
  /** Now. */
  now: Date
  /** Lazily checked installation. */
  installation?: SlackInstallation
  /** Settings read for this job, reread when a write finds them changed. */
  settings?: SlackIngestSettings
}

/** Attempts of one message write when the retention changes underneath it. */
const RETENTION_RETRY_ATTEMPTS = 3

/**
 * Reads the Workspace settings once per job.
 *
 * @param context - Job context.
 * @param refresh - Whether to read them again.
 * @returns The settings.
 */
async function readSettings(context: JobContext, refresh = false): Promise<SlackIngestSettings> {
  if (!context.settings || refresh) context.settings = await context.ports.store.getSettings(context.workspaceId)
  return context.settings
}

/**
 * Runs one ingest job. A Slack 429 queues the same job again after the delay Slack asked for.
 *
 * @param job - Job from the queue.
 * @param ports - Ports.
 * @returns What happened, for logs.
 * @throws Error for failures the queue should retry.
 */
export async function runSlackIngestJob(job: SlackIngestJob, ports: SlackIngestWorkerPorts): Promise<string> {
  // Deleting stored messages needs no Slack credentials, so it also runs after the app is removed.
  if (job.kind === 'prune') return await runPrune(ports, job, ports.now())
  const config = await ports.config.read()
  // The operator removed the app or tied it to another Workspace; queued work for this one ends.
  if (!config || config.workspaceId !== job.workspaceId) return 'not-configured'
  // An event accepted for the previous Slack team does not write into the new installation.
  if (job.kind === 'event' && job.teamId !== undefined && job.teamId !== config.teamId) return 'not-configured'
  // A closing or closed Workspace takes no more ingest, including jobs queued before closure.
  if (!await ports.isWorkspaceActive(job.workspaceId)) return 'workspace-inactive'
  const context: JobContext = {
    workspaceId: job.workspaceId,
    ports,
    slack: ports.createSlackWebApi(config.botToken),
    teamId: config.teamId,
    tokenFingerprint: slackTokenFingerprint(config.botToken),
    now: ports.now(),
  }
  try {
    if (job.kind === 'event') return await applyEvent(context, job)
    return await runBackfillPage(context, job)
  } catch (error) {
    if (error instanceof SlackRateLimitedError) {
      await ports.queue.send(job, Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(1, error.retryAfterSeconds)))
      return 'rate-limited'
    }
    throw error
  }
}

/**
 * Reads the installation, calling `auth.test` when it is missing, a day old, or checked for
 * another Slack team or bot token than the secret now configures.
 *
 * @param context - Job context.
 * @returns The installation.
 * @throws SlackIngestError `unavailable` when Slack returns a team URL that is not Slack's, or
 * the bot token belongs to another team than the configured one.
 */
async function readInstallation(context: JobContext): Promise<SlackInstallation> {
  if (context.installation) return context.installation
  const stored = await context.ports.store.getInstallation(context.workspaceId)
  // An app installed again in another team has another bot and team URL, and a new token is
  // checked before it is used even when the team stays the same.
  const sameToken = stored?.teamId === context.teamId && stored.tokenFingerprint === context.tokenFingerprint
  if (stored && sameToken && context.now.getTime() - Date.parse(stored.checkedAt) < INSTALLATION_MAX_AGE_MS) {
    context.installation = stored
    return stored
  }
  const result = await context.slack.authTest()
  // A token from another team would store that team's bot and URL under the configured team.
  if (result.teamId !== context.teamId) {
    throw new SlackIngestError('unavailable', 'SlackTeamMismatch', 'The Slack bot token belongs to another team.')
  }
  const teamOrigin = readSlackTeamOrigin(result.url)
  if (!teamOrigin) throw new SlackIngestError('unavailable', 'SlackTeamUrlInvalid', 'Slack returned an unexpected team URL.')
  const installation = { teamId: context.teamId, tokenFingerprint: context.tokenFingerprint, teamOrigin, botUserId: result.userId, checkedAt: context.now.toISOString() }
  await context.ports.store.putInstallation(context.workspaceId, installation)
  context.installation = installation
  return installation
}

/**
 * Reads an author's display name from the cache or Slack.
 *
 * @param context - Job context.
 * @param userId - Slack user ID.
 * @returns The name, when Slack has one.
 */
async function readAuthorName(context: JobContext, userId: string): Promise<string | undefined> {
  const cached = await context.ports.store.getUserName(context.workspaceId, userId)
  if (cached !== undefined) return cached ?? undefined
  const name = await context.slack.userName(userId)
  await context.ports.store.putUserName(
    context.workspaceId,
    userId,
    name,
    Math.floor(context.now.getTime() / 1000) + USER_NAME_CACHE_SECONDS,
  )
  return name ?? undefined
}

/**
 * Stores one message of a mapped channel when it is inside the retention period.
 *
 * @param context - Job context.
 * @param message - Normalized message.
 * @param mappingRevision - Channel mapping revision the job read.
 * @returns The write outcome, or `expired` for a message past the retention.
 * @throws SlackIngestError `unavailable` when the retention changed on every attempt.
 */
async function storeMessage(
  context: JobContext,
  message: SlackMessageContent,
  mappingRevision: number,
): Promise<SlackMessageWriteOutcome | 'expired'> {
  const nowSeconds = Math.floor(context.now.getTime() / 1000)
  for (let attempt = 1; ; attempt += 1) {
    const settings = await readSettings(context, attempt > 1)
    if (message.ts < retentionCutoffTs(nowSeconds, settings.retentionDays)) return 'expired'
    const installation = await readInstallation(context)
    const authorName = await readAuthorName(context, message.userId)
    // The write is fenced on the settings revision, so its expiry follows the current retention.
    const outcome = await context.ports.store.putMessage(context.workspaceId, {
      ...message,
      ...(authorName ? { authorName } : {}),
      keys: extractWorkItemKeys(message.text),
      permalink: buildSlackPermalink(installation.teamOrigin, message.channelId, message.ts, message.threadTs),
      expiresAt: messageExpiresAt(message.ts, settings.retentionDays),
    }, mappingRevision, settings.revision)
    if (outcome !== 'retention-changed') return outcome
    if (attempt >= RETENTION_RETRY_ATTEMPTS) {
      // Fail the job so the queue retries it instead of dropping the message.
      throw new SlackIngestError('unavailable', 'SlackRetentionChanging', 'The retention kept changing while a message was stored.')
    }
  }
}

/**
 * Records a channel the bot is in but has not seen yet, so that an administrator can map it.
 *
 * @param context - Job context.
 * @param channelId - Channel ID.
 * @param eventTs - Timestamp of the join event, which orders it against a leave.
 * @returns The channel row, unchanged when a newer leave was already recorded.
 */
async function recordJoinedChannel(context: JobContext, channelId: string, eventTs?: string): Promise<SlackChannelRecord> {
  const info = await context.slack.conversationInfo(channelId)
  return await context.ports.store.recordMembership(context.workspaceId, {
    channelId,
    ...(info.name ? { name: info.name } : {}),
    isPrivate: info.isPrivate,
    membership: 'joined',
    ...(eventTs ? { eventTs } : {}),
    now: context.now.toISOString(),
  })
}

/**
 * Starts loading a mapped channel's earlier messages.
 *
 * @param context - Job context.
 * @param channel - Mapped channel the bot is in.
 * @param load - Join event that starts the load, which fences pages of earlier loads.
 * @param joinEventTs - Timestamp of that join, when Slack sent one; the load starts only while
 * it is the last membership change recorded.
 * @returns `started` when the first page was sent, `own-load` when a redelivered join found its
 * load already running, and `stale` when a newer join or a mapping change took over.
 */
async function startBackfill(
  context: JobContext,
  channel: SlackChannelRecord,
  load: string,
  joinEventTs?: string,
): Promise<'started' | 'own-load' | 'stale'> {
  const started = await context.ports.store.updateBackfill(
    context.workspaceId,
    channel.channelId,
    channel.mappingRevision,
    { status: 'pending', importedCount: 0 },
    context.now.toISOString(),
    // A new load starts from step 0 under its own ID, so pages still queued from an earlier load
    // of the same mapping, such as a rate-limited retry from before a leave, stop.
    { next: { step: 0, load }, newLoad: true, ...(joinEventTs ? { joinEventTs } : {}) },
  )
  if (!started) {
    // A redelivered join finds its own load. It sends the first page again only while that page
    // has not run, as when the first send failed; a load that advanced keeps its checkpoint.
    const current = await context.ports.store.getChannel(context.workspaceId, channel.channelId)
    const firstPageWaiting = current?.backfillProgress?.load === load && current.backfillProgress.step === 0 &&
      current.backfill?.status === 'pending' && current.mappingRevision === channel.mappingRevision
    if (!firstPageWaiting) return current?.backfillProgress?.load === load ? 'own-load' : 'stale'
  }
  await context.ports.queue.send({
    kind: 'backfill',
    workspaceId: context.workspaceId,
    channelId: channel.channelId,
    mappingRevision: channel.mappingRevision,
    load,
  })
  return 'started'
}

/**
 * Applies one Slack event.
 *
 * @param context - Job context.
 * @param job - Event job.
 * @returns What happened.
 */
async function applyEvent(context: JobContext, job: Extract<SlackIngestJob, { kind: 'event' }>): Promise<string> {
  const { event } = job
  const { store } = context.ports
  if (event.kind === 'member-joined') {
    const installation = await readInstallation(context)
    if (event.userId !== installation.botUserId) return 'ignored-member'
    const before = await store.getChannel(context.workspaceId, event.channelId)
    if (event.eventTs && before?.membershipEventTs && event.eventTs < before.membershipEventTs) return 'stale-membership'
    // A redelivered join does not restart a load that is already running or done. A load still
    // `pending` may have failed to queue, so the retry queues it again. A later rejoin has a newer
    // event timestamp and loads the messages posted while the bot was out.
    const redelivered = event.eventTs && before?.membershipEventTs
      ? event.eventTs === before.membershipEventTs
      : before?.membership === 'joined'
    const loading = redelivered && before?.membership === 'joined' &&
      (before.backfill?.status === 'running' || before.backfill?.status === 'completed')
    if (loading) return 'duplicate-join'
    const channel = await recordJoinedChannel(context, event.channelId, event.eventTs)
    // A join older than a recorded leave changes nothing.
    if (channel.membership !== 'joined') return 'stale-membership'
    // A newer join or leave recorded while this one was read leaves the load to that event.
    if (event.eventTs && channel.membershipEventTs !== event.eventTs) return 'stale-membership'
    if (channel.target) {
      const outcome = await startBackfill(context, channel, job.eventId, event.eventTs)
      if (outcome === 'own-load') return 'duplicate-join'
      if (outcome === 'stale') return 'stale-membership'
    }
    return 'bot-joined'
  }
  if (event.kind === 'bot-left') {
    const existing = await store.getChannel(context.workspaceId, event.channelId)
    await store.recordMembership(context.workspaceId, {
      channelId: event.channelId,
      ...(existing?.name ? { name: existing.name } : {}),
      isPrivate: existing?.isPrivate ?? false,
      membership: 'left',
      ...(event.eventTs ? { eventTs: event.eventTs } : {}),
      now: context.now.toISOString(),
    })
    return 'bot-left'
  }
  if (event.kind === 'message-deleted') {
    // A deletion applies even after the channel was unmapped, while cleanup has not yet removed
    // the messages kept under the earlier mapping. A channel never seen has nothing stored.
    if (!await store.getChannel(context.workspaceId, event.channelId)) return 'unmapped'
    await store.deleteMessage(
      context.workspaceId,
      { channelId: event.channelId, ts: event.ts },
      event.eventTs,
      Math.floor(context.now.getTime() / 1000) + TOMBSTONE_SECONDS,
    )
    return 'deleted'
  }
  const channelId = event.message.channelId
  // Only a new post records an unseen channel; an edit may lack `channel_type`, so it never does.
  const channel = await store.getChannel(context.workspaceId, channelId)
    ?? (event.kind === 'message-posted' ? await recordJoinedChannel(context, channelId) : undefined)
  if (!channel?.target) return 'unmapped'
  const outcome = await storeMessage(context, event.message, channel.mappingRevision)
  return outcome === 'written' ? 'stored' : 'skipped'
}

/**
 * Loads one history page of a mapped channel, with the replies of its threads, and queues the next.
 *
 * @param context - Job context.
 * @param job - Backfill job.
 * @returns What happened.
 */
async function runBackfillPage(context: JobContext, job: Extract<SlackIngestJob, { kind: 'backfill' }>): Promise<string> {
  const { store } = context.ports
  const channel = await store.getChannel(context.workspaceId, job.channelId)
  if (!channel?.target || channel.mappingRevision !== job.mappingRevision) return 'superseded'
  const step = job.step ?? 0
  const stored = channel.backfillProgress ?? { step: 0 }
  // A page of an earlier load under the same mapping, from before a leave and rejoin, stops.
  if (stored.load !== job.load) return 'superseded'
  const loadRef = job.load === undefined ? {} : { load: job.load }
  if (stored.step !== step) {
    // The page was delivered again after it advanced the load. If the send of the next page was
    // what failed, send it again; a duplicate of that page then stops at its own advance.
    if (stored.step === step + 1 && stored.continuation && channel.backfill?.status === 'running') {
      await context.ports.queue.send({
        kind: 'backfill',
        workspaceId: job.workspaceId,
        channelId: job.channelId,
        mappingRevision: job.mappingRevision,
        cursor: stored.continuation.cursor,
        examined: stored.continuation.examined,
        step: stored.step,
        ...loadRef,
      })
      return 'continuation-resent'
    }
    return 'duplicate'
  }
  // Writes during the page keep the step, so they fail once another delivery advanced it.
  const sameStep = { expected: { step, ...loadRef }, next: stored }
  const nowIso = context.now.toISOString()
  if (channel.membership !== 'joined') {
    await store.updateBackfill(context.workspaceId, job.channelId, job.mappingRevision, {
      status: 'failed',
      importedCount: channel.backfill?.importedCount ?? 0,
    }, nowIso, sameStep)
    return 'not-member'
  }
  const settings = await readSettings(context)
  const oldest = retentionCutoffTs(Math.floor(context.now.getTime() / 1000), settings.retentionDays)
  const previous = channel.backfill?.importedCount ?? 0
  let imported = 0
  // Every message read counts toward the limit, so already stored or skipped ones also end the load.
  let examined = job.examined ?? 0
  let examinedAtCheckpoint = examined
  let loadedBeforeTs = job.resumeBeforeTs
  // Thread being read when a rate limit hit, with the reply page to ask for again.
  let inThread: SlackBackfillThreadCheckpoint | undefined
  const page = await context.slack.history(job.channelId, oldest, job.cursor)
  /**
   * Reads the replies of one thread, following the reply cursor while the thread and load
   * budgets last, since Slack may end a page early.
   *
   * @param parentTs - `ts` of the thread's parent.
   * @param startCount - Replies of this thread already read.
   * @param startCursor - Reply page to start from.
   * @returns `unmapped` when the channel's mapping changed during the load.
   */
  const loadReplies = async (parentTs: string, startCount: number, startCursor?: string): Promise<'done' | 'unmapped'> => {
    let threadCount = startCount
    let replyCursor = startCursor
    do {
      inThread = { parentTs, count: threadCount, examined, ...(replyCursor ? { cursor: replyCursor } : {}) }
      let replies: SlackHistoryPage
      try {
        replies = await context.slack.replies(job.channelId, parentTs, oldest, replyCursor)
      } catch (error) {
        // A thread deleted after its parent was listed ends that thread only, and is logged so a
        // completed load that skipped it can be told apart.
        if (error instanceof SlackIngestError && error.code === 'SlackThreadNotFound') {
          console.warn('Slack thread was not found during backfill; its replies were skipped.', { channelId: job.channelId, parentTs })
          break
        }
        throw error
      }
      for (const rawReply of replies.messages) {
        if (threadCount >= SLACK_BACKFILL_REPLY_LIMIT || examined >= SLACK_BACKFILL_MESSAGE_LIMIT) break
        // conversations.replies lists the parent first; it was counted with the history page.
        if (readRawTs(rawReply) === parentTs) continue
        // Every reply read counts, including bot and system replies that are not stored.
        threadCount += 1
        examined += 1
        const reply = readSlackMessageContent(job.channelId, rawReply)
        if (!reply?.threadTs) continue
        const outcome = await storeMessage(context, reply, job.mappingRevision)
        if (outcome === 'unmapped') return 'unmapped'
        if (outcome === 'written') imported += 1
      }
      // A cursor Slack hands back unchanged would read the same page forever.
      if (replies.nextCursor !== undefined && replies.nextCursor === replyCursor) {
        throw new SlackIngestError('unavailable', 'SlackCursorRepeated', 'Slack returned the same replies cursor again.')
      }
      replyCursor = replies.nextCursor
    } while (replyCursor && threadCount < SLACK_BACKFILL_REPLY_LIMIT && examined < SLACK_BACKFILL_MESSAGE_LIMIT)
    inThread = undefined
    return 'done'
  }
  try {
    // Finish the thread a rate limit stopped first. Its parent is already stored and counted, and
    // may have left the history window if the retention cutoff moved while the job waited.
    if (job.thread && examined < SLACK_BACKFILL_MESSAGE_LIMIT) {
      if (await loadReplies(job.thread.parentTs, job.thread.count, job.thread.cursor) === 'unmapped') return 'superseded'
      loadedBeforeTs = job.thread.parentTs
      examinedAtCheckpoint = examined
    }
    // History lists newest first, so a resumed page skips what the earlier attempts loaded.
    const resumeBeforeTs = job.thread?.parentTs ?? job.resumeBeforeTs
    for (const raw of page.messages) {
      if (examined >= SLACK_BACKFILL_MESSAGE_LIMIT) break
      const rawTs = readRawTs(raw)
      if (rawTs && resumeBeforeTs && rawTs >= resumeBeforeTs) continue
      examined += 1
      const message = readSlackMessageContent(job.channelId, raw)
      if (message) {
        const outcome = await storeMessage(context, message, job.mappingRevision)
        if (outcome === 'unmapped') return 'superseded'
        if (outcome === 'written') imported += 1
      }
      const parentTs = readThreadParentTs(raw)
      // A parent read with the last place of the budget leaves its replies unread.
      if (parentTs && examined < SLACK_BACKFILL_MESSAGE_LIMIT && await loadReplies(parentTs, 0) === 'unmapped') {
        return 'superseded'
      }
      if (rawTs) {
        loadedBeforeTs = rawTs
        examinedAtCheckpoint = examined
      }
    }
  } catch (error) {
    if (!(error instanceof SlackRateLimitedError)) {
      // Keep the count of what this attempt stored before the job fails and is retried.
      if (imported > 0) {
        await store.updateBackfill(context.workspaceId, job.channelId, job.mappingRevision, {
          status: 'running',
          importedCount: previous + imported,
        }, nowIso, sameStep)
      }
      throw error
    }
    // Keep what this attempt loaded and retry the same page from the first unfinished message,
    // and inside a thread from the reply page that was refused.
    const current = await store.updateBackfill(context.workspaceId, job.channelId, job.mappingRevision, {
      status: 'running',
      importedCount: previous + imported,
    }, nowIso, sameStep)
    if (!current) return 'superseded'
    const { thread: _done, ...rest } = job
    await context.ports.queue.send(
      {
        ...rest,
        ...(loadedBeforeTs ? { resumeBeforeTs: loadedBeforeTs } : {}),
        ...(inThread ? { thread: inThread, examined: inThread.examined } : { examined: examinedAtCheckpoint }),
      },
      Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(1, error.retryAfterSeconds)),
    )
    return 'rate-limited'
  }
  const total = previous + imported
  const more = page.nextCursor !== undefined && examined < SLACK_BACKFILL_MESSAGE_LIMIT
  // The advance is saved before the next page is sent, so only one delivery of this page sends it,
  // and a delivery after a lost send finds the continuation to send again.
  const continuation = more && page.nextCursor ? { cursor: page.nextCursor, examined } : undefined
  const current = await store.updateBackfill(context.workspaceId, job.channelId, job.mappingRevision, {
    status: more ? 'running' : 'completed',
    importedCount: total,
  }, nowIso, { expected: { step, ...loadRef }, next: { step: step + 1, ...loadRef, ...(continuation ? { continuation } : {}) } })
  if (!current) return 'duplicate'
  if (continuation) {
    await context.ports.queue.send({
      kind: 'backfill',
      workspaceId: job.workspaceId,
      channelId: job.channelId,
      mappingRevision: job.mappingRevision,
      cursor: continuation.cursor,
      examined: continuation.examined,
      step: step + 1,
      ...loadRef,
    })
  }
  return more ? 'page-loaded' : 'completed'
}

/**
 * Reads the `ts` of a raw history message.
 *
 * @param raw - Raw Slack message.
 * @returns The `ts`, when valid.
 */
function readRawTs(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const ts = Reflect.get(raw, 'ts')
  return isSlackTs(ts) ? ts : undefined
}

/**
 * Reads the parent timestamp of a history message that has replies.
 *
 * @param raw - Raw history message.
 * @returns The thread timestamp, when the message starts a thread with replies.
 */
function readThreadParentTs(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const replyCount = Reflect.get(raw, 'reply_count')
  const threadTs = Reflect.get(raw, 'thread_ts')
  const ts = Reflect.get(raw, 'ts')
  if (typeof replyCount !== 'number' || replyCount < 1 || !isSlackTs(threadTs) || threadTs !== ts) return undefined
  return threadTs
}

/**
 * Deletes a channel's stored messages after an unmapping, or those out of retention.
 *
 * @param ports - Worker ports.
 * @param job - Prune job.
 * @param now - Current time.
 * @returns What happened.
 */
async function runPrune(
  ports: SlackIngestWorkerPorts,
  job: Extract<SlackIngestJob, { kind: 'prune' }>,
  now: Date,
): Promise<string> {
  const { store } = ports
  const channel = await store.getChannel(job.workspaceId, job.channelId)
  let beforeTs: string | undefined
  let retentionDays: number | undefined
  if (job.mode === 'all') {
    // A newer mapping keeps the messages it loads.
    if (channel?.target && channel.mappingRevision !== job.mappingRevision) return 'superseded'
  } else {
    if (!channel?.target) return 'unmapped'
    const settings = await store.getSettings(job.workspaceId)
    retentionDays = settings.retentionDays
    beforeTs = retentionCutoffTs(Math.floor(now.getTime() / 1000), settings.retentionDays)
  }
  if (job.afterTs !== undefined && retentionDays !== undefined) {
    return await shortenExpiry(ports, job, job.afterTs, retentionDays)
  }
  const result = await store.deleteChannelMessages(
    job.workspaceId,
    job.channelId,
    beforeTs,
    PRUNE_BATCH_LIMIT,
    job.mappingRevision,
    job.deleteAfterTs,
  )
  if (result.superseded) {
    // A remap does not cancel retention cleanup: start it again against the new mapping.
    if (job.mode === 'expired') {
      const current = await store.getChannel(job.workspaceId, job.channelId)
      if (!current?.target) return 'unmapped'
      const { deleteAfterTs: _skipped, ...restart } = job
      await ports.queue.send({ ...restart, mappingRevision: current.mappingRevision })
      return 'prune-restarted'
    }
    return 'superseded'
  }
  if (!result.done) {
    await ports.queue.send({ ...job, ...(result.next ? { deleteAfterTs: result.next } : {}) })
    return 'prune-continues'
  }
  // The messages that stay still carry the expiry of the longer retention; shorten it too.
  if (retentionDays !== undefined) return await shortenExpiry(ports, job, undefined, retentionDays)
  return 'pruned'
}

/**
 * Shortens the expiry of a channel's remaining messages to the current retention, one page per
 * job.
 *
 * @param ports - Worker ports.
 * @param job - Expired prune job.
 * @param afterTs - Continues after this message, when given.
 * @param retentionDays - Days messages are kept.
 * @returns What happened, for logs.
 */
async function shortenExpiry(
  ports: SlackIngestWorkerPorts,
  job: Extract<SlackIngestJob, { kind: 'prune' }>,
  afterTs: string | undefined,
  retentionDays: number,
): Promise<string> {
  const { next } = await ports.store.shortenChannelExpiry(job.workspaceId, job.channelId, afterTs, retentionDays, PRUNE_BATCH_LIMIT)
  if (!next) return 'pruned'
  await ports.queue.send({ ...job, afterTs: next })
  return 'prune-continues'
}
