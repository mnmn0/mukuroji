import type { TimeEntry, TimeEntryStatus } from '@mukuroji/contracts'
import { readLocalDayRange, shiftLocalDate, toLocalDateKey } from './timePeriod'

/** Longest interval the API accepts for one entry or timer, in minutes. */
export const maxTimeEntryMinutes = 7 * 24 * 60

/** Entries of one member waiting for a manager. */
export type TimeApprovalGroup = {
  /** Member who recorded the entries. */
  userId: string
  /** Entries by start time. */
  entries: TimeEntry[]
  /** Sum of the entries' minutes. */
  totalMinutes: number
}

/**
 * Returns whether the owner may still edit an entry.
 *
 * @param entry - Entry to check.
 * @returns Whether the entry is a draft or was rejected.
 */
export function isTimeEntryEditable(entry: Pick<TimeEntry, 'status'>): boolean {
  return entry.status === 'draft' || entry.status === 'rejected'
}

/**
 * Sorts entries by start time, then by identifier.
 *
 * @param entries - Entries to sort.
 * @returns New sorted array.
 */
export function sortTimeEntries(entries: readonly TimeEntry[]): TimeEntry[] {
  return [...entries].sort((left, right) => left.startAt.localeCompare(right.startAt) || left.id.localeCompare(right.id))
}

/**
 * Sums the minutes of entries.
 *
 * @param entries - Entries to sum.
 * @returns Total minutes.
 */
export function sumTimeEntryMinutes(entries: readonly Pick<TimeEntry, 'durationMinutes'>[]): number {
  return entries.reduce((total, entry) => total + entry.durationMinutes, 0)
}

/**
 * Splits an entry's minutes across the local dates its interval covers.
 *
 * Like the server timesheet, each date first gets the whole minutes inside it and the minutes
 * left over go to the dates with the largest fractions, so every part is a whole number and the
 * parts across all covered dates add up to the recorded minutes. An entry that crosses midnight
 * therefore counts on both days.
 *
 * @param entry - Entry to split.
 * @param days - Local dates to report.
 * @returns Whole minutes keyed by each listed date the entry overlaps, zero for a sliver under a minute.
 */
export function splitTimeEntryMinutesByDay(
  entry: Pick<TimeEntry, 'startAt' | 'endAt' | 'durationMinutes'>,
  days: readonly string[],
): Map<string, number> {
  const start = Date.parse(entry.startAt)
  const end = Date.parse(entry.endAt)
  const minutesByDate = new Map<string, number>()
  if (!(end > start)) return minutesByDate
  const segments: Array<{ date: string; rawMinutes: number; minutes: number }> = []
  const lastDate = toLocalDateKey(new Date(end - 1))
  // An entry spans at most seven days, so the walk is short; the bound guards bad input.
  for (let date: string | undefined = toLocalDateKey(new Date(start)), steps = 0; date && date <= lastDate && steps < 10; date = shiftLocalDate(date, 1), steps += 1) {
    const range = readLocalDayRange(date)
    if (!range) break
    const overlap = Math.min(end, range.to) - Math.max(start, range.from)
    if (overlap > 0) segments.push({ date, rawMinutes: overlap / 60_000, minutes: Math.floor(overlap / 60_000) })
  }
  // The recorded minutes are rounded from the exact interval; as on the server, the minutes left
  // after flooring each day's elapsed time go to the days with the largest elapsed fractions.
  let remaining = entry.durationMinutes - segments.reduce((total, segment) => total + segment.minutes, 0)
  for (const segment of [...segments].sort((left, right) =>
    (right.rawMinutes - Math.floor(right.rawMinutes)) - (left.rawMinutes - Math.floor(left.rawMinutes)))) {
    if (remaining <= 0) break
    segment.minutes += 1
    remaining -= 1
  }
  const listed = new Set(days)
  for (const segment of segments) {
    if (listed.has(segment.date)) minutesByDate.set(segment.date, segment.minutes)
  }
  return minutesByDate
}

/**
 * Groups entries in one lifecycle state by member for the approval queue.
 *
 * @param entries - Team entries of the period.
 * @param status - State to keep.
 * @returns Groups ordered by member identifier.
 */
export function groupTimeEntriesByMember(entries: readonly TimeEntry[], status: TimeEntryStatus): TimeApprovalGroup[] {
  const groups = new Map<string, TimeEntry[]>()
  for (const entry of sortTimeEntries(entries)) {
    if (entry.status !== status) continue
    groups.set(entry.userId, [...groups.get(entry.userId) ?? [], entry])
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([userId, memberEntries]) => ({ userId, entries: memberEntries, totalMinutes: sumTimeEntryMinutes(memberEntries) }))
}

/**
 * Returns the minutes a running timer has measured.
 *
 * @param startedAt - Timer start as an ISO 8601 instant.
 * @param now - Current instant.
 * @returns Elapsed milliseconds, never negative.
 */
export function readTimerElapsedMilliseconds(startedAt: string, now: Date): number {
  return Math.max(0, now.getTime() - Date.parse(startedAt))
}

/**
 * Returns whether a running timer is longer than one entry may be, so it can only be discarded.
 *
 * @param startedAt - Timer start as an ISO 8601 instant.
 * @param now - Current instant.
 * @returns Whether stopping the timer would be rejected.
 */
export function isTimerOverlong(startedAt: string, now: Date): boolean {
  return readTimerElapsedMilliseconds(startedAt, now) > maxTimeEntryMinutes * 60_000
}
