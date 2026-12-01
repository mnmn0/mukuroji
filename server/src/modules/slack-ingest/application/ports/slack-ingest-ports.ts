import type { SlackChannelBackfillStatus, SlackChannelTarget } from '@mukuroji/contracts'
import type { SlackInboundEvent, SlackMessageContent } from '../../domain/slack-events'
import type { SlackModalView } from '../../domain/slack-decision-modal'

/** Deployment settings of the Slack app, read from the operator's secret. */
export type SlackIngestConfig = {
  /** Slack app signing secret. */
  signingSecret: string
  /** Bot token (`xoxb-`). */
  botToken: string
  /** Slack team the app is installed in. */
  teamId: string
  /** Slack app ID; events from another app are refused when set. */
  appId?: string
  /** Mukuroji Workspace the Slack team is tied to. */
  workspaceId: string
}

/** Reads the Slack app settings. */
export interface SlackIngestConfigSource {
  /**
   * Reads the current settings.
   *
   * @returns The settings, or `undefined` when this deployment has no Slack app.
   */
  read(): Promise<SlackIngestConfig | undefined>
}

/** A membership change of the bot in one channel. */
export type SlackMembershipChange = {
  /** Channel ID. */
  channelId: string
  /** Channel name, when known. */
  name?: string
  /** Whether the channel is private. */
  isPrivate: boolean
  /** Membership after the change. */
  membership: 'joined' | 'left'
  /** Slack event timestamp that orders membership changes, when the change came from one. */
  eventTs?: string
  /** Time of the change. */
  now: string
}

/** Where a backfill stopped inside a thread. */
export type SlackBackfillThreadCheckpoint = {
  /** Parent message `ts`; the parent itself is already stored. */
  parentTs: string
  /** Reply page cursor to ask for again, absent for the first page. */
  cursor?: string
  /** Replies of the thread already counted. */
  count: number
  /** Messages and replies the load had examined when the refused page was asked for. */
  examined: number
}

/** One asynchronous ingest step. */
export type SlackIngestJob =
  | {
      /** Apply one Slack event. */
      kind: 'event'
      /** Workspace ID. */
      workspaceId: string
      /** Slack team the event came from; absent on jobs queued before it was recorded. */
      teamId?: string
      /** Slack event ID, for logs. */
      eventId: string
      /** Normalized event. */
      event: SlackInboundEvent
    }
  | {
      /** Load one page of a mapped channel's earlier messages. */
      kind: 'backfill'
      /** Workspace ID. */
      workspaceId: string
      /** Channel ID. */
      channelId: string
      /** Mapping revision the load belongs to; a newer mapping stops it. */
      mappingRevision: number
      /** Slack history cursor of the page. */
      cursor?: string
      /**
       * Messages of the page at or after this `ts` were already loaded, so a retry after a rate
       * limit resumes where it stopped.
       */
      resumeBeforeTs?: string
      /**
       * Slack messages and replies this load has already examined, stored or not. It bounds the
       * load, so a channel of messages that are already stored or skipped does not read on.
       */
      examined?: number
      /** Thread a rate limit stopped in, so the retry reads on from its refused reply page. */
      thread?: SlackBackfillThreadCheckpoint
      /** Pages the load had advanced when this page was queued; missing for the first page. */
      step?: number
      /** Join event that started the load, when a join started it. */
      load?: string
    }
  | {
      /** Delete stored messages of a channel. */
      kind: 'prune'
      /** Workspace ID. */
      workspaceId: string
      /** Channel ID. */
      channelId: string
      /** `all` after an unmapping; `expired` after the retention got shorter. */
      mode: 'all' | 'expired'
      /** Mapping revision that asked for the deletion; a later mapping stops an `all` prune. */
      mappingRevision: number
      /** For `expired`, messages up to this `ts` already have the shorter expiry. */
      afterTs?: string
      /** Deletion continues after this `ts`; tombstones before it are kept. */
      deleteAfterTs?: string
    }

/** Sends ingest jobs to the worker queue. */
export interface SlackIngestQueue {
  /**
   * Queues one job.
   *
   * @param job - Job to run.
   * @param delaySeconds - Seconds before the worker may receive it, up to 900.
   */
  send(job: SlackIngestJob, delaySeconds?: number): Promise<void>
}

/** Workspace-level ingest settings. */
export type SlackIngestSettings = {
  /** Days messages are kept. */
  retentionDays: number
  /** Revision, 0 before the first save. */
  revision: number
}

/** What the worker learned from `auth.test`. */
export type SlackInstallation = {
  /** Slack team the installation was checked for; rows saved before it was kept have none. */
  teamId?: string
  /**
   * Fingerprint of the bot token the installation was checked with, so a changed token is
   * checked again; rows saved before it was kept have none.
   */
  tokenFingerprint?: string
  /** Team origin such as `https://example.slack.com`. */
  teamOrigin: string
  /** Bot user ID. */
  botUserId: string
  /** ISO 8601 time it was checked. */
  checkedAt: string
}

/** Stored state of one channel. */
export type SlackChannelRecord = {
  /** Channel ID. */
  channelId: string
  /** Channel name, when known. */
  name?: string
  /** Whether the channel is private. */
  isPrivate: boolean
  /** Whether the bot is a member. */
  membership: 'joined' | 'left'
  /** Mapping target; unmapped channels are not stored. */
  target?: SlackChannelTarget
  /** Revision of the mapping, starting at 0 before the first mapping. */
  mappingRevision: number
  /** Earlier-message load of the current mapping. */
  backfill?: {
    /** Load state. */
    status: SlackChannelBackfillStatus
    /** Messages and replies loaded so far. */
    importedCount: number
  }
  /**
   * Pages the current load has advanced and the page queued next, so a redelivered page is
   * recognised and does not fork the load; a load that has not advanced has none.
   */
  backfillProgress?: SlackBackfillProgress
  /** Slack `event_ts` of the last join or leave recorded, when the event carried one. */
  membershipEventTs?: string
  /** ISO 8601 time the row last changed. */
  updatedAt: string
}

/** Step and load a page belongs to. */
export type SlackBackfillProgressRef = {
  /** Pages the load had advanced. */
  step: number
  /** Join event that started the load, when a join started it. */
  load?: string
}

/** Advance of a channel's earlier-message load. */
export type SlackBackfillProgress = {
  /** Pages the load has advanced; the page a job loads carries the same number. */
  step: number
  /**
   * Join event that started the load, so pages of a load from before a leave and rejoin stop;
   * a load started by a mapping change has none, since its mapping revision fences it.
   */
  load?: string
  /** Next page queued when the step advanced, to send again if that send was lost. */
  continuation?: {
    /** Slack history cursor of the page. */
    cursor: string
    /** Messages examined before that page. */
    examined: number
  }
}

/** One stored message. */
export type StoredSlackMessage = SlackMessageContent & {
  /** Author display name, when known. */
  authorName?: string
  /** Work Item keys written in the text. */
  keys: string[]
  /** Link that opens the message in Slack. */
  permalink: string
  /** Unix seconds after which DynamoDB deletes the row. */
  expiresAt: number
}

/** Reference to one stored message. */
export type SlackMessageRef = {
  /** Channel ID. */
  channelId: string
  /** Message timestamp. */
  ts: string
}

/** Audit details of an administrator's change, recorded with the change. */
export type SlackIngestAuditInput<AuditContext> = {
  /** Request audit context. */
  context: AuditContext
  /** ISO 8601 time of the change. */
  now: string
}

/** Outcome of a conditional message write. */
export type SlackMessageWriteOutcome = 'written' | 'stale' | 'unmapped' | 'retention-changed'

/** Persistence of the Slack ingest rows. */
export interface SlackIngestStore<AuditContext = unknown> {
  /**
   * Reads the Workspace settings.
   *
   * @param workspaceId - Workspace ID.
   * @returns The settings, or the defaults when none were saved.
   */
  getSettings(workspaceId: string): Promise<SlackIngestSettings>
  /**
   * Saves the retention while the revision is still the one read.
   *
   * @param workspaceId - Workspace ID.
   * @param retentionDays - New retention.
   * @param expectedRevision - Revision read by the caller.
   * @param audit - Audit context of the change.
   * @returns The saved settings.
   * @throws SlackIngestError `conflict` when the revision changed.
   */
  saveSettings(
    workspaceId: string,
    retentionDays: number,
    expectedRevision: number,
    audit: SlackIngestAuditInput<AuditContext>,
  ): Promise<SlackIngestSettings>
  /**
   * Reads what `auth.test` returned last.
   *
   * @param workspaceId - Workspace ID.
   * @returns The installation, when checked before.
   */
  getInstallation(workspaceId: string): Promise<SlackInstallation | undefined>
  /**
   * Saves what `auth.test` returned.
   *
   * @param workspaceId - Workspace ID.
   * @param installation - Installation.
   */
  putInstallation(workspaceId: string, installation: SlackInstallation): Promise<void>
  /**
   * Reads one channel.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @returns The channel, when the bot has seen it.
   */
  getChannel(workspaceId: string, channelId: string): Promise<SlackChannelRecord | undefined>
  /**
   * Lists every channel the bot has seen.
   *
   * @param workspaceId - Workspace ID.
   * @returns Channels in channel ID order.
   */
  listChannels(workspaceId: string): Promise<SlackChannelRecord[]>
  /**
   * Records that the bot joined or left a channel, keeping its mapping. A change with an event
   * timestamp older than the last one recorded leaves the membership as it is.
   *
   * @param workspaceId - Workspace ID.
   * @param channel - Channel facts from Slack.
   * @returns The channel after the change, or as it is when the change was older.
   */
  recordMembership(
    workspaceId: string,
    channel: SlackMembershipChange,
  ): Promise<SlackChannelRecord>
  /**
   * Changes a channel's mapping while its revision is still the one read, and resets its load.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param target - New target, or `undefined` to unmap.
   * @param expectedRevision - Mapping revision read by the caller.
   * @param audit - Audit context of the change.
   * @returns The channel after the change.
   * @throws SlackIngestError `conflict` when the mapping changed, `not-found` when the channel is unknown.
   */
  setChannelTarget(
    workspaceId: string,
    channelId: string,
    target: SlackChannelTarget | undefined,
    expectedRevision: number,
    audit: SlackIngestAuditInput<AuditContext>,
  ): Promise<SlackChannelRecord>
  /**
   * Updates the earlier-message load of a mapping that is still current.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param mappingRevision - Mapping the load belongs to.
   * @param backfill - New load state.
   * @param now - ISO 8601 time.
   * @param progress - Advance to save, written only while the stored step and load are
   * `expected` (a missing advance counts as step 0 of the mapping's load); without `expected` it
   * is written as is. With `joinEventTs` it is written only while that join is the last
   * membership change recorded, so a load started by an older join does not replace a newer one.
   * With `newLoad` it is written only while the stored load is another one than `next.load`, so a
   * redelivered join does not restart its own load.
   * @returns Whether the mapping, and the step when given, were still current.
   */
  updateBackfill(
    workspaceId: string,
    channelId: string,
    mappingRevision: number,
    backfill: NonNullable<SlackChannelRecord['backfill']>,
    now: string,
    progress?: { expected?: SlackBackfillProgressRef, joinEventTs?: string, newLoad?: boolean, next: SlackBackfillProgress },
  ): Promise<boolean>
  /**
   * Writes a message unless a newer version or a deletion is stored, and replaces its key rows.
   * The write is conditional on the channel still being mapped at the revision read, so a job
   * that outlives an unmap or a remap cannot bring deleted messages back.
   *
   * @param workspaceId - Workspace ID.
   * @param message - Message to store.
   * @param mappingRevision - Channel mapping revision the job read.
   * @param settingsRevision - Settings revision whose retention set the message's expiry.
   * @returns `stale` when a newer version or a deletion won, `unmapped` when the mapping changed,
   * `retention-changed` when the settings changed since they were read.
   */
  putMessage(
    workspaceId: string,
    message: StoredSlackMessage,
    mappingRevision: number,
    settingsRevision: number,
  ): Promise<SlackMessageWriteOutcome>
  /**
   * Replaces a message with a short-lived tombstone and deletes its key rows.
   *
   * @param workspaceId - Workspace ID.
   * @param ref - Message.
   * @param eventTs - Deletion timestamp, stored as the tombstone's version.
   * @param expiresAt - Unix seconds the tombstone is kept until.
   */
  deleteMessage(workspaceId: string, ref: SlackMessageRef, eventTs: string, expiresAt: number): Promise<void>
  /**
   * Reads stored messages, leaving out tombstones and missing rows.
   *
   * @param workspaceId - Workspace ID.
   * @param refs - Messages to read.
   * @returns The messages that exist.
   */
  getMessages(workspaceId: string, refs: readonly SlackMessageRef[]): Promise<StoredSlackMessage[]>
  /**
   * Lists the messages that mention a Work Item key.
   *
   * @param workspaceId - Workspace ID.
   * @param key - Canonical Work Item key.
   * @param limit - Most references to return.
   * @returns References and whether more exist.
   */
  listMessageRefsByKey(
    workspaceId: string,
    key: string,
    limit: number,
  ): Promise<{ refs: SlackMessageRef[], truncated: boolean }>
  /**
   * Lists a channel's newest stored messages, leaving out tombstones and rows past their TTL.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param oldestTs - Leaves out messages older than this timestamp.
   * @param limit - Most messages to return.
   * @returns Messages newest first.
   */
  listRecentChannelMessages(
    workspaceId: string,
    channelId: string,
    oldestTs: string,
    limit: number,
  ): Promise<StoredSlackMessage[]>
  /**
   * Deletes up to `limit` stored messages of a channel and their key rows. Every delete is
   * conditional on the channel's mapping revision, so a cleanup job cannot delete messages that
   * a newer mapping loaded. Deletion tombstones stay until their own TTL, so a delayed event
   * cannot restore a deleted message after the channel is mapped again.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param beforeTs - Deletes only messages older than this timestamp, when given.
   * @param limit - Most rows to read in this call.
   * @param mappingRevision - Channel mapping revision the cleanup belongs to.
   * @param afterTs - Continues after this timestamp, when given.
   * @returns How many were deleted, the cursor to continue from, whether none remain, and
   * whether the mapping changed.
   */
  deleteChannelMessages(
    workspaceId: string,
    channelId: string,
    beforeTs: string | undefined,
    limit: number,
    mappingRevision: number,
    afterTs?: string,
  ): Promise<{ deleted: number, done: boolean, next?: string, superseded?: true }>
  /**
   * Shortens the expiry of a channel's remaining messages and their key rows to the retention,
   * so a shorter retention also bounds how long messages newer than its cutoff stay stored.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param afterTs - Continues after this message, when given.
   * @param retentionDays - Days messages are kept.
   * @param limit - Most messages to read in this call.
   * @returns The `ts` to continue after, or nothing when every message was visited.
   */
  shortenChannelExpiry(
    workspaceId: string,
    channelId: string,
    afterTs: string | undefined,
    retentionDays: number,
    limit: number,
  ): Promise<{ next?: string }>
  /**
   * Reads a cached author display name.
   *
   * @param workspaceId - Workspace ID.
   * @param userId - Slack user ID.
   * @returns The name, or `null` when Slack had none, or `undefined` when not cached.
   */
  getUserName(workspaceId: string, userId: string): Promise<string | null | undefined>
  /**
   * Caches an author display name.
   *
   * @param workspaceId - Workspace ID.
   * @param userId - Slack user ID.
   * @param name - Name, or `null` when Slack had none.
   * @param expiresAt - Unix seconds the cache is kept until.
   */
  putUserName(workspaceId: string, userId: string, name: string | null, expiresAt: number): Promise<void>
}

/** One page of a channel's history. */
export type SlackHistoryPage = {
  /** Raw Slack message objects, validated by the caller. */
  messages: unknown[]
  /** Cursor of the next page. */
  nextCursor?: string
}

/** Fields of a Slack user that tie it to a Mukuroji member (ADR 0125). */
export type SlackUserIdentity = {
  /** Slack team the user belongs to; a Slack Connect user has another team's ID. */
  teamId: string
  /** Whether the user was deactivated. */
  deleted: boolean
  /** Whether the user is a bot or Slackbot. */
  bot: boolean
  /** Whether Slack confirmed the email; `false` when Slack leaves the flag out. */
  emailConfirmed: boolean
  /** Profile email, present when the app has `users:read.email`. */
  email?: string
}

/** Slack Web API calls the worker and the shortcut make with the bot token. */
export interface SlackWebApi {
  /**
   * Calls `auth.test`.
   *
   * @returns Team URL, team ID and bot user ID.
   */
  authTest(): Promise<{ url: string, userId: string, teamId: string }>
  /**
   * Calls `conversations.info`.
   *
   * @param channelId - Channel ID.
   * @returns Name and privacy.
   */
  conversationInfo(channelId: string): Promise<{ name?: string, isPrivate: boolean }>
  /**
   * Calls `conversations.history`.
   *
   * @param channelId - Channel ID.
   * @param oldest - Oldest timestamp to include.
   * @param cursor - Page cursor.
   * @returns One page.
   */
  history(channelId: string, oldest: string, cursor?: string): Promise<SlackHistoryPage>
  /**
   * Calls `conversations.replies` for one page of a thread.
   *
   * @param channelId - Channel ID.
   * @param threadTs - Parent timestamp.
   * @param oldest - Oldest timestamp to include.
   * @param cursor - Page cursor.
   * @returns One page; the first page includes the parent.
   */
  replies(channelId: string, threadTs: string, oldest: string, cursor?: string): Promise<SlackHistoryPage>
  /**
   * Calls `users.info`.
   *
   * @param userId - User ID.
   * @returns Display name, or `null` when the user has none.
   */
  userName(userId: string): Promise<string | null>
  /**
   * Calls `users.info` for the member mapping of the decision shortcut.
   *
   * @param userId - User ID.
   * @returns Team, state, and email of the user.
   */
  userIdentity(userId: string): Promise<SlackUserIdentity>
  /**
   * Calls `chat.getPermalink`.
   *
   * @param channelId - Channel ID.
   * @param messageTs - Message timestamp.
   * @returns The message's permalink.
   */
  permalink(channelId: string, messageTs: string): Promise<string>
  /**
   * Calls `views.open`.
   *
   * @param triggerId - Trigger ID of the interaction.
   * @param view - Modal to open.
   */
  openView(triggerId: string, view: SlackModalView): Promise<void>
}
