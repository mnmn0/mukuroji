import { createHash } from 'node:crypto'
import type { CalendarTimeOffSource, CalendarTimeOffSpan } from '@mukuroji/contracts'
import {
  detectCalendarTimeOff,
  type CalendarTimeOffReadResult,
  type MemberTimeOffService,
  type StoredCalendarTimeOffEntry,
} from './member-time-off'

/** Days before today that a read covers, so last month's report still sees its time off. */
export const CALENDAR_READ_DAYS_BEFORE = 35
/** Days after today that a read covers, about seventeen weeks of planning. */
export const CALENDAR_READ_DAYS_AFTER = 119
const DAY_MS = 86_400_000
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u
/** Date-time without an offset, as Microsoft Graph returns it in the requested time zone. */
const GRAPH_DATE_TIME_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?$/u

/** Range of instants one read covers. */
export type CalendarReadWindow = {
  /** Start of the range, inclusive. */
  from: Date
  /** End of the range, exclusive. */
  to: Date
  /** Epoch milliseconds by which provider calls must finish; none means only per-request timeouts. */
  deadline?: number
  /** Correlation ID of the API request the read serves, for its log lines; none for a scheduled read. */
  correlationId?: string
}

/** Member whose calendars are read. */
export type CalendarTimeOffMember = {
  /** Workspace member key. */
  memberId: string
  /** Mail address the organization calendar is read by. */
  email: string
}

/** Reads one kind of calendar for a member. */
export interface CalendarTimeOffSourceReader {
  /** Calendar this reader reads. */
  readonly source: CalendarTimeOffSource
  /**
   * Reads the member's time off in the window.
   *
   * @param workspaceId - Workspace of the member.
   * @param member - Member to read.
   * @param window - Range of instants to read.
   * @returns The read result; `undefined` when it is unknown whether the calendar is connected, so
   * what is stored stays; or `'not-connected'` when the member has no connection, so anything still
   * stored for this calendar is dropped. A calendar whose connections carry generations reports it
   * as {@link CalendarNotConnected}, so only the generations up to that point are dropped.
   */
  read(workspaceId: string, member: CalendarTimeOffMember, window: CalendarReadWindow): Promise<CalendarTimeOffReadResult | CalendarNotConnected | 'not-connected' | undefined>
}

/** A calendar found not connected, for a calendar whose connections carry generations. */
export type CalendarNotConnected = {
  /** Marks the calendar as not connected. */
  status: 'not-connected'
  /**
   * Revision of the connection record that held no account. Every account connected before has this
   * generation or an older one, and every account connected later a newer one.
   */
  generationThrough: number
}

/** Counts of one refresh run. */
export type CalendarTimeOffRefreshResult = {
  /** Member calendars read successfully. */
  read: number
  /** Member calendars whose read failed or needs a new sign-in. */
  failed: number
}

/**
 * Returns the range a read covers around an instant.
 *
 * @param now - Current instant.
 * @returns From five weeks before to seventeen weeks after, at UTC day bounds.
 */
export function calendarReadWindow(now: Date): CalendarReadWindow {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return { from: new Date(today - CALENDAR_READ_DAYS_BEFORE * DAY_MS), to: new Date(today + (CALENDAR_READ_DAYS_AFTER + 1) * DAY_MS) }
}

/**
 * Builds the stored identifier of an event.
 *
 * Provider identifiers are long and may hold `/` or `+`, so a hash keeps them short and safe in a path.
 *
 * @param source - Calendar the event came from.
 * @param eventId - Provider event identifier.
 * @returns A stable 32-character identifier.
 */
export function calendarTimeOffEntryId(source: CalendarTimeOffSource, eventId: string): string {
  return createHash('sha256').update(`${source}\u0000${eventId}`).digest('hex').slice(0, 32)
}

/**
 * Turns a Google Calendar event into time off.
 *
 * @param value - One item of the Google Calendar events list, with `singleEvents=true`.
 * @returns The entry, or `undefined` for a cancelled, malformed, or ordinary event.
 */
export function mapGoogleCalendarEvent(value: unknown): StoredCalendarTimeOffEntry | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || value.status === 'cancelled') return undefined
  const title = typeof value.summary === 'string' ? value.summary : ''
  const detectedBy = detectCalendarTimeOff({ title, outOfOffice: value.eventType === 'outOfOffice' })
  if (!detectedBy || !isRecord(value.start) || !isRecord(value.end)) return undefined
  let span: CalendarTimeOffSpan | undefined
  if (typeof value.start.date === 'string' && typeof value.end.date === 'string') {
    // Google gives the end date of an all-day event as the day after it.
    span = allDaySpan(value.start.date, value.end.date)
  } else if (typeof value.start.dateTime === 'string' && typeof value.end.dateTime === 'string') {
    span = timedSpan(Date.parse(value.start.dateTime), Date.parse(value.end.dateTime))
  }
  return span ? { id: calendarTimeOffEntryId('google-calendar', value.id), source: 'google-calendar', title, detectedBy, span } : undefined
}

/**
 * Turns a Microsoft Graph calendar view event, read with `Prefer: outlook.timezone="UTC"`, into time off.
 *
 * @param value - One item of a `calendarView` response.
 * @returns The entry, or `undefined` for a cancelled, malformed, or ordinary event.
 */
export function mapOutlookCalendarEvent(value: unknown): StoredCalendarTimeOffEntry | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || value.isCancelled === true) return undefined
  const title = typeof value.subject === 'string' ? value.subject : ''
  const detectedBy = detectCalendarTimeOff({ title, outOfOffice: value.showAs === 'oof' })
  if (!detectedBy || !isRecord(value.start) || !isRecord(value.end)) return undefined
  const start = typeof value.start.dateTime === 'string' ? GRAPH_DATE_TIME_PATTERN.exec(value.start.dateTime) : null
  const end = typeof value.end.dateTime === 'string' ? GRAPH_DATE_TIME_PATTERN.exec(value.end.dateTime) : null
  if (!start?.[1] || !start[2] || !end?.[1] || !end[2]) return undefined
  const startAt = Date.parse(`${start[1]}T${start[2]}Z`)
  const endAt = Date.parse(`${end[1]}T${end[2]}Z`)
  const zone = resolveTimeZone(value.originalStartTimeZone)
  const span = value.isAllDay === true
    ? allDaySpan(localDate(startAt, zone), localDate(endAt, zone))
    : timedSpan(startAt, endAt)
  return span ? { id: calendarTimeOffEntryId('outlook-calendar', value.id), source: 'outlook-calendar', title, detectedBy, span } : undefined
}

/**
 * Windows time zones that Outlook may name for an event and that lie beyond UTC+12, where rounding
 * to the nearest UTC midnight gives the wrong date. Other Windows names round correctly.
 */
const FAR_EAST_WINDOWS_TIME_ZONES: Readonly<Record<string, string>> = {
  'New Zealand Standard Time': 'Pacific/Auckland',
  'Chatham Islands Standard Time': 'Pacific/Chatham',
  'Fiji Standard Time': 'Pacific/Fiji',
  'Kamchatka Standard Time': 'Asia/Kamchatka',
  'Russia Time Zone 11': 'Asia/Kamchatka',
  'UTC+12': 'Etc/GMT-12',
  'UTC+13': 'Etc/GMT-13',
  'Tonga Standard Time': 'Pacific/Tongatapu',
  'Samoa Standard Time': 'Pacific/Apia',
  'Line Islands Standard Time': 'Pacific/Kiritimati',
}

/**
 * Resolves the time zone an Outlook event was created in to an IANA name.
 *
 * Outlook names the zone either in IANA form or by its Windows name; only the Windows names beyond
 * UTC+12 are mapped, because every other offset already rounds to the right date.
 *
 * @param value - The event's `originalStartTimeZone`.
 * @returns An IANA time zone the runtime knows, or `undefined`.
 */
function resolveTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  const candidate = FAR_EAST_WINDOWS_TIME_ZONES[value] ?? value
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate })
    return candidate
  } catch {
    return undefined
  }
}

/**
 * Returns the local date of an all-day event boundary returned in UTC.
 *
 * @param instant - Boundary in epoch milliseconds.
 * @param timeZone - IANA time zone the event was created in, if known.
 * @returns The date in that zone, or the nearest UTC midnight's date when the zone is unknown.
 */
function localDate(instant: number, timeZone: string | undefined): string {
  if (!timeZone || !Number.isFinite(instant)) return nearestUtcDate(instant)
  // en-CA formats a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instant))
}

/**
 * Recovers the local date of an all-day event boundary returned in UTC, when its zone is unknown.
 *
 * An all-day event runs between local midnights of the time zone it was created in, so its UTC
 * boundary lies within twelve hours of that date's UTC midnight: Tokyo's 3 August starts at
 * 2 August 15:00 UTC. Rounding to the nearest UTC midnight gives the local date for every offset
 * from UTC-11:59 to UTC+12:00; the few zones beyond (UTC+13, UTC+14) come out a day early.
 *
 * @param instant - Boundary in epoch milliseconds.
 * @returns The local date, or an empty string for an invalid instant.
 */
function nearestUtcDate(instant: number): string {
  if (!Number.isFinite(instant)) return ''
  return new Date(Math.round(instant / DAY_MS) * DAY_MS).toISOString().slice(0, 10)
}

/**
 * Builds an all-day span from a start date and an exclusive end date.
 *
 * @param fromDate - First day.
 * @param endDateExclusive - Day after the last day.
 * @returns The span, or `undefined` when the dates are malformed or out of order.
 */
function allDaySpan(fromDate: string, endDateExclusive: string): CalendarTimeOffSpan | undefined {
  if (!ISO_DATE_PATTERN.test(fromDate) || !ISO_DATE_PATTERN.test(endDateExclusive)) return undefined
  const end = Date.parse(`${endDateExclusive}T00:00:00.000Z`)
  if (!Number.isFinite(end)) return undefined
  const toDate = new Date(end - DAY_MS).toISOString().slice(0, 10)
  return fromDate <= toDate ? { kind: 'all-day', fromDate, toDate } : undefined
}

/**
 * Builds a timed span from two instants.
 *
 * @param start - Start in epoch milliseconds.
 * @param end - End in epoch milliseconds.
 * @returns The span, or `undefined` when an instant is invalid or the end is not after the start.
 */
function timedSpan(start: number, end: number): CalendarTimeOffSpan | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return undefined
  return { kind: 'timed', startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() }
}

/** Reads members' calendars and stores what they hold as time off. */
export class CalendarTimeOffRefresher {
  /** Calendar readers, one per calendar. */
  private readonly readers: readonly CalendarTimeOffSourceReader[]
  /** Store of member time off. */
  private readonly timeOff: MemberTimeOffService
  /** Clock. */
  private readonly now: () => Date

  /**
   * Creates the refresher.
   *
   * @param readers - Calendar readers, one per calendar.
   * @param timeOff - Store of member time off.
   * @param options - Clock.
   */
  constructor(readers: readonly CalendarTimeOffSourceReader[], timeOff: MemberTimeOffService, options: { now?: () => Date } = {}) {
    this.readers = readers
    this.timeOff = timeOff
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Reads every calendar of one member.
   *
   * A calendar that is not connected is left as stored. A failed read keeps the earlier events.
   *
   * @param workspaceId - Workspace of the member.
   * @param member - Member to read.
   * @param options - Milliseconds all provider calls may take together, such as within an API
   * request, or an absolute deadline in epoch milliseconds, the calendars to read when not every
   * one, and a check that the member may still be read. The check runs before each provider read and
   * again before its result is stored, so a member who loses access during the run is neither read
   * further nor stored. A correlation ID, when the read serves an API request, goes on the readers'
   * log lines.
   * @returns Counts of the reads, from the state that was stored.
   */
  async refreshMember(
    workspaceId: string,
    member: CalendarTimeOffMember,
    options: { budgetMs?: number, deadline?: number, sources?: readonly CalendarTimeOffSource[], mayRead?: () => Promise<boolean>, correlationId?: string } = {},
  ): Promise<CalendarTimeOffRefreshResult> {
    const now = this.now()
    const deadline = options.deadline ?? (options.budgetMs === undefined ? undefined : now.getTime() + options.budgetMs)
    const window: CalendarReadWindow = {
      ...calendarReadWindow(now),
      ...(deadline === undefined ? {} : { deadline }),
      ...(options.correlationId === undefined ? {} : { correlationId: options.correlationId }),
    }
    const result: CalendarTimeOffRefreshResult = { read: 0, failed: 0 }
    for (const reader of this.readers) {
      if (options.sources && !options.sources.includes(reader.source)) continue
      if (options.mayRead && !await options.mayRead()) break
      let read: CalendarTimeOffReadResult | CalendarNotConnected | 'not-connected' | undefined
      const startedAt = this.now().toISOString()
      try {
        read = await reader.read(workspaceId, member, window)
      } catch (error) {
        // A reader reports provider failures as a status; anything thrown is unexpected, so the
        // stored events stay and the calendar shows as failed.
        console.warn(JSON.stringify({ message: 'Calendar time-off read failed.', source: reader.source, error: describeError(error) }))
        read = { status: 'failed', entries: [] }
      }
      if (!read) continue
      if (read !== 'not-connected' && read.status === 'not-connected') {
        // Only the accounts the reader saw as gone are dropped; a read of an account connected since,
        // even one stored before this, carries a newer generation and stays.
        await this.timeOff.forgetGeneration(workspaceId, member.memberId, reader.source, read.generationThrough)
        continue
      }
      if (read === 'not-connected') {
        // A read that overlapped a disconnect may have stored the calendar again; this drops it,
        // unless a read that started after this one stored a new connection.
        await this.timeOff.forgetSource(workspaceId, member.memberId, reader.source, { notConnectedSince: startedAt })
        continue
      }
      // Access may have ended while the provider answered; the private events are then dropped.
      if (options.mayRead && !await options.mayRead()) break
      // The start time fences the write: a read that started earlier and finishes later is dropped.
      const stored = await this.timeOff.replaceSource(workspaceId, member.memberId, reader.source, { ...read, startedAt })
      // The stored state decides: a read that did not fit is stored as failed.
      const status = stored.connections.find((connection) => connection.source === reader.source)?.status
      if (status === 'connected') result.read += 1
      else result.failed += 1
    }
    return result
  }

  /**
   * Reads the calendars of several members one after another, stalest first, until the deadline.
   *
   * Members never read take turns with the members read longest ago. A run that stops early leaves
   * the rest for the next run, which starts with them because they were read longest ago.
   *
   * @param workspaceId - Workspace of the members.
   * @param members - Members to read.
   * @param options - Deadline in epoch milliseconds, a check made before each member, such as
   * whether the Workspace is still active, and a check that one member may still be read, made
   * before each provider read and before each store (see {@link refreshMember}).
   * @returns Summed counts of the reads, and how many members were left for a later run.
   * @throws Error when where the previous run stopped among never-read members cannot be read, or
   * where this run stopped cannot be saved, after every read of the run is stored.
   */
  async refreshMembers(
    workspaceId: string,
    members: readonly CalendarTimeOffMember[],
    options: {
      deadline?: number
      canContinue?: () => Promise<boolean>
      memberMayRead?: (member: CalendarTimeOffMember) => Promise<boolean>
    } = {},
  ): Promise<CalendarTimeOffRefreshResult & { /** Members not read in this run. */ deferred: number }> {
    const readStarts = await this.timeOff.listReadStarts(workspaceId)
    const byId = (left: CalendarTimeOffMember, right: CalendarTimeOffMember) => left.memberId.localeCompare(right.memberId)
    // Members never read include those with no calendar at all, which a read leaves without a
    // record, so they would come first in every run. Taking them in turn with the stalest read
    // members keeps the read members moving through the rotation however many there are.
    // Members never read have no read time to rotate by, so each run starts among them after the
    // last one the previous run reached: a member who connected a calendar but whose first read was
    // never stored is reached in turn, with one write per run rather than one per member with no
    // calendar.
    let cursor: string | undefined
    let cursorError: { error: unknown } | undefined
    try {
      cursor = await this.timeOff.getUnreadCursor(workspaceId)
    } catch (error) {
      // The run still reads every member it reaches, starting among the never-read members from
      // the first, and saves where it stopped; it fails afterwards so the failure is not hidden.
      cursorError = { error }
      console.warn(JSON.stringify({ message: 'The place among never-read members could not be read.', error: describeError(error) }))
    }
    const unread = startAfter(members.filter((member) => !readStarts.has(member.memberId)).sort(byId), cursor)
    const unreadIds = new Set(unread.map((member) => member.memberId))
    let lastUnread: string | undefined
    const stale = members.filter((member) => readStarts.has(member.memberId)).sort((left, right) =>
      (readStarts.get(left.memberId) ?? '').localeCompare(readStarts.get(right.memberId) ?? '') || byId(left, right))
    const ordered = interleave(unread, stale)
    const total = { read: 0, failed: 0, deferred: 0 }
    for (const [index, member] of ordered.entries()) {
      if ((options.deadline !== undefined && this.now().getTime() >= options.deadline) || (options.canContinue && !await options.canContinue())) {
        total.deferred = ordered.length - index
        break
      }
      const memberMayRead = options.memberMayRead
      const result = await this.refreshMember(workspaceId, member, {
        ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
        ...(memberMayRead ? { mayRead: async () => await memberMayRead(member) } : {}),
      })
      total.read += result.read
      total.failed += result.failed
      if (unreadIds.has(member.memberId)) lastUnread = member.memberId
    }
    // Every read of this run is stored by now. A place that cannot be saved fails the run, so a
    // lasting failure, which would keep later never-read members waiting, is not hidden.
    if (lastUnread !== undefined) await this.timeOff.saveUnreadCursor(workspaceId, lastUnread)
    if (cursorError) throw cursorError.error
    return total
  }
}

/**
 * Starts a list of members, ordered by identifier, after the given member, wrapping around.
 *
 * @param members - Members ordered by identifier.
 * @param cursor - Last member reached before, if any; it need not be in the list any more.
 * @returns The members after the cursor, then those up to and including it.
 */
function startAfter(members: readonly CalendarTimeOffMember[], cursor: string | undefined): CalendarTimeOffMember[] {
  if (cursor === undefined) return [...members]
  const start = members.findIndex((member) => member.memberId.localeCompare(cursor) > 0)
  return start <= 0 ? [...members] : [...members.slice(start), ...members.slice(0, start)]
}

/**
 * Takes items from two lists in turn, starting with the first, and then the rest of the longer one.
 *
 * @param first - List whose items come first in each pair.
 * @param second - List whose items come second in each pair.
 * @returns The merged list.
 */
function interleave<T>(first: readonly T[], second: readonly T[]): T[] {
  const merged: T[] = []
  for (let index = 0; index < Math.max(first.length, second.length); index += 1) {
    const left = first[index]
    const right = second[index]
    if (left !== undefined) merged.push(left)
    if (right !== undefined) merged.push(right)
  }
  return merged
}

/**
 * Describes an error without its stack or provider payload.
 *
 * @param error - Thrown value.
 * @returns The error name.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.name : 'Unknown'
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
