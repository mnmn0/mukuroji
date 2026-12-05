import {
  isCalendarTimeOffSource,
  type AvailabilityOutlook,
  type AvailabilityOutlookDay,
  type CalendarConnectionStatus,
  type CalendarTimeOffConnection,
  type CalendarTimeOffEntry,
  type CalendarTimeOffSpan,
  type CompleteGoogleCalendarTimeOffConnectionInput,
  type MyCalendarTimeOff,
} from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'

/** Base URL of the member's calendar time-off API. */
const calendarTimeOffApiBaseUrl = resolveApiBaseUrl()

/** Connection states a response may carry. */
const CONNECTION_STATUSES: readonly CalendarConnectionStatus[] = ['not-connected', 'connected', 'needs-reauth', 'failed']

/** Error of a calendar time-off request with its HTTP status and server code. */
export class CalendarTimeOffApiError extends Error {
  /** HTTP status of the response, or 0 when the request did not reach the server. */
  readonly status: number
  /** Stable server error code, when the server sent one. */
  readonly code?: string

  /**
   * Creates the error.
   *
   * @param status - HTTP status.
   * @param message - Server message, or a generic one.
   * @param code - Server error code.
   */
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'CalendarTimeOffApiError'
    this.status = status
    if (code !== undefined) this.code = code
  }
}

/**
 * Reads the signed-in member's calendars and the time off read from them.
 *
 * @param accessToken - Access token of the member.
 * @returns Connections and events.
 */
export async function getMyCalendarTimeOff(accessToken: string): Promise<MyCalendarTimeOff> {
  return parseMyCalendarTimeOff(await requestJson('/me/calendar-time-off', accessToken))
}

/**
 * Reads the member's calendars now.
 *
 * @param accessToken - Access token of the member.
 * @returns Connections and events after the read.
 * @throws CalendarTimeOffApiError 429 when the calendars were read less than a minute ago.
 */
export async function refreshMyCalendarTimeOff(accessToken: string): Promise<MyCalendarTimeOff> {
  return parseMyCalendarTimeOff(await requestJson('/me/calendar-time-off/refresh', accessToken, { method: 'POST' }))
}

/**
 * Excludes one event from time off, or counts it again.
 *
 * @param accessToken - Access token of the member.
 * @param entryId - Event to change.
 * @param input - Whether to exclude it and the revision the change is based on.
 * @returns Connections and events after the change.
 */
export async function setCalendarTimeOffExclusion(
  accessToken: string,
  entryId: string,
  input: { excluded: boolean, expectedRevision: number },
): Promise<MyCalendarTimeOff> {
  return parseMyCalendarTimeOff(await requestJson(`/me/calendar-time-off/entries/${encodeURIComponent(entryId)}`, accessToken, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }))
}

/**
 * Starts connecting the member's Google Calendar.
 *
 * @param accessToken - Access token of the member.
 * @returns The Google consent page to open.
 */
export async function beginGoogleCalendarConnection(accessToken: string): Promise<string> {
  const body = await requestJson('/me/calendar-time-off/google/authorization', accessToken, { method: 'POST' })
  if (!isRecord(body) || typeof body.authorizationUrl !== 'string' || !body.authorizationUrl.startsWith('https://accounts.google.com/')) {
    throw invalidResponse()
  }
  return body.authorizationUrl
}

/**
 * Completes the Google Calendar connection with the values Google returned.
 *
 * @param accessToken - Access token of the member.
 * @param input - State and code; no code when the member cancelled.
 * @returns Connections and events after connecting.
 */
export async function completeGoogleCalendarConnection(
  accessToken: string,
  input: CompleteGoogleCalendarTimeOffConnectionInput,
): Promise<MyCalendarTimeOff> {
  return parseMyCalendarTimeOff(await requestJson('/me/calendar-time-off/google/connection', accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }))
}

/**
 * Disconnects the member's Google Calendar.
 *
 * @param accessToken - Access token of the member.
 * @returns Connections and events after disconnecting.
 */
export async function disconnectGoogleCalendar(accessToken: string): Promise<MyCalendarTimeOff> {
  return parseMyCalendarTimeOff(await requestJson('/me/calendar-time-off/google/connection', accessToken, { method: 'DELETE' }))
}

/**
 * Reads the member's working time for one week.
 *
 * @param accessToken - Access token of the member.
 * @param weekStart - First date of the week; next week when omitted.
 * @returns The outlook.
 */
export async function getAvailabilityOutlook(accessToken: string, weekStart?: string): Promise<AvailabilityOutlook> {
  const query = weekStart ? `?${new URLSearchParams({ weekStart }).toString()}` : ''
  const body = await requestJson(`/me/availability-outlook${query}`, accessToken)
  if (
    !isRecord(body) || typeof body.weekStart !== 'string' || typeof body.weekEnd !== 'string' ||
    !isMinutes(body.scheduledMinutes) || !isMinutes(body.timeOffMinutes) || !isMinutes(body.availableMinutes) ||
    !Array.isArray(body.days) || !Array.isArray(body.connections)
  ) {
    throw invalidResponse()
  }
  return {
    weekStart: body.weekStart,
    weekEnd: body.weekEnd,
    scheduledMinutes: body.scheduledMinutes,
    timeOffMinutes: body.timeOffMinutes,
    availableMinutes: body.availableMinutes,
    days: body.days.map(parseOutlookDay),
    connections: body.connections.map(parseConnection),
  }
}

/**
 * Sends an authenticated request and reads its JSON body.
 *
 * @param path - Path under the API base URL.
 * @param accessToken - Access token of the member.
 * @param init - Request options.
 * @returns The parsed body.
 * @throws CalendarTimeOffApiError when the request fails.
 */
async function requestJson(path: string, accessToken: string, init: RequestInit = {}): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`${calendarTimeOffApiBaseUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${accessToken}`, ...init.headers },
    })
  } catch {
    throw new CalendarTimeOffApiError(0, 'Calendar time-off request failed.')
  }
  let body: unknown
  try {
    const text = await response.text()
    body = text ? JSON.parse(text) : undefined
  } catch {
    throw new CalendarTimeOffApiError(response.ok ? 502 : response.status, 'Calendar time-off response was malformed.')
  }
  if (!response.ok) {
    throw new CalendarTimeOffApiError(
      response.status,
      isRecord(body) && typeof body.message === 'string' ? body.message : 'Calendar time-off request failed.',
      isRecord(body) && typeof body.code === 'string' ? body.code : undefined,
    )
  }
  return body
}

/**
 * Validates the member's calendars and events.
 *
 * @param value - Raw body.
 * @returns The value.
 * @throws CalendarTimeOffApiError when it does not match the contract.
 */
function parseMyCalendarTimeOff(value: unknown): MyCalendarTimeOff {
  if (!isRecord(value) || !Array.isArray(value.connections) || !Array.isArray(value.entries) || !Number.isSafeInteger(value.revision)) {
    throw invalidResponse()
  }
  return {
    connections: value.connections.map(parseConnection),
    entries: value.entries.map(parseEntry),
    revision: Number(value.revision),
  }
}

/**
 * Validates one calendar connection.
 *
 * @param value - Raw connection.
 * @returns The connection.
 */
function parseConnection(value: unknown): CalendarTimeOffConnection {
  if (
    !isRecord(value) || !isCalendarTimeOffSource(value.source) ||
    (value.mode !== 'organization' && value.mode !== 'member') ||
    !CONNECTION_STATUSES.some((status) => status === value.status)
  ) {
    throw invalidResponse()
  }
  const status = CONNECTION_STATUSES.find((candidate) => candidate === value.status) ?? 'failed'
  return {
    source: value.source,
    mode: value.mode,
    status,
    ...(typeof value.readAt === 'string' ? { readAt: value.readAt } : {}),
    ...(typeof value.accountName === 'string' ? { accountName: value.accountName } : {}),
    ...(value.connectable === true ? { connectable: true } : {}),
  }
}

/**
 * Validates one event.
 *
 * @param value - Raw event.
 * @returns The event.
 */
function parseEntry(value: unknown): CalendarTimeOffEntry {
  if (
    !isRecord(value) || typeof value.id !== 'string' || !isCalendarTimeOffSource(value.source) ||
    typeof value.title !== 'string' || (value.detectedBy !== 'out-of-office' && value.detectedBy !== 'keyword') ||
    typeof value.excluded !== 'boolean'
  ) {
    throw invalidResponse()
  }
  return { id: value.id, source: value.source, title: value.title, detectedBy: value.detectedBy, span: parseSpan(value.span), excluded: value.excluded }
}

/**
 * Validates an event's span.
 *
 * @param value - Raw span.
 * @returns The span.
 */
function parseSpan(value: unknown): CalendarTimeOffSpan {
  if (isRecord(value) && value.kind === 'all-day' && typeof value.fromDate === 'string' && typeof value.toDate === 'string') {
    return { kind: 'all-day', fromDate: value.fromDate, toDate: value.toDate }
  }
  if (isRecord(value) && value.kind === 'timed' && typeof value.startAt === 'string' && typeof value.endAt === 'string') {
    return { kind: 'timed', startAt: value.startAt, endAt: value.endAt }
  }
  throw invalidResponse()
}

/**
 * Validates one day of an outlook.
 *
 * @param value - Raw day.
 * @returns The day.
 */
function parseOutlookDay(value: unknown): AvailabilityOutlookDay {
  if (!isRecord(value) || typeof value.date !== 'string' || !isMinutes(value.scheduledMinutes) || !isMinutes(value.timeOffMinutes) || !isMinutes(value.availableMinutes)) {
    throw invalidResponse()
  }
  return { date: value.date, scheduledMinutes: value.scheduledMinutes, timeOffMinutes: value.timeOffMinutes, availableMinutes: value.availableMinutes }
}

/**
 * Checks a minute count.
 *
 * @param value - Candidate.
 * @returns Whether it is a non-negative whole number.
 */
function isMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Creates the error for a response that does not match the contract.
 *
 * @returns The error.
 */
function invalidResponse(): CalendarTimeOffApiError {
  return new CalendarTimeOffApiError(502, 'Calendar time-off response was malformed.')
}

/**
 * Returns whether a value is a plain object.
 *
 * @param value - Value to check.
 * @returns Whether it is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
