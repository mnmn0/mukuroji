import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import type { CalendarReadWindow } from '../../calendar-time-off-reading'
import {
  GOOGLE_CALENDAR_CALLBACK_PATH,
  GOOGLE_CALENDAR_SCOPE,
  GoogleCalendarApiError,
  type GoogleCalendarApi,
  type GoogleCalendarClientConfig,
  type GoogleCalendarConfigSource,
  type GoogleCalendarTokens,
} from '../../google-calendar-connection'

/** Name of the operator-created secret that holds the Google OAuth client (ADR 0135). */
export const GOOGLE_CALENDAR_SECRET_NAME = 'mukuroji/google-calendar'

const AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3'
/** Fields read from each event page. */
const EVENT_FIELDS = 'items(id,status,summary,eventType,start,end),nextPageToken'
/** Most pages read for one member, 250 events each. */
const MAX_PAGES = 20
/** Milliseconds one provider request may take. */
const REQUEST_TIMEOUT_MS = 10_000
/** Milliseconds a read secret is reused before reading it again. */
const SECRET_CACHE_MS = 5 * 60_000
/** Reasons of a 403 that mean Google is busy rather than that access was taken away. */
const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'])
const CLIENT_ID_PATTERN = /^[0-9A-Za-z-]{1,200}\.apps\.googleusercontent\.com$/u
const WORKSPACE_ID_PATTERN = /^[\x21-\x7e]{1,256}$/u

/** Fetch function the API calls, replaced in tests. */
export type GoogleFetch = (input: string, init: RequestInit) => Promise<Response>

/**
 * Parses the secret JSON.
 *
 * @param text - Secret string.
 * @returns The OAuth client, or `undefined` when a field is missing or malformed.
 */
export function parseGoogleCalendarSecret(text: string): GoogleCalendarClientConfig | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(value)) return undefined
  const { clientId, clientSecret, redirectUri, workspaceId } = value
  if (
    typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId) ||
    typeof clientSecret !== 'string' || clientSecret.length < 8 || clientSecret.length > 512 ||
    typeof redirectUri !== 'string' || !isCallbackUri(redirectUri) ||
    typeof workspaceId !== 'string' || !WORKSPACE_ID_PATTERN.test(workspaceId)
  ) {
    return undefined
  }
  return { clientId, clientSecret, redirectUri, workspaceId }
}

/**
 * Checks that a redirect URI is this API's callback on https, or on http for localhost.
 *
 * @param value - Candidate URI.
 * @returns Whether Google may return to it.
 */
function isCallbackUri(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  const localhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  return (url.protocol === 'https:' || (url.protocol === 'http:' && localhost)) &&
    url.pathname === GOOGLE_CALENDAR_CALLBACK_PATH && url.search === '' && url.hash === '' &&
    url.username === '' && url.password === ''
}

/** Reads the OAuth client from Secrets Manager, caching it for five minutes. */
export class SecretsManagerGoogleCalendarConfigSource implements GoogleCalendarConfigSource {
  /** Secrets Manager client. */
  private readonly client: SecretsManagerClient
  /** Secret name. */
  private readonly secretId: string
  /** Clock in milliseconds. */
  private readonly nowMs: () => number
  /** Last read value and when it was read. */
  private cached: { value: GoogleCalendarClientConfig | undefined, readAt: number } | undefined

  /**
   * Creates the source.
   *
   * @param client - Secrets Manager client.
   * @param secretId - Secret name.
   * @param nowMs - Clock, replaced in tests.
   */
  constructor(client: SecretsManagerClient, secretId = GOOGLE_CALENDAR_SECRET_NAME, nowMs: () => number = Date.now) {
    this.client = client
    this.secretId = secretId
    this.nowMs = nowMs
  }

  /**
   * Reads the OAuth client. A missing or malformed secret means Google Calendar cannot be connected.
   *
   * @param deadline - Epoch milliseconds by which the read must finish, if any; the call is
   * aborted then, or after the usual request timeout.
   * @returns The OAuth client, or `undefined` when there is none.
   * @throws Error when Secrets Manager cannot be read; the message names no secret.
   */
  async read(deadline?: number): Promise<GoogleCalendarClientConfig | undefined> {
    const now = this.nowMs()
    if (this.cached && now - this.cached.readAt < SECRET_CACHE_MS) return this.cached.value
    let value: GoogleCalendarClientConfig | undefined
    try {
      const timeout = deadline === undefined ? REQUEST_TIMEOUT_MS : Math.min(REQUEST_TIMEOUT_MS, deadline - now)
      if (timeout <= 0) throw new Error('No time is left to read the Google Calendar secret.')
      const response = await this.client.send(new GetSecretValueCommand({ SecretId: this.secretId }), { abortSignal: AbortSignal.timeout(timeout) })
      value = typeof response.SecretString === 'string' ? parseGoogleCalendarSecret(response.SecretString) : undefined
      if (!value) console.warn(JSON.stringify({ message: 'The Google Calendar secret is not valid JSON with the expected fields.' }))
    } catch (error) {
      if (!(isRecord(error) && error.name === 'ResourceNotFoundException')) {
        throw new Error('The Google Calendar secret cannot be read now.')
      }
      value = undefined
    }
    this.cached = { value, readAt: now }
    return value
  }
}

/** Google OAuth 2.0 and Calendar API v3 over HTTPS. */
export class HttpGoogleCalendarApi implements GoogleCalendarApi {
  /** Fetch function. */
  private readonly fetch: GoogleFetch
  /** Clock in milliseconds. */
  private readonly nowMs: () => number

  /**
   * Creates the API.
   *
   * @param options - Fetch function and clock, replaced in tests.
   */
  constructor(options: { fetch?: GoogleFetch, nowMs?: () => number } = {}) {
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.nowMs = options.nowMs ?? Date.now
  }

  /**
   * Builds the consent page URL: offline access with a fresh consent, so Google returns a refresh token.
   *
   * @param config - OAuth client.
   * @param input - State and PKCE challenge.
   * @returns The URL to open.
   */
  authorizationUrl(config: GoogleCalendarClientConfig, input: { state: string, codeChallenge: string }): string {
    const query = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: 'code',
      scope: GOOGLE_CALENDAR_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state: input.state,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
    })
    return `${AUTHORIZATION_ENDPOINT}?${query.toString()}`
  }

  /**
   * Exchanges an authorization code for tokens.
   *
   * @param config - OAuth client.
   * @param input - Code, PKCE verifier, and deadline.
   * @returns The refresh and access tokens.
   * @throws GoogleCalendarApiError when Google refuses the code or returns no refresh token.
   */
  async exchangeCode(config: GoogleCalendarClientConfig, input: { code: string, codeVerifier: string, deadline: number }): Promise<GoogleCalendarTokens> {
    const body = await this.token(config, {
      grant_type: 'authorization_code',
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: config.redirectUri,
    }, input.deadline)
    const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : undefined
    const accessToken = typeof body.access_token === 'string' ? body.access_token : undefined
    if (!refreshToken || !accessToken) throw new GoogleCalendarApiError('failed', 'Google returned no refresh token.')
    return { refreshToken, accessToken }
  }

  /**
   * Gets an access token for a stored refresh token.
   *
   * @param config - OAuth client.
   * @param refreshToken - Stored refresh token.
   * @param deadline - Epoch milliseconds by which the read must finish, if any.
   * @returns The access token and its lifetime.
   * @throws GoogleCalendarApiError `needs-reauth` when the grant was revoked or expired.
   */
  async refreshAccessToken(config: GoogleCalendarClientConfig, refreshToken: string, deadline: number | undefined): Promise<{ accessToken: string, expiresInSeconds: number }> {
    const body = await this.token(config, { grant_type: 'refresh_token', refresh_token: refreshToken }, deadline)
    const accessToken = typeof body.access_token === 'string' ? body.access_token : undefined
    if (!accessToken) throw new GoogleCalendarApiError('failed', 'Google returned no access token.')
    return { accessToken, expiresInSeconds: typeof body.expires_in === 'number' ? body.expires_in : 0 }
  }

  /**
   * Reads the name of the primary calendar. Google names it after the account's address at first,
   * but the member can rename it, so it does not identify the account. It is read
   * from the event list, because the granted `calendar.events.readonly` scope does not allow
   * reading the calendar itself.
   *
   * @param accessToken - Access token.
   * @param deadline - Epoch milliseconds by which Google must answer.
   * @returns The name.
   * @throws GoogleCalendarApiError when it cannot be read.
   */
  async readAccountName(accessToken: string, deadline: number): Promise<string> {
    const query = new URLSearchParams({ maxResults: '1', fields: 'summary' })
    const response = await this.request(deadline, `${CALENDAR_API}/calendars/primary/events?${query.toString()}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    })
    await throwForCalendarStatus(response)
    const body: unknown = await response.json().catch(() => undefined)
    const name = isRecord(body) && typeof body.summary === 'string' ? body.summary.trim() : undefined
    if (!name || name.length > 320) throw new GoogleCalendarApiError('failed', 'Google returned no calendar name.')
    return name
  }

  /**
   * Reads every event of the primary calendar in the window, recurring events expanded.
   *
   * @param accessToken - Access token.
   * @param window - Range of instants to read.
   * @returns The events as Google returned them.
   * @throws GoogleCalendarApiError when a page cannot be read or pages are left.
   */
  async listEvents(accessToken: string, window: CalendarReadWindow): Promise<unknown[]> {
    const events: unknown[] = []
    let pageToken: string | undefined
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams({
        timeMin: window.from.toISOString(),
        timeMax: window.to.toISOString(),
        singleEvents: 'true',
        maxResults: '250',
        fields: EVENT_FIELDS,
      })
      // Named explicitly so a change of Google's default filter cannot drop out-of-office events.
      query.append('eventTypes', 'default')
      query.append('eventTypes', 'outOfOffice')
      if (pageToken) query.set('pageToken', pageToken)
      const response = await this.request(window.deadline, `${CALENDAR_API}/calendars/primary/events?${query.toString()}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      })
      await throwForCalendarStatus(response)
      const body: unknown = await response.json().catch(() => undefined)
      if (!isRecord(body) || (body.items !== undefined && !Array.isArray(body.items))) {
        throw new GoogleCalendarApiError('failed', 'Google Calendar returned a malformed page.')
      }
      if (Array.isArray(body.items)) events.push(...body.items)
      pageToken = typeof body.nextPageToken === 'string' && body.nextPageToken !== '' ? body.nextPageToken : undefined
      if (!pageToken) return events
    }
    // A calendar cut short would drop the stored absences of the pages not read.
    throw new GoogleCalendarApiError('failed', 'The calendar has more pages than one read takes.')
  }

  /**
   * Revokes a token.
   *
   * @param token - Refresh token.
   * @param deadline - Epoch milliseconds by which Google must answer.
   * @throws GoogleCalendarApiError when Google cannot be reached or refuses for a reason other than
   * an already invalid token.
   */
  async revoke(token: string, deadline: number): Promise<void> {
    const response = await this.request(deadline, REVOKE_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
    })
    // 400 means the token is already invalid, which is what revoking wants.
    if (!response.ok && response.status !== 400) throw new GoogleCalendarApiError('failed', `Google revocation failed with ${response.status}.`)
  }

  /**
   * Calls the token endpoint.
   *
   * @param config - OAuth client.
   * @param grant - Grant fields.
   * @param deadline - Epoch milliseconds by which Google must answer, if any.
   * @returns The JSON body.
   * @throws GoogleCalendarApiError `needs-reauth` for `invalid_grant`, `failed` otherwise.
   */
  private async token(config: GoogleCalendarClientConfig, grant: Record<string, string>, deadline: number | undefined): Promise<Record<string, unknown>> {
    const response = await this.request(deadline, TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...grant, client_id: config.clientId, client_secret: config.clientSecret }).toString(),
    })
    const body: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      // invalid_grant: the member revoked access, the token expired, or the code was used.
      if (isRecord(body) && body.error === 'invalid_grant') throw new GoogleCalendarApiError('needs-reauth', 'Google refused the grant.')
      // invalid_client: the OAuth client was deleted or its secret rotated; members reconnect after
      // the operator fixes it.
      if (response.status === 401) throw new GoogleCalendarApiError('needs-reauth', 'Google refused the OAuth client.')
      throw new GoogleCalendarApiError('failed', `Google token request failed with ${response.status}.`)
    }
    if (!isRecord(body)) throw new GoogleCalendarApiError('failed', 'Google returned a malformed token response.')
    return body
  }

  /**
   * Sends one request with a timeout that also ends at the deadline.
   *
   * @param deadline - Epoch milliseconds by which the call must finish, if any.
   * @param url - Request URL.
   * @param init - Request options.
   * @returns The response.
   * @throws GoogleCalendarApiError `failed` when the request cannot be sent, is redirected, times out, or no time is left.
   */
  private async request(deadline: number | undefined, url: string, init: RequestInit): Promise<Response> {
    const timeout = deadline === undefined ? REQUEST_TIMEOUT_MS : Math.min(REQUEST_TIMEOUT_MS, deadline - this.nowMs())
    if (timeout <= 0) throw new GoogleCalendarApiError('failed', 'The call ran out of time.')
    try {
      // A redirect is refused so the client secret and tokens never follow it to another host.
      return await this.fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) })
    } catch {
      throw new GoogleCalendarApiError('failed', 'Google could not be reached.')
    }
  }
}

/**
 * Maps a Calendar API error status: 401 and a permission 403 mean access was taken away.
 *
 * @param response - Calendar API response.
 * @throws GoogleCalendarApiError when the response is not successful.
 */
async function throwForCalendarStatus(response: Response): Promise<void> {
  if (response.ok) return
  if (response.status === 401) throw new GoogleCalendarApiError('needs-reauth', 'Google Calendar refused the token.')
  if (response.status === 403) {
    const body: unknown = await response.clone().json().catch(() => undefined)
    const error = isRecord(body) && isRecord(body.error) ? body.error : undefined
    const first = error && Array.isArray(error.errors) ? error.errors[0] : undefined
    const reason = isRecord(first) && typeof first.reason === 'string' ? first.reason : undefined
    if (!reason || !RATE_LIMIT_REASONS.has(reason)) throw new GoogleCalendarApiError('needs-reauth', 'Google Calendar refused the read.')
  }
  throw new GoogleCalendarApiError('failed', `Google Calendar read failed with ${response.status}.`)
}

/**
 * Checks for a plain object.
 *
 * @param value - Value to check.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
