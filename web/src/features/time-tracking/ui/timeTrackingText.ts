import {
  DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS,
  isBuiltInTimeEntryCategory,
  readTimeEntryPolicyWarning,
  type BuiltInTimeEntryCategory,
  type TimeEntry,
  type TimeEntryCategory,
  type TimeEntryStatus,
  type WorkspaceTimeEntryCategorySettings,
} from '@mukuroji/contracts'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import { classifyTimeTrackingFailure } from '../model/timeTrackingFailure'
import { formatMinutes } from '../model/timePeriod'

/** Translator used by the time tracking views. */
export type TimeTrackingTranslator = (key: MessageKey) => string

/** Locale-aware date and time formatters of the time tracking views. */
export type TimeTrackingFormatters = {
  /** Formats a local `YYYY-MM-DD` date as a short day with its weekday. */
  day: (localDate: string) => string
  /** Formats a local `YYYY-MM-DD` date as its short weekday alone. */
  weekday: (localDate: string) => string
  /** Formats an ISO instant as a local `HH:MM` time. */
  time: (instant: string) => string
  /** Formats an ISO instant as a local date. */
  date: (instant: string) => string
}

/** Message key of each lifecycle state. */
export const timeEntryStatusKeys: Record<TimeEntryStatus, MessageKey> = {
  draft: 'timeTracking.status.draft',
  submitted: 'timeTracking.status.submitted',
  approved: 'timeTracking.status.approved',
  rejected: 'timeTracking.status.rejected',
  locked: 'timeTracking.status.locked',
}

/** Badge class of each lifecycle state. */
export const timeEntryStatusBadgeClasses: Record<TimeEntryStatus, string> = {
  draft: 'workbench-badge',
  submitted: 'workbench-badge-primary',
  approved: 'workbench-badge-success',
  rejected: 'workbench-badge-danger',
  locked: 'workbench-badge',
}

/** Message key of each built-in work category. */
export const timeEntryCategoryKeys = {
  design: 'timeTracking.report.category.design',
  implementation: 'timeTracking.report.category.implementation',
  review: 'timeTracking.report.category.review',
  meeting: 'timeTracking.report.category.meeting',
  management: 'timeTracking.report.category.management',
  training: 'timeTracking.report.category.training',
  leave: 'timeTracking.report.category.leave',
} as const satisfies Record<BuiltInTimeEntryCategory, MessageKey>

/**
 * Names a work category: the name the Workspace gave it, the translated name of a built-in
 * category, or the key of a category the Workspace no longer lists.
 *
 * @param t - Translator.
 * @param category - Category key.
 * @param categories - Workspace work categories.
 * @returns Display name.
 */
export function describeTimeEntryCategory(
  t: TimeTrackingTranslator,
  category: TimeEntryCategory,
  categories: WorkspaceTimeEntryCategorySettings = DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS,
): string {
  const label = categories.categories.find((definition) => definition.key === category)?.label
  if (label !== undefined) return label
  return isBuiltInTimeEntryCategory(category) ? t(timeEntryCategoryKeys[category]) : category
}

/**
 * Names what an entry was spent on: its Work Item, or its work category for indirect work.
 *
 * @param t - Translator.
 * @param entry - Entry to describe.
 * @param workItemTitles - Work Item titles keyed by identifier.
 * @param categories - Workspace work categories; the built-in ones when omitted.
 * @returns The Work Item title (or identifier), or an indirect-work label with the category.
 */
export function describeTimeEntrySubject(
  t: TimeTrackingTranslator,
  entry: Pick<TimeEntry, 'category' | 'workItemId'>,
  workItemTitles: Readonly<Record<string, string>>,
  categories?: WorkspaceTimeEntryCategorySettings,
): string {
  if (entry.workItemId !== undefined) return workItemTitles[entry.workItemId] ?? entry.workItemId
  const category = entry.category === undefined
    ? t('timeTracking.report.category.uncategorized')
    : describeTimeEntryCategory(t, entry.category, categories)
  return interpolate(t('timeTracking.entry.indirect'), { category })
}

/**
 * Formats the local time range of an entry.
 *
 * @param formatters - Date and time formatters.
 * @param entry - Entry to format.
 * @returns `HH:MM–HH:MM`, or an empty string for a date-and-minutes entry whose times carry no meaning.
 */
export function formatTimeEntryRange(
  formatters: TimeTrackingFormatters,
  entry: Pick<TimeEntry, 'durationOnly' | 'endAt' | 'startAt'>,
): string {
  return entry.durationOnly ? '' : `${formatters.time(entry.startAt)}–${formatters.time(entry.endAt)}`
}

/**
 * Replaces `{name}` placeholders in a translated message.
 *
 * @param template - Translated message.
 * @param values - Placeholder values.
 * @returns Message with the values inserted.
 */
export function interpolate(template: string, values: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => name in values ? String(values[name]) : match)
}

/**
 * Explains a failed time tracking request to the member.
 *
 * @param t - Translator.
 * @param error - Unknown failure.
 * @returns Safe, localized message.
 */
export function describeTimeTrackingFailure(t: TimeTrackingTranslator, error: unknown): string {
  switch (classifyTimeTrackingFailure(error)) {
    case 'offline':
      return t('timeTracking.error.offline')
    case 'conflict':
      return t('timeTracking.error.conflict')
    case 'closed':
      return t('timeTracking.error.closed')
    case 'overlap':
      return t('timeTracking.error.overlap')
    case 'dailyLimit':
      return t('timeTracking.error.dailyLimit')
    case 'budgetPeriodOverlap':
      return t('timeTracking.error.budgetPeriodOverlap')
    case 'budgetPeriodLimit':
      return t('timeTracking.error.budgetPeriodLimit')
    case 'forbidden':
      return t('timeTracking.error.forbidden')
    case 'invalid':
      return t('timeTracking.error.invalid')
    default:
      return t('timeTracking.error.failed')
  }
}

/**
 * Explains the Team checks a saved entry broke, for a Team that only warns about them.
 *
 * @param t - Translator.
 * @param formatters - Date formatters.
 * @param saved - Result of a save; anything without warnings yields an empty string.
 * @returns One sentence per warning, joined with spaces, or an empty string.
 */
export function describeTimeEntryWarnings(
  t: TimeTrackingTranslator,
  formatters: Pick<TimeTrackingFormatters, 'day'>,
  saved: unknown,
): string {
  const rawWarnings: unknown = typeof saved === 'object' && saved !== null ? Reflect.get(saved, 'warnings') : undefined
  if (!Array.isArray(rawWarnings)) return ''
  return rawWarnings.flatMap((rawWarning) => {
    const warning = readTimeEntryPolicyWarning(rawWarning)
    if (!warning) return []
    if (warning.code === 'TimeEntryOverlap') return [t('timeTracking.warning.overlap')]
    return [interpolate(t('timeTracking.warning.dailyLimit'), {
      date: formatters.day(warning.date),
      minutes: formatMinutes(warning.minutes),
      limit: formatMinutes(warning.limitMinutes),
    })]
  }).join(' ')
}

/**
 * Reads a local `YYYY-MM-DD` date as a date at local midnight, for formatting its day.
 *
 * @param localDate - Local date.
 * @returns The date.
 */
function toCalendarDate(localDate: string): Date {
  const [year, month, day] = localDate.split('-').map(Number)
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1)
}

/**
 * Creates the date and time formatters of a locale in the browser timezone.
 *
 * @param locale - Display locale.
 * @returns Formatters.
 */
export function createTimeTrackingFormatters(locale: Locale): TimeTrackingFormatters {
  const tag = locale === 'ja' ? 'ja-JP' : 'en-US'
  const dayFormatter = new Intl.DateTimeFormat(tag, { month: 'numeric', day: 'numeric', weekday: 'short' })
  const weekdayFormatter = new Intl.DateTimeFormat(tag, { weekday: 'short' })
  const timeFormatter = new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const dateFormatter = new Intl.DateTimeFormat(tag, { dateStyle: 'medium' })
  return {
    day: (localDate) => dayFormatter.format(toCalendarDate(localDate)),
    weekday: (localDate) => weekdayFormatter.format(toCalendarDate(localDate)),
    time: (instant) => timeFormatter.format(new Date(instant)),
    date: (instant) => dateFormatter.format(new Date(instant)),
  }
}

/**
 * Formats the label of a submitted version.
 *
 * @param t - Translator.
 * @param formatters - Date and time formatters.
 * @param version - Version number.
 * @param submittedAt - ISO timestamp of the submission.
 * @returns The status text, such as "Submitted (version 2, Nov 20 09:00)".
 */
export function formatWeeklyReportSubmittedStatus(
  t: TimeTrackingTranslator,
  formatters: TimeTrackingFormatters,
  version: number,
  submittedAt: string,
): string {
  return t('timeTracking.weeklyReport.statusSubmitted')
    .replace('{version}', String(version))
    .replace('{time}', `${formatters.date(submittedAt)} ${formatters.time(submittedAt)}`)
}

/**
 * Announces a saved entry, followed by any check it broke in a Team that only warns.
 *
 * @param t - Translator.
 * @param formatters - Day formatter for daily-limit warnings.
 * @param successText - Text announcing the save.
 * @param saved - Untrusted save result that may carry `warnings`.
 * @returns The announcement.
 */
export function describeSavedTimeEntry(
  t: TimeTrackingTranslator,
  formatters: Pick<TimeTrackingFormatters, 'day'>,
  successText: string,
  saved: unknown,
): string {
  const warnings = describeTimeEntryWarnings(t, formatters, saved)
  return warnings ? `${successText} ${warnings}` : successText
}
