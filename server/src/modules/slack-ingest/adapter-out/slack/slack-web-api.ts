import { SlackIngestError, SlackRateLimitedError } from '../../errors'
import type { SlackHistoryPage, SlackUserIdentity, SlackWebApi } from '../../application/ports/slack-ingest-ports'
import type { SlackModalView } from '../../domain/slack-decision-modal'

/** Slack Web API origin; no other host is called. */
const SLACK_API_ORIGIN = 'https://slack.com/api/'

/** Milliseconds one Slack call may take. */
const REQUEST_TIMEOUT_MS = 10_000

/** Largest response body read, in bytes. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024

/** Messages asked for per history page. */
const HISTORY_PAGE_SIZE = 200

/** Seconds to wait when Slack answers 429 without `Retry-After`. */
const DEFAULT_RETRY_AFTER_SECONDS = 30

/** Slack error codes kept in messages; any other code is reported as `unknown_error`. */
const KNOWN_SLACK_ERRORS = new Set([
  'account_inactive',
  'channel_not_found',
  'expired_trigger_id',
  'invalid_auth',
  'invalid_trigger_id',
  'message_not_found',
  'missing_scope',
  'not_authed',
  'not_in_channel',
  'thread_not_found',
  'token_revoked',
  'user_not_found',
])

/** Fetch function the client uses. */
export type SlackFetch = (input: string, init: RequestInit) => Promise<Response>

/**
 * Reports whether a value is an object that is not an array.
 *
 * @param value - Untrusted value.
 * @returns Whether the value is a plain record.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads a response body as UTF-8 text, stopping as soon as it passes the byte limit.
 *
 * @param response - Response to read.
 * @param method - Method name, for the error message.
 * @returns The body text.
 * @throws SlackIngestError `SlackApiResponseTooLarge` when the body passes the limit.
 */
async function readLimitedText(response: Response, method: string): Promise<string> {
  const tooLarge = () => new SlackIngestError('unavailable', 'SlackApiResponseTooLarge', `Slack ${method} response is too large.`)
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw tooLarge()
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** Slack Web API client bound to one bot token. */
export class FetchSlackWebApi implements SlackWebApi {
  /** Bot token, kept in memory only. */
  private readonly botToken: string
  /** Fetch implementation. */
  private readonly fetchImpl: SlackFetch

  /**
   * Creates the client.
   *
   * @param botToken - Bot token.
   * @param fetchImpl - Fetch implementation, replaced in tests.
   */
  constructor(botToken: string, fetchImpl: SlackFetch = fetch) {
    this.botToken = botToken
    this.fetchImpl = fetchImpl
  }

  /**
   * Calls one Web API method with form parameters.
   *
   * @param method - Method name such as `conversations.history`.
   * @param parameters - Form parameters.
   * @returns The `ok` response body.
   * @throws SlackRateLimitedError on 429; SlackIngestError when Slack refuses the call.
   */
  private async call(method: string, parameters: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(`${SLACK_API_ORIGIN}${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: new URLSearchParams(parameters).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('Retry-After'))
      throw new SlackRateLimitedError(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : DEFAULT_RETRY_AFTER_SECONDS)
    }
    if (!response.ok) {
      throw new SlackIngestError('unavailable', 'SlackApiUnavailable', `Slack ${method} answered HTTP ${response.status}.`)
    }
    const declared = Number(response.headers.get('Content-Length'))
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      throw new SlackIngestError('unavailable', 'SlackApiResponseTooLarge', `Slack ${method} response is too large.`)
    }
    const text = await readLimitedText(response, method)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw new SlackIngestError('unavailable', 'SlackApiResponseInvalid', `Slack ${method} response is not JSON.`)
    }
    if (!isRecord(body)) throw new SlackIngestError('unavailable', 'SlackApiResponseInvalid', `Slack ${method} response is invalid.`)
    if (body.ok !== true) {
      if (body.error === 'ratelimited') throw new SlackRateLimitedError(DEFAULT_RETRY_AFTER_SECONDS)
      // A thread deleted after its parent was listed ends that thread, not the whole load.
      if (body.error === 'thread_not_found') {
        throw new SlackIngestError('not-found', 'SlackThreadNotFound', `Slack ${method} failed: thread_not_found.`)
      }
      // A message deleted before its decision modal was submitted cannot be linked as the source.
      if (body.error === 'message_not_found') {
        throw new SlackIngestError('not-found', 'SlackMessageNotFound', `Slack ${method} failed: message_not_found.`)
      }
      // Only known codes reach logs; Slack's text is not trusted.
      const code = typeof body.error === 'string' && KNOWN_SLACK_ERRORS.has(body.error) ? body.error : 'unknown_error'
      throw new SlackIngestError('unavailable', 'SlackApiError', `Slack ${method} failed: ${code}.`)
    }
    return body
  }

  /**
   * Calls `auth.test`.
   *
   * @returns Team URL, team ID and bot user ID.
   */
  async authTest(): Promise<{ url: string, userId: string, teamId: string }> {
    const body = await this.call('auth.test', {})
    if (typeof body.url !== 'string' || typeof body.user_id !== 'string' || typeof body.team_id !== 'string') {
      throw new SlackIngestError('unavailable', 'SlackApiResponseInvalid', 'Slack auth.test response is invalid.')
    }
    return { url: body.url, userId: body.user_id, teamId: body.team_id }
  }

  /**
   * Calls `conversations.info`.
   *
   * @param channelId - Channel ID.
   * @returns Name and privacy.
   */
  async conversationInfo(channelId: string): Promise<{ name?: string, isPrivate: boolean }> {
    const body = await this.call('conversations.info', { channel: channelId })
    const channel = body.channel
    if (!isRecord(channel)) throw new SlackIngestError('unavailable', 'SlackApiResponseInvalid', 'Slack conversations.info response is invalid.')
    const name = typeof channel.name === 'string' && channel.name.length <= 80 ? channel.name : undefined
    return { ...(name ? { name } : {}), isPrivate: channel.is_private === true }
  }

  /**
   * Reads one page of messages and returns its cursor.
   *
   * @param method - `conversations.history` or `conversations.replies`.
   * @param parameters - Form parameters.
   * @returns The page.
   */
  private async page(method: string, parameters: Record<string, string>): Promise<SlackHistoryPage> {
    const body = await this.call(method, { ...parameters, limit: String(HISTORY_PAGE_SIZE) })
    const messages: unknown = body.messages
    if (!Array.isArray(messages)) {
      throw new SlackIngestError('unavailable', 'SlackApiResponseInvalid', `Slack ${method} response has no messages.`)
    }
    const metadata = body.response_metadata
    const cursor = isRecord(metadata) && typeof metadata.next_cursor === 'string' && metadata.next_cursor.length > 0 &&
      metadata.next_cursor.length <= 512
      ? metadata.next_cursor
      : undefined
    // A non-empty cursor means more results, whatever `has_more` says.
    return { messages, ...(cursor ? { nextCursor: cursor } : {}) }
  }

  /**
   * Calls `conversations.history`.
   *
   * @param channelId - Channel ID.
   * @param oldest - Oldest timestamp.
   * @param cursor - Page cursor.
   * @returns One page.
   */
  async history(channelId: string, oldest: string, cursor?: string): Promise<SlackHistoryPage> {
    return await this.page('conversations.history', { channel: channelId, oldest, ...(cursor ? { cursor } : {}) })
  }

  /**
   * Calls `conversations.replies`.
   *
   * @param channelId - Channel ID.
   * @param threadTs - Parent timestamp.
   * @param oldest - Oldest timestamp.
   * @param cursor - Page cursor.
   * @returns One page.
   */
  async replies(channelId: string, threadTs: string, oldest: string, cursor?: string): Promise<SlackHistoryPage> {
    return await this.page('conversations.replies', { channel: channelId, ts: threadTs, oldest, ...(cursor ? { cursor } : {}) })
  }

  /**
   * Calls `users.info`.
   *
   * @param userId - User ID.
   * @returns Display name, real name, or `null`.
   */
  async userName(userId: string): Promise<string | null> {
    const body = await this.call('users.info', { user: userId })
    const user = body.user
    if (!isRecord(user)) return null
    const profile = isRecord(user.profile) ? user.profile : {}
    for (const candidate of [profile.display_name, profile.real_name, user.real_name, user.name]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim().slice(0, 120)
    }
    return null
  }

  /**
   * Calls `users.info` for the fields that tie a Slack user to a Mukuroji member.
   *
   * @param userId - User ID.
   * @returns The user's team, state, and email; the email needs the `users:read.email` scope.
   */
  async userIdentity(userId: string): Promise<SlackUserIdentity> {
    const body = await this.call('users.info', { user: userId })
    const user = body.user
    if (!isRecord(user) || typeof user.team_id !== 'string') {
      throw new SlackIngestError('unavailable', 'SlackApiResponseInvalid', 'Slack users.info response is invalid.')
    }
    const profile = isRecord(user.profile) ? user.profile : {}
    const email = typeof profile.email === 'string' && profile.email.length <= 254 ? profile.email : undefined
    return {
      teamId: user.team_id,
      deleted: user.deleted === true,
      bot: user.is_bot === true || user.id === 'USLACKBOT',
      // Slack leaves the flag out for some users; only an explicit `false` counts as unconfirmed.
      emailConfirmed: user.is_email_confirmed !== false,
      ...(email ? { email } : {}),
    }
  }

  /**
   * Calls `chat.getPermalink`.
   *
   * @param channelId - Channel ID.
   * @param messageTs - Message timestamp.
   * @returns The message's permalink.
   */
  async permalink(channelId: string, messageTs: string): Promise<string> {
    const body = await this.call('chat.getPermalink', { channel: channelId, message_ts: messageTs })
    if (typeof body.permalink !== 'string' || !body.permalink.startsWith('https://') || body.permalink.length > 1_000) {
      throw new SlackIngestError('unavailable', 'SlackApiResponseInvalid', 'Slack chat.getPermalink response is invalid.')
    }
    return body.permalink
  }

  /**
   * Calls `views.open`.
   *
   * @param triggerId - Trigger ID of the interaction, valid for three seconds.
   * @param view - Modal to open.
   */
  async openView(triggerId: string, view: SlackModalView): Promise<void> {
    await this.call('views.open', { trigger_id: triggerId, view: JSON.stringify(view) })
  }
}
