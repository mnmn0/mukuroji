import { messageExpiresAt } from '../../domain/slack-message'
import { SLACK_INGEST_DEFAULT_RETENTION_DAYS, type SlackChannelTarget } from '@mukuroji/contracts'
import { SlackIngestError } from '../../errors'
import type {
  SlackBackfillProgress,
  SlackBackfillProgressRef,
  SlackChannelRecord,
  SlackIngestAuditInput,
  SlackIngestSettings,
  SlackIngestStore,
  SlackInstallation,
  SlackMessageRef,
  SlackMembershipChange,
  SlackMessageWriteOutcome,
  StoredSlackMessage,
} from '../../application/ports/slack-ingest-ports'

/** Stored message or tombstone. */
type Entry = {
  /** Message, absent for a tombstone. */
  message?: StoredSlackMessage
  /** Stored version. */
  version: string
}

/**
 * Builds a map key of one message.
 *
 * @param ref - Message.
 * @returns The key.
 */
function refKey(ref: SlackMessageRef): string {
  return `${ref.channelId}#${ref.ts}`
}

/** In-memory Slack ingest store for one process, used by tests and local runs. */
export class InMemorySlackIngestStore implements SlackIngestStore {
  /** Settings by Workspace. */
  readonly settings = new Map<string, SlackIngestSettings>()
  /** Installations by Workspace. */
  readonly installations = new Map<string, SlackInstallation>()
  /** Channels by Workspace and channel. */
  readonly channels = new Map<string, SlackChannelRecord>()
  /** Messages by Workspace, channel, and timestamp. */
  readonly messages = new Map<string, Entry>()
  /** User names by Workspace and user, with their cache expiry in epoch seconds. */
  readonly users = new Map<string, { name: string | null, expiresAt: number }>()
  /** Audit records of administrator changes. */
  readonly audits: { eventType: string, context: unknown }[] = []

  /**
   * Reads the settings.
   *
   * @param workspaceId - Workspace ID.
   * @returns The settings or the defaults.
   */
  async getSettings(workspaceId: string): Promise<SlackIngestSettings> {
    return this.readSettings(workspaceId)
  }

  /**
   * Reads the settings without yielding, so a caller can check and write in one step.
   *
   * @param workspaceId - Workspace ID.
   * @returns The settings or the defaults.
   */
  private readSettings(workspaceId: string): SlackIngestSettings {
    return this.settings.get(workspaceId) ?? { retentionDays: SLACK_INGEST_DEFAULT_RETENTION_DAYS, revision: 0 }
  }

  /**
   * Saves the retention.
   *
   * @param workspaceId - Workspace ID.
   * @param retentionDays - New retention.
   * @param expectedRevision - Revision read.
   * @param audit - Audit input.
   * @returns The saved settings.
   */
  async saveSettings(
    workspaceId: string,
    retentionDays: number,
    expectedRevision: number,
    audit: SlackIngestAuditInput<unknown>,
  ): Promise<SlackIngestSettings> {
    // Check, save, and audit without yielding, as the DynamoDB transaction does.
    const current = this.readSettings(workspaceId)
    if (current.revision !== expectedRevision) {
      throw new SlackIngestError('conflict', 'SlackIngestSettingsConflict', 'The settings changed.')
    }
    const saved = { retentionDays, revision: expectedRevision + 1 }
    this.settings.set(workspaceId, saved)
    this.audits.push({ eventType: 'slack_ingest.settings_updated', context: audit.context })
    return saved
  }

  /**
   * Reads the installation.
   *
   * @param workspaceId - Workspace ID.
   * @returns The installation.
   */
  async getInstallation(workspaceId: string): Promise<SlackInstallation | undefined> {
    return this.installations.get(workspaceId)
  }

  /**
   * Saves the installation.
   *
   * @param workspaceId - Workspace ID.
   * @param installation - Installation.
   */
  async putInstallation(workspaceId: string, installation: SlackInstallation): Promise<void> {
    this.installations.set(workspaceId, installation)
  }

  /**
   * Reads a channel.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @returns The channel.
   */
  async getChannel(workspaceId: string, channelId: string): Promise<SlackChannelRecord | undefined> {
    const channel = this.channels.get(`${workspaceId}#${channelId}`)
    return channel ? structuredClone(channel) : undefined
  }

  /**
   * Lists channels.
   *
   * @param workspaceId - Workspace ID.
   * @returns Channels.
   */
  async listChannels(workspaceId: string): Promise<SlackChannelRecord[]> {
    return [...this.channels.entries()]
      .filter(([key]) => key.startsWith(`${workspaceId}#`))
      .map(([, channel]) => structuredClone(channel))
      .sort((left, right) => left.channelId.localeCompare(right.channelId))
  }

  /**
   * Records membership.
   *
   * @param workspaceId - Workspace ID.
   * @param channel - Channel facts.
   * @returns The channel.
   */
  async recordMembership(
    workspaceId: string,
    channel: SlackMembershipChange,
  ): Promise<SlackChannelRecord> {
    const key = `${workspaceId}#${channel.channelId}`
    const existing = this.channels.get(key)
    const lastEventTs = existing?.membershipEventTs
    if (existing && channel.eventTs && lastEventTs && lastEventTs > channel.eventTs) return structuredClone(existing)
    const record: SlackChannelRecord = {
      ...existing,
      channelId: channel.channelId,
      ...(channel.name ? { name: channel.name } : existing?.name ? { name: existing.name } : {}),
      isPrivate: channel.isPrivate,
      membership: channel.membership,
      mappingRevision: existing?.mappingRevision ?? 0,
      ...(channel.eventTs ? { membershipEventTs: channel.eventTs } : {}),
      updatedAt: channel.now,
    }
    this.channels.set(`${workspaceId}#${channel.channelId}`, record)
    return structuredClone(record)
  }

  /**
   * Changes a mapping.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param target - Target.
   * @param expectedRevision - Revision read.
   * @param audit - Audit input.
   * @returns The channel.
   */
  async setChannelTarget(
    workspaceId: string,
    channelId: string,
    target: SlackChannelTarget | undefined,
    expectedRevision: number,
    audit: SlackIngestAuditInput<unknown>,
  ): Promise<SlackChannelRecord> {
    const existing = this.channels.get(`${workspaceId}#${channelId}`)
    if (!existing) throw new SlackIngestError('not-found', 'SlackChannelNotFound', 'Unknown channel.')
    if (existing.mappingRevision !== expectedRevision) {
      throw new SlackIngestError('conflict', 'SlackChannelMappingConflict', 'The channel changed.')
    }
    const { target: _previousTarget, backfill: _previousBackfill, backfillProgress: _previousProgress, ...rest } = existing
    const record: SlackChannelRecord = {
      ...rest,
      ...(target ? { target, backfill: { status: 'pending', importedCount: 0 } } : {}),
      mappingRevision: expectedRevision + 1,
      updatedAt: audit.now,
    }
    this.channels.set(`${workspaceId}#${channelId}`, record)
    this.audits.push({ eventType: target ? 'slack_ingest.channel_mapped' : 'slack_ingest.channel_unmapped', context: audit.context })
    return structuredClone(record)
  }

  /**
   * Updates a load.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param mappingRevision - Mapping revision.
   * @param backfill - Load state.
   * @param now - Time.
   * @param progress - Advance, conditional on `expected` when given.
   * @returns Whether the mapping, and the step when given, were current.
   */
  async updateBackfill(
    workspaceId: string,
    channelId: string,
    mappingRevision: number,
    backfill: NonNullable<SlackChannelRecord['backfill']>,
    now: string,
    progress?: { expected?: SlackBackfillProgressRef, joinEventTs?: string, newLoad?: boolean, next: SlackBackfillProgress },
  ): Promise<boolean> {
    const existing = this.channels.get(`${workspaceId}#${channelId}`)
    if (!existing?.target || existing.mappingRevision !== mappingRevision) return false
    if (progress?.joinEventTs !== undefined && existing.membershipEventTs !== progress.joinEventTs) return false
    if (progress?.newLoad && existing.backfillProgress?.load === progress.next.load) return false
    const expected = progress?.expected
    if (expected && ((existing.backfillProgress?.step ?? 0) !== expected.step || existing.backfillProgress?.load !== expected.load)) {
      return false
    }
    this.channels.set(`${workspaceId}#${channelId}`, {
      ...existing,
      backfill: { ...backfill },
      ...(progress ? { backfillProgress: structuredClone(progress.next) } : {}),
      updatedAt: now,
    })
    return true
  }

  /**
   * Writes a message while the channel mapping and the settings are the ones the job read. The
   * checks and the write run without yielding, as the DynamoDB transaction does.
   *
   * @param workspaceId - Workspace ID.
   * @param message - Message.
   * @param mappingRevision - Channel mapping revision from the job or the channel row it read.
   * @param settingsRevision - Settings revision from the settings read the expiry came from.
   * @returns `written`; `stale` when a newer version or a tombstone is stored; `unmapped` when
   * the mapping changed; `retention-changed` when the settings changed.
   */
  async putMessage(
    workspaceId: string,
    message: StoredSlackMessage,
    mappingRevision: number,
    settingsRevision: number,
  ): Promise<SlackMessageWriteOutcome> {
    const channel = this.channels.get(`${workspaceId}#${message.channelId}`)
    if (!channel?.target || channel.mappingRevision !== mappingRevision) return 'unmapped'
    if (this.readSettings(workspaceId).revision !== settingsRevision) return 'retention-changed'
    const key = `${workspaceId}#${refKey(message)}`
    const existing = this.messages.get(key)
    if (existing && (!existing.message || existing.version >= message.version)) return 'stale'
    this.messages.set(key, { message: structuredClone(message), version: message.version })
    return 'written'
  }

  /**
   * Deletes a message.
   *
   * @param workspaceId - Workspace ID.
   * @param ref - Message.
   * @param eventTs - Deletion timestamp.
   */
  async deleteMessage(workspaceId: string, ref: SlackMessageRef, eventTs: string): Promise<void> {
    this.messages.set(`${workspaceId}#${refKey(ref)}`, { version: eventTs })
  }

  /**
   * Reads messages.
   *
   * @param workspaceId - Workspace ID.
   * @param refs - Messages.
   * @returns Existing messages.
   */
  async getMessages(workspaceId: string, refs: readonly SlackMessageRef[]): Promise<StoredSlackMessage[]> {
    return refs.flatMap((ref) => {
      const message = this.messages.get(`${workspaceId}#${refKey(ref)}`)?.message
      return message ? [structuredClone(message)] : []
    })
  }

  /**
   * Lists messages by key.
   *
   * @param workspaceId - Workspace ID.
   * @param key - Work Item key.
   * @param limit - Most references.
   * @returns References.
   */
  async listMessageRefsByKey(
    workspaceId: string,
    key: string,
    limit: number,
  ): Promise<{ refs: SlackMessageRef[], truncated: boolean }> {
    const refs = [...this.messages.entries()]
      .filter(([entryKey, entry]) => entryKey.startsWith(`${workspaceId}#`) && entry.message?.keys.includes(key))
      .flatMap(([, entry]) => entry.message ? [{ channelId: entry.message.channelId, ts: entry.message.ts }] : [])
      .sort((left, right) => right.ts.localeCompare(left.ts) || right.channelId.localeCompare(left.channelId))
    return { refs: refs.slice(0, limit), truncated: refs.length > limit }
  }

  /**
   * Lists a channel's newest messages.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param oldestTs - Oldest timestamp kept.
   * @param limit - Most messages.
   * @returns Messages newest first.
   */
  async listRecentChannelMessages(
    workspaceId: string,
    channelId: string,
    oldestTs: string,
    limit: number,
  ): Promise<StoredSlackMessage[]> {
    // Match DynamoDB, which drops rows past their TTL before DynamoDB deletes them.
    const nowSeconds = Math.floor(Date.now() / 1000)
    return [...this.messages.entries()]
      .flatMap(([entryKey, entry]) =>
        entryKey.startsWith(`${workspaceId}#`) && entry.message?.channelId === channelId &&
          entry.message.ts >= oldestTs && entry.message.expiresAt > nowSeconds
          ? [structuredClone(entry.message)]
          : [])
      .sort((left, right) => right.ts.localeCompare(left.ts))
      .slice(0, limit)
  }

  /**
   * Deletes channel messages.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param beforeTs - Cutoff.
   * @param limit - Most rows read.
   * @param mappingRevision - Expected mapping revision.
   * @param afterTs - Cursor.
   * @returns Count, cursor, and whether none remain.
   */
  async deleteChannelMessages(
    workspaceId: string,
    channelId: string,
    beforeTs: string | undefined,
    limit: number,
    mappingRevision: number,
    afterTs?: string,
  ): Promise<{ deleted: number, done: boolean, next?: string, superseded?: true }> {
    if (this.channels.get(`${workspaceId}#${channelId}`)?.mappingRevision !== mappingRevision) {
      return { deleted: 0, done: true, superseded: true }
    }
    const prefix = `${workspaceId}#${channelId}#`
    const keys = [...this.messages.keys()]
      .filter((key) => key.startsWith(prefix) && (beforeTs === undefined || key.slice(prefix.length) <= beforeTs))
      .filter((key) => afterTs === undefined || key.slice(prefix.length) > afterTs)
      .sort()
    const page = keys.slice(0, limit)
    let deleted = 0
    for (const key of page) {
      // Tombstones stay until their TTL.
      if (!this.messages.get(key)?.message) continue
      this.messages.delete(key)
      deleted += 1
    }
    const last = page.at(-1)
    return keys.length > limit && last ? { deleted, done: false, next: last.slice(prefix.length) } : { deleted, done: true }
  }

  /**
   * Shortens message expiries.
   *
   * @param workspaceId - Workspace ID.
   * @param channelId - Channel ID.
   * @param afterTs - Cursor.
   * @param retentionDays - Retention.
   * @param limit - Most messages.
   * @returns The cursor.
   */
  async shortenChannelExpiry(
    workspaceId: string,
    channelId: string,
    afterTs: string | undefined,
    retentionDays: number,
    limit: number,
  ): Promise<{ next?: string }> {
    const prefix = `${workspaceId}#${channelId}#`
    const keys = [...this.messages.keys()]
      .filter((key) => key.startsWith(prefix) && (afterTs === undefined || key.slice(prefix.length) > afterTs))
      .sort()
    for (const key of keys.slice(0, limit)) {
      const entry = this.messages.get(key)
      if (!entry?.message) continue
      entry.message.expiresAt = Math.min(entry.message.expiresAt, messageExpiresAt(entry.message.ts, retentionDays))
    }
    const last = keys[Math.min(limit, keys.length) - 1]
    return keys.length > limit && last ? { next: last.slice(prefix.length) } : {}
  }

  /**
   * Reads a cached name.
   *
   * @param workspaceId - Workspace ID.
   * @param userId - User ID.
   * @returns The name, `null`, or `undefined` when not cached or expired.
   */
  async getUserName(workspaceId: string, userId: string): Promise<string | null | undefined> {
    const cached = this.users.get(`${workspaceId}#${userId}`)
    if (!cached || cached.expiresAt <= Math.floor(Date.now() / 1000)) return undefined
    return cached.name
  }

  /**
   * Caches a name.
   *
   * @param workspaceId - Workspace ID.
   * @param userId - User ID.
   * @param name - Name.
   * @param expiresAt - Cache expiry in epoch seconds.
   */
  async putUserName(workspaceId: string, userId: string, name: string | null, expiresAt: number): Promise<void> {
    this.users.set(`${workspaceId}#${userId}`, { name, expiresAt })
  }
}
