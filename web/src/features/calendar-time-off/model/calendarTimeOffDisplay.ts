import type { CalendarTimeOffConnection, CalendarTimeOffSpan } from '@mukuroji/contracts'
import type { Locale } from '../../../shared/i18n/i18n'

/**
 * Returns the BCP 47 tag the screen formats dates with.
 *
 * @param locale - Screen locale.
 * @returns The language tag.
 */
function languageTag(locale: Locale): string {
  return locale === 'ja' ? 'ja-JP' : 'en-US'
}

/**
 * Reads a `YYYY-MM-DD` date as noon UTC, so formatting it in UTC never moves it to another day.
 *
 * @param date - Local calendar date.
 * @returns The instant to format.
 */
function calendarDate(date: string): Date {
  return new Date(`${date}T12:00:00Z`)
}

/**
 * Formats when a time-off event takes place.
 *
 * @param span - All-day dates or timed instants.
 * @param locale - Screen locale.
 * @param allDayLabel - Label appended to all-day events.
 * @param timeZone - Time zone timed events are shown in; the browser's when omitted.
 * @returns A short, human-readable range.
 */
export function formatCalendarTimeOffSpan(
  span: CalendarTimeOffSpan,
  locale: Locale,
  allDayLabel: string,
  timeZone?: string,
): string {
  const tag = languageTag(locale)
  if (span.kind === 'all-day') {
    const date = new Intl.DateTimeFormat(tag, { dateStyle: 'medium', timeZone: 'UTC' })
    const range = span.fromDate === span.toDate
      ? date.format(calendarDate(span.fromDate))
      : date.formatRange(calendarDate(span.fromDate), calendarDate(span.toDate))
    return `${range} ${allDayLabel}`
  }
  const dateTime = new Intl.DateTimeFormat(tag, {
    dateStyle: 'medium',
    timeStyle: 'short',
    ...(timeZone ? { timeZone } : {}),
  })
  return dateTime.formatRange(new Date(span.startAt), new Date(span.endAt))
}

/**
 * Formats a `YYYY-MM-DD` date with its weekday.
 *
 * @param date - Local calendar date.
 * @param locale - Screen locale.
 * @returns The short date, such as `12/8(月)`.
 */
export function formatOutlookDate(date: string, locale: Locale): string {
  return new Intl.DateTimeFormat(languageTag(locale), {
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    timeZone: 'UTC',
  }).format(calendarDate(date))
}

/**
 * Formats minutes as hours with at most one decimal.
 *
 * @param minutes - Whole minutes.
 * @param locale - Screen locale.
 * @returns The hours, such as `7.5`.
 */
export function formatHours(minutes: number, locale: Locale): string {
  return new Intl.NumberFormat(languageTag(locale), { maximumFractionDigits: 1 }).format(minutes / 60)
}

/** Why the filled-in time off may be incomplete: no calendar, or a calendar that could not be read. */
export type OutlookCalendarNotice = 'no-calendar' | 'stale'

/**
 * Decides which notice the availability outlook shows about the calendars it read time off from.
 *
 * @param connections - The member's calendar connections.
 * @returns `stale` when a calendar failed or needs reconnecting, so only the time off read before
 *   counts; `no-calendar` when none is connected; `undefined` when every connected calendar was read.
 */
export function outlookCalendarNotice(connections: readonly CalendarTimeOffConnection[]): OutlookCalendarNotice | undefined {
  if (connections.some((connection) => connection.status === 'failed' || connection.status === 'needs-reauth')) return 'stale'
  return connections.some((connection) => connection.status === 'connected') ? undefined : 'no-calendar'
}
