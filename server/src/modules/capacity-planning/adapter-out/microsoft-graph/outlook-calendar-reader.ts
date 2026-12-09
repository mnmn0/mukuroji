import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import type { CalendarReadWindow, CalendarTimeOffMember, CalendarTimeOffSourceReader } from '../../calendar-time-off-reading'
import { mapOutlookCalendarEvent } from '../../calendar-time-off-reading'
import type { CalendarTimeOffReadResult, StoredCalendarTimeOffEntry } from '../../member-time-off'

/** Name of the operator-created secret that holds the Microsoft 365 app registration (ADR 0135). */
export const OUTLOOK_CALENDAR_SECRET_NAME = 'mukuroji/outlook-calendar'

/** Microsoft Graph origin; next-page links must stay on it. */
const GRAPH_ORIGIN = 'https://graph.microsoft.com'
/** Fields read from each event. */
const EVENT_FIELDS = 'id,subject,showAs,isAllDay,isCancelled,start,end,originalStartTimeZone'
/** Most pages read for one member, 100 events each. */
const MAX_PAGES = 20
/** Milliseconds one provider request may take. */
const REQUEST_TIMEOUT_MS = 10_000
/** Milliseconds a read secret is reused before reading it again. */
const SECRET_CACHE_MS = 5 * 60_000
/** Milliseconds before expiry that a token is renewed. */
const TOKEN_RENEW_MARGIN_MS = 60_000
const TENANT_OR_CLIENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const WORKSPACE_ID_PATTERN = /^[\x21-\x7e]{1,256}$/u

/** Microsoft 365 app registration that reads the organization's calendars. */
export type OutlookCalendarConfig = {
  /** Microsoft Entra tenant ID. */
  tenantId: string
  /** Application (client) ID. */
  clientId: string
  /** Client secret value. */
  clientSecret: string
  /** Workspace whose members' calendars are read. */
  workspaceId: string
}

/** Source of the app registration; `undefined` means Outlook is not connected. */
export interface OutlookCalendarConfigSource {
  /**
   * Reads the app registration.
   *
   * @param deadline - Epoch milliseconds by which the read must finish, if any.
   */
  read(deadline?: number): Promise<OutlookCalendarConfig | undefined>
}

/** Fetch function the reader calls, replaced in tests. */
export type OutlookFetch = (input: string, init: RequestInit) => Promise<Response>

/**
 * Parses the secret JSON.
 *
 * @param text - Secret string.
 * @returns The app registration, or `undefined` when a field is missing or malformed.
 */
export function parseOutlookCalendarSecret(text: string): OutlookCalendarConfig | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const tenantId = Reflect.get(value, 'tenantId')
  const clientId = Reflect.get(value, 'clientId')
  const clientSecret = Reflect.get(value, 'clientSecret')
  const workspaceId = Reflect.get(value, 'workspaceId')
  if (
    typeof tenantId !== 'string' || !TENANT_OR_CLIENT_ID_PATTERN.test(tenantId) ||
    typeof clientId !== 'string' || !TENANT_OR_CLIENT_ID_PATTERN.test(clientId) ||
    typeof clientSecret !== 'string' || clientSecret.length < 8 || clientSecret.length > 512 ||
    typeof workspaceId !== 'string' || !WORKSPACE_ID_PATTERN.test(workspaceId)
  ) {
    return undefined
  }
  return { tenantId, clientId, clientSecret, workspaceId }
}

/** Reads the app registration from Secrets Manager, caching it for five minutes. */
export class SecretsManagerOutlookCalendarConfigSource implements OutlookCalendarConfigSource {
  /** Secrets Manager client. */
  private readonly client: SecretsManagerClient
  /** Secret name. */
  private readonly secretId: string
  /** Clock in milliseconds. */
  private readonly nowMs: () => number
  /** Last read value and when it was read. */
  private cached: { value: OutlookCalendarConfig | undefined, readAt: number } | undefined

  /**
   * Creates the source.
   *
   * @param client - Secrets Manager client.
   * @param secretId - Secret name.
   * @param nowMs - Clock, replaced in tests.
   */
  constructor(client: SecretsManagerClient, secretId = OUTLOOK_CALENDAR_SECRET_NAME, nowMs: () => number = Date.now) {
    this.client = client
    this.secretId = secretId
    this.nowMs = nowMs
  }

  /**
   * Reads the app registration.
   *
   * A missing or malformed secret means Outlook is not connected, so it is logged and read as `undefined`.
   *
   * @param deadline - Epoch milliseconds by which the read must finish, if any; the call is
   * aborted then, or after the usual request timeout.
   * @returns The app registration, or `undefined` when there is none.
   * @throws Error when Secrets Manager cannot be read; the message names no secret.
   */
  async read(deadline?: number): Promise<OutlookCalendarConfig | undefined> {
    const now = this.nowMs()
    if (this.cached && now - this.cached.readAt < SECRET_CACHE_MS) return this.cached.value
    let value: OutlookCalendarConfig | undefined
    try {
      const timeout = deadline === undefined ? REQUEST_TIMEOUT_MS : Math.min(REQUEST_TIMEOUT_MS, deadline - now)
      if (timeout <= 0) throw new Error('No time is left to read the Outlook calendar secret.')
      const response = await this.client.send(new GetSecretValueCommand({ SecretId: this.secretId }), { abortSignal: AbortSignal.timeout(timeout) })
      value = typeof response.SecretString === 'string' ? parseOutlookCalendarSecret(response.SecretString) : undefined
      if (!value) console.warn(JSON.stringify({ message: 'The Outlook calendar secret is not valid JSON with the expected fields.' }))
    } catch (error) {
      if (!(typeof error === 'object' && error !== null && 'name' in error && error.name === 'ResourceNotFoundException')) {
        throw new Error('The Outlook calendar secret cannot be read now.')
      }
      value = undefined
    }
    this.cached = { value, readAt: now }
    return value
  }
}

/** Error a provider call reports as a calendar status. */
class OutlookReadError extends Error {
  /** Calendar status the failure maps to. */
  readonly status: 'needs-reauth' | 'failed'

  /**
   * Creates the error.
   *
   * @param status - Calendar status the failure maps to.
   * @param message - Description without provider payload.
   */
  constructor(status: 'needs-reauth' | 'failed', message: string) {
    super(message)
    this.name = 'OutlookReadError'
    this.status = status
  }
}

/**
 * Reads members' Outlook calendars with the organization's app registration.
 *
 * It uses the client credentials grant and `GET /users/{address}/calendarView`, so members connect nothing.
 */
export class MicrosoftGraphOutlookCalendarReader implements CalendarTimeOffSourceReader {
  /** Calendar this reader reads. */
  readonly source = 'outlook-calendar' as const
  /** Source of the app registration. */
  private readonly config: OutlookCalendarConfigSource
  /** Fetch function. */
  private readonly fetch: OutlookFetch
  /** Clock in milliseconds. */
  private readonly nowMs: () => number
  /** Current app token, its expiry, and the registration it belongs to. */
  private token: { value: string, expiresAt: number, key: string } | undefined

  /**
   * Creates the reader.
   *
   * @param config - Source of the app registration.
   * @param options - Fetch function and clock, replaced in tests.
   */
  constructor(config: OutlookCalendarConfigSource, options: { fetch?: OutlookFetch, nowMs?: () => number } = {}) {
    this.config = config
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.nowMs = options.nowMs ?? Date.now
  }

  /**
   * Reads a member's Outlook time off.
   *
   * @param workspaceId - Workspace of the member.
   * @param member - Member to read, by mail address.
   * @param window - Range of instants to read.
   * @returns The read result, or `undefined` when Outlook is not connected for this Workspace or
   * the registration cannot be read now.
   */
  async read(workspaceId: string, member: CalendarTimeOffMember, window: CalendarReadWindow): Promise<CalendarTimeOffReadResult | undefined> {
    let config: OutlookCalendarConfig | undefined
    try {
      config = await this.config.read(window.deadline)
    } catch (error) {
      // Without the registration it is unknown whether this Workspace uses Outlook, so nothing is
      // recorded; the scheduled run reads the secret itself and fails visibly.
      console.warn(JSON.stringify({ message: 'The Outlook calendar secret cannot be read now.', error: error instanceof Error ? error.name : 'Unknown' }))
      return undefined
    }
    if (!config || config.workspaceId !== workspaceId) return undefined
    try {
      const token = await this.readToken(config, window.deadline)
      const entries = await this.readEvents(token, member.email, window)
      return { status: 'connected', accountName: member.email, entries }
    } catch (error) {
      if (!(error instanceof OutlookReadError)) throw error
      return { status: error.status, entries: [] }
    }
  }

  /**
   * Returns an app token, renewing it shortly before it expires.
   *
   * @param config - App registration.
   * @returns The access token.
   * @throws OutlookReadError `needs-reauth` when the registration is refused, `failed` otherwise.
   */
  private async readToken(config: OutlookCalendarConfig, deadline: number | undefined): Promise<string> {
    const key = `${config.tenantId}:${config.clientId}:${config.clientSecret}`
    const now = this.nowMs()
    if (this.token && this.token.key === key && this.token.expiresAt - TOKEN_RENEW_MARGIN_MS > now) return this.token.value
    const response = await this.request(deadline, `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: config.clientId,
        client_secret: config.clientSecret,
        scope: `${GRAPH_ORIGIN}/.default`,
      }).toString(),
    })
    if (response.status === 400 || response.status === 401) throw new OutlookReadError('needs-reauth', 'Microsoft refused the app registration.')
    if (!response.ok) throw new OutlookReadError('failed', `Microsoft token request failed with ${response.status}.`)
    const body: unknown = await response.json().catch(() => undefined)
    const value = isRecord(body) && typeof body.access_token === 'string' ? body.access_token : undefined
    const expiresIn = isRecord(body) && typeof body.expires_in === 'number' ? body.expires_in : 0
    if (!value) throw new OutlookReadError('failed', 'Microsoft returned no access token.')
    this.token = { value, expiresAt: now + expiresIn * 1_000, key }
    return value
  }

  /**
   * Reads every page of the member's calendar view.
   *
   * @param token - App token.
   * @param email - Mailbox to read.
   * @param window - Range of instants to read.
   * @returns Events read as time off.
   * @throws OutlookReadError when a page cannot be read.
   */
  private async readEvents(token: string, email: string, window: CalendarReadWindow): Promise<StoredCalendarTimeOffEntry[]> {
    const query = new URLSearchParams({
      startDateTime: window.from.toISOString(),
      endDateTime: window.to.toISOString(),
      $select: EVENT_FIELDS,
      $top: '100',
    })
    // Graph also takes a UPN in the path, but one user's UPN can be another user's mail, so the
    // member's address is matched to exactly one user before any calendar is read.
    const userId = await this.findUserIdByAddress(token, email, window.deadline)
    let url: string | undefined = `${GRAPH_ORIGIN}/v1.0/users/${encodeURIComponent(userId)}/calendarView?${query.toString()}`
    const entries: StoredCalendarTimeOffEntry[] = []
    for (let page = 0; url && page < MAX_PAGES; page += 1) {
      const response = await this.request(window.deadline, url, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}`, prefer: 'outlook.timezone="UTC"' },
      })
      // 401 and 403 mean the app lost its consent or the mailbox is out of its scope.
      if (response.status === 401 || response.status === 403) throw new OutlookReadError('needs-reauth', 'Microsoft Graph refused the calendar read.')
      if (!response.ok) throw new OutlookReadError('failed', `Microsoft Graph calendar read failed with ${response.status}.`)
      const body: unknown = await response.json().catch(() => undefined)
      if (!isRecord(body) || !Array.isArray(body.value)) throw new OutlookReadError('failed', 'Microsoft Graph returned a malformed page.')
      for (const event of body.value) {
        const entry = mapOutlookCalendarEvent(event)
        if (entry) entries.push(entry)
      }
      const next = body['@odata.nextLink']
      if (next === undefined) {
        url = undefined
      } else if (typeof next === 'string' && next.startsWith(`${GRAPH_ORIGIN}/`)) {
        url = next
      } else {
        // Stopping here would replace the stored absences with only the pages read so far.
        throw new OutlookReadError('failed', 'Microsoft Graph returned a next page link that is not Graph.')
      }
    }
    // A calendar cut short would drop the stored absences of the pages not read.
    if (url) throw new OutlookReadError('failed', 'The calendar has more pages than one read takes.')
    return entries
  }

  /**
   * Finds the one Microsoft Entra user whose mail or user principal name is the member's address.
   *
   * @param token - App token.
   * @param email - Member's Workspace address.
   * @param deadline - Epoch milliseconds by which the read must finish, if any.
   * @returns The user's object id.
   * @throws OutlookReadError `needs-reauth` when the app may not list users, `failed` when no user or
   * more than one user has that address, or the lookup fails.
   */
  private async findUserIdByAddress(token: string, email: string, deadline: number | undefined): Promise<string> {
    // Each property is matched with its own plain `eq` filter, which Graph supports without advanced queries.
    const ids = new Set([
      ...await this.findUserIdsWhere(token, 'mail', email, deadline),
      ...await this.findUserIdsWhere(token, 'userPrincipalName', email, deadline),
    ])
    // Two users match when one's UPN is another's mail; neither is then read.
    const [id] = ids
    if (ids.size !== 1 || !id) throw new OutlookReadError('failed', 'No single Microsoft Entra user has the member\'s address.')
    return id
  }

  /**
   * Lists the ids of the users whose given property equals the address, at most two.
   *
   * @param token - App token.
   * @param property - User property to match.
   * @param address - Address to match.
   * @param deadline - Epoch milliseconds by which the read must finish, if any.
   * @returns The matching user ids.
   * @throws OutlookReadError `needs-reauth` when the app may not list users, `failed` when the lookup
   * fails, returns a malformed user, or has more than one page.
   */
  private async findUserIdsWhere(token: string, property: 'mail' | 'userPrincipalName', address: string, deadline: number | undefined): Promise<string[]> {
    // OData string literals escape a single quote by doubling it.
    const query = new URLSearchParams({ $filter: `${property} eq '${address.replaceAll("'", "''")}'`, $select: 'id', $top: '2' })
    const response = await this.request(deadline, `${GRAPH_ORIGIN}/v1.0/users?${query.toString()}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    })
    if (response.status === 401 || response.status === 403) throw new OutlookReadError('needs-reauth', 'Microsoft Graph refused the user lookup.')
    if (!response.ok) throw new OutlookReadError('failed', `Microsoft Graph user lookup failed with ${response.status}.`)
    const body: unknown = await response.json().catch(() => undefined)
    if (!isRecord(body) || !Array.isArray(body.value)) throw new OutlookReadError('failed', 'Microsoft Graph returned a malformed user list.')
    // A next page means more users may share the address, so it is not a single match either.
    if (body['@odata.nextLink'] !== undefined) throw new OutlookReadError('failed', 'More than one Microsoft Entra user has the member\'s address.')
    return body.value.map((user) => {
      if (!isRecord(user) || typeof user.id !== 'string' || !user.id) throw new OutlookReadError('failed', 'Microsoft Graph returned a user without an id.')
      return user.id
    })
  }

  /**
   * Sends one request with a timeout that also ends at the read's deadline.
   *
   * @param deadline - Epoch milliseconds by which the read must finish, if any.
   * @param url - Request URL.
   * @param init - Request options.
   * @returns The response.
   * @throws OutlookReadError `failed` when the request cannot be sent, times out, or no time is left.
   */
  private async request(deadline: number | undefined, url: string, init: RequestInit): Promise<Response> {
    const timeout = deadline === undefined ? REQUEST_TIMEOUT_MS : Math.min(REQUEST_TIMEOUT_MS, deadline - this.nowMs())
    if (timeout <= 0) throw new OutlookReadError('failed', 'The read ran out of time.')
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(timeout) })
    } catch {
      throw new OutlookReadError('failed', 'Microsoft could not be reached.')
    }
  }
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
