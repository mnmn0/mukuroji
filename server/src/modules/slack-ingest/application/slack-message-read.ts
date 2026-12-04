import {
  SLACK_WORK_ITEM_MESSAGE_LIMIT,
  type SlackChannelTarget,
  type SlackMessageView,
  type WorkItemSlackMessagesResponse,
} from '@mukuroji/contracts'
import { retentionCutoffTs, slackTsAt, slackTsToIso } from '../domain/slack-message'
import type { SlackChannelRecord, SlackIngestStore, StoredSlackMessage } from './ports/slack-ingest-ports'

/** Most key references read for one Work Item. */
const KEY_REFERENCE_READ_LIMIT = 200

/** Ports of the message read. */
export type SlackMessageReadPorts = {
  /** Ingest rows. */
  store: SlackIngestStore
  /**
   * Reports whether the caller may read a channel's target.
   *
   * @param target - Team or Project.
   * @returns Whether the caller is at least a viewer there.
   */
  canReadTarget(target: SlackChannelTarget): Promise<boolean>
  /**
   * Returns the current time.
   *
   * @returns Now.
   */
  now(): Date
}

/**
 * Converts a stored message to its response shape.
 *
 * @param message - Stored message.
 * @param channel - Its channel.
 * @returns The view.
 */
function toMessageView(message: StoredSlackMessage, channel: SlackChannelRecord): SlackMessageView {
  return {
    channelId: message.channelId,
    ...(channel.name ? { channelName: channel.name } : {}),
    ts: message.ts,
    ...(message.threadTs ? { threadTs: message.threadTs } : {}),
    authorId: message.userId,
    ...(message.authorName ? { authorName: message.authorName } : {}),
    text: message.text,
    postedAt: slackTsToIso(message.ts),
    ...(message.editedTs ? { editedAt: slackTsToIso(message.editedTs) } : {}),
    permalink: message.permalink,
  }
}

/**
 * Lists the Slack messages that mention a Work Item key, limited to the channels whose Team or
 * Project the caller can read. The caller has already checked access to the Work Item.
 *
 * @param workspaceId - Workspace ID.
 * @param key - The Work Item's current key.
 * @param ports - Ports.
 * @returns Messages newest first.
 */
export async function listWorkItemSlackMessages(
  workspaceId: string,
  key: string,
  ports: SlackMessageReadPorts,
): Promise<WorkItemSlackMessagesResponse> {
  const { refs, truncated } = await ports.store.listMessageRefsByKey(workspaceId, key, KEY_REFERENCE_READ_LIMIT)
  if (refs.length === 0) return { messages: [], truncated: false }
  const channelIds = [...new Set(refs.map((ref) => ref.channelId))]
  const readable = new Map<string, SlackChannelRecord>()
  for (const channelId of channelIds) {
    const channel = await ports.store.getChannel(workspaceId, channelId)
    if (channel?.target && await ports.canReadTarget(channel.target)) readable.set(channelId, channel)
  }
  const settings = await ports.store.getSettings(workspaceId)
  const cutoff = retentionCutoffTs(Math.floor(ports.now().getTime() / 1000), settings.retentionDays)
  const messages = (await ports.store.getMessages(
    workspaceId,
    refs.filter((ref) => readable.has(ref.channelId) && ref.ts >= cutoff),
  ))
    // The index can lag an edit that removed the key; the stored message decides.
    .filter((message) => message.keys.includes(key))
    .sort((left, right) => right.ts.localeCompare(left.ts))
  // A remap during the read hands the messages to another Team or Project, so a channel whose
  // mapping changed after the check above is left out rather than shown under the old check.
  for (const [channelId, checked] of readable) {
    const current = await ports.store.getChannel(workspaceId, channelId)
    if (!current?.target || current.mappingRevision !== checked.mappingRevision) readable.delete(channelId)
  }
  // Drop the remapped channels before the display limit, so they do not take readable places.
  const views: SlackMessageView[] = []
  for (const message of messages) {
    const channel = readable.get(message.channelId)
    if (channel) views.push(toMessageView(message, channel))
  }
  return {
    messages: views.slice(0, SLACK_WORK_ITEM_MESSAGE_LIMIT),
    truncated: truncated || views.length > SLACK_WORK_ITEM_MESSAGE_LIMIT,
  }
}

/** Most channels read for one question. */
const SEARCH_CHANNEL_LIMIT = 50

/** Newest messages read from each channel for one question. */
const SEARCH_MESSAGES_PER_CHANNEL = 300

/** One stored message that matched a question, with the channel state it was read under. */
export type SlackMessageMatch = {
  /** The message as a reader sees it. */
  message: SlackMessageView
  /** Channel mapping revision the caller's access was checked against. */
  mappingRevision: number
  /** Team or Project the channel is mapped to. */
  target: SlackChannelTarget
  /** Number of search terms the message contains. */
  score: number
}

/**
 * Normalizes text the same way the question terms are, so that the comparison ignores case and
 * full-width forms.
 *
 * @param value - Text.
 * @returns Normalized text.
 */
function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase()
}

/**
 * Finds stored Slack messages that contain the search terms of a question, in the channels whose
 * Team or Project the caller can read (ADR 0124). There is no full-text index: each readable
 * channel's newest messages within the retention period are read and compared, which stays cheap
 * at the volume one Workspace ingests.
 *
 * @param workspaceId - Workspace ID.
 * @param terms - Normalized search terms.
 * @param limit - Most matches to return.
 * @param ports - Ports.
 * @returns Matches with the most terms first, then newest first.
 */
export async function searchSlackMessages(
  workspaceId: string,
  terms: readonly string[],
  limit: number,
  ports: SlackMessageReadPorts,
): Promise<SlackMessageMatch[]> {
  if (terms.length === 0 || limit <= 0) return []
  const channels = (await ports.store.listChannels(workspaceId))
    .filter((channel) => channel.target !== undefined)
    .sort((left, right) => left.channelId.localeCompare(right.channelId))
  const readable: SlackChannelRecord[] = []
  for (const channel of channels) {
    if (readable.length >= SEARCH_CHANNEL_LIMIT) break
    if (channel.target && await ports.canReadTarget(channel.target)) readable.push(channel)
  }
  if (readable.length === 0) return []
  const settings = await ports.store.getSettings(workspaceId)
  const cutoff = retentionCutoffTs(Math.floor(ports.now().getTime() / 1000), settings.retentionDays)
  const matches: SlackMessageMatch[] = []
  for (const channel of readable) {
    const messages = await ports.store.listRecentChannelMessages(
      workspaceId,
      channel.channelId,
      cutoff,
      SEARCH_MESSAGES_PER_CHANNEL,
    )
    // A remap during the read hands the channel's messages to another Team or Project.
    const current = await ports.store.getChannel(workspaceId, channel.channelId)
    if (!current?.target || current.mappingRevision !== channel.mappingRevision) continue
    for (const message of messages) {
      const text = normalizeSearchText(message.text)
      const score = terms.filter((term) => text.includes(term)).length
      if (score === 0 || !channel.target) continue
      matches.push({
        message: toMessageView(message, channel),
        mappingRevision: channel.mappingRevision,
        target: channel.target,
        score,
      })
    }
  }
  return matches
    .sort((left, right) =>
      right.score - left.score || right.message.ts.localeCompare(left.message.ts))
    .slice(0, limit)
}

/** One stored message read for a question source, with the channel state it was read under. */
export type SlackMessageSourceRead = SlackMessageMatch & {
  /** Version of the stored message: its edit timestamp, or its timestamp when never edited. */
  version: string
}

/**
 * Reads one stored message for a question source, only when its channel is still mapped to a
 * Team or Project the caller can read and the message is within the retention period.
 *
 * @param workspaceId - Workspace ID.
 * @param channelId - Channel ID.
 * @param ts - Message timestamp.
 * @param ports - Ports.
 * @returns The message; `'hidden'` when the channel is mapped to a Team or Project the caller
 * cannot read; or undefined when the message, its mapping, or its retention is gone.
 */
export async function readSlackMessageSource(
  workspaceId: string,
  channelId: string,
  ts: string,
  ports: SlackMessageReadPorts,
): Promise<SlackMessageSourceRead | 'hidden' | undefined> {
  const channel = await ports.store.getChannel(workspaceId, channelId)
  if (!channel?.target) return undefined
  if (!await ports.canReadTarget(channel.target)) return 'hidden'
  const settings = await ports.store.getSettings(workspaceId)
  const cutoff = retentionCutoffTs(Math.floor(ports.now().getTime() / 1000), settings.retentionDays)
  if (ts < cutoff) return undefined
  const [message] = await ports.store.getMessages(workspaceId, [{ channelId, ts }])
  if (!message) return undefined
  // A remap during the read hands the message to another Team or Project.
  const current = await ports.store.getChannel(workspaceId, channelId)
  if (!current?.target || current.mappingRevision !== channel.mappingRevision) return undefined
  return {
    message: toMessageView(message, channel),
    mappingRevision: channel.mappingRevision,
    target: channel.target,
    score: 0,
    version: message.version,
  }
}

/** Most channels read for one Project's decision candidates. */
const PROJECT_CHANNEL_LIMIT = 20

/** Newest messages read from each channel for one Project's decision candidates. */
const PROJECT_MESSAGES_PER_CHANNEL = 300

/**
 * Lists the stored messages of the channels mapped to one Project, posted at or after a time and
 * within the retention period, when the caller may read the Project (ADR 0133). A channel remapped
 * during the read is left out.
 *
 * @param workspaceId - Workspace ID.
 * @param target - The Project.
 * @param since - ISO time of the oldest message to return.
 * @param ports - Ports.
 * @returns Messages newest first.
 */
export async function listProjectSlackMessages(
  workspaceId: string,
  target: Extract<SlackChannelTarget, { kind: 'project' }>,
  since: string,
  ports: SlackMessageReadPorts,
): Promise<SlackMessageView[]> {
  const channels = (await ports.store.listChannels(workspaceId))
    .filter((channel) =>
      channel.target?.kind === 'project'
      && channel.target.teamId === target.teamId
      && channel.target.projectId === target.projectId)
    .sort((left, right) => left.channelId.localeCompare(right.channelId))
    .slice(0, PROJECT_CHANNEL_LIMIT)
  if (channels.length === 0 || !await ports.canReadTarget(target)) return []
  const settings = await ports.store.getSettings(workspaceId)
  const retentionCutoff = retentionCutoffTs(Math.floor(ports.now().getTime() / 1000), settings.retentionDays)
  const sinceCutoff = slackTsAt(Math.floor(Date.parse(since) / 1000))
  const cutoff = retentionCutoff > sinceCutoff ? retentionCutoff : sinceCutoff
  const views: SlackMessageView[] = []
  for (const channel of channels) {
    const messages = await ports.store.listRecentChannelMessages(workspaceId, channel.channelId, cutoff, PROJECT_MESSAGES_PER_CHANNEL)
    const current = await ports.store.getChannel(workspaceId, channel.channelId)
    if (!current?.target || current.mappingRevision !== channel.mappingRevision) continue
    views.push(...messages.map((message) => toMessageView(message, channel)))
  }
  return views.sort((left, right) => right.ts.localeCompare(left.ts))
}
