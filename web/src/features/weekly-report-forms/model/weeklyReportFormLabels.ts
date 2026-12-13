import type { WeeklyReportAutoItem, WeeklyReportFieldKind } from '@mukuroji/contracts'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'

/** Message key of each input kind, so the editor and the read-only view name them the same way. */
const FIELD_KIND_KEYS: Readonly<Record<WeeklyReportFieldKind, MessageKey>> = {
  'short-text': 'weeklyReportForms.kind.short-text',
  'long-text': 'weeklyReportForms.kind.long-text',
  select: 'weeklyReportForms.kind.select',
  checkbox: 'weeklyReportForms.kind.checkbox',
  number: 'weeklyReportForms.kind.number',
  date: 'weeklyReportForms.kind.date',
  'yes-no': 'weeklyReportForms.kind.yes-no',
}

/** Message key of each automatic item. */
const AUTO_ITEM_KEYS: Readonly<Record<WeeklyReportAutoItem, MessageKey>> = {
  'completed-work': 'weeklyReportForms.auto.completed-work',
  'started-work': 'weeklyReportForms.auto.started-work',
  'overdue-work': 'weeklyReportForms.auto.overdue-work',
  'upcoming-work': 'weeklyReportForms.auto.upcoming-work',
  'recorded-time': 'weeklyReportForms.auto.recorded-time',
  'next-week-availability': 'weeklyReportForms.auto.next-week-availability',
}

/**
 * Returns the message key naming one input kind.
 *
 * @param kind - Input kind of a written item.
 * @returns The message key.
 */
export function weeklyReportFieldKindKey(kind: WeeklyReportFieldKind): MessageKey {
  return FIELD_KIND_KEYS[kind]
}

/**
 * Returns the message key naming one automatic item.
 *
 * @param item - Automatic item.
 * @returns The message key.
 */
export function weeklyReportAutoItemKey(item: WeeklyReportAutoItem): MessageKey {
  return AUTO_ITEM_KEYS[item]
}

/**
 * Formats the first day of a week for display.
 *
 * @param week - First day of the week as `YYYY-MM-DD`.
 * @param locale - Display locale.
 * @returns The formatted date, or the input when it is not a date.
 */
export function formatWeeklyReportWeek(week: string, locale: Locale): string {
  const date = new Date(`${week}T00:00:00.000Z`)
  if (Number.isNaN(date.getTime())) return week
  return new Intl.DateTimeFormat(locale, {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(date)
}

/**
 * Fills the placeholders of a message with their values.
 *
 * The message is scanned once and each value is inserted as plain text, so a value holding `$&` or
 * another placeholder such as `{version}` is shown as written.
 *
 * @param message - Message holding `{name}` placeholders.
 * @param values - Value of each placeholder.
 * @returns The message with every named placeholder replaced; unknown placeholders stay as they are.
 */
export function fillWeeklyReportMessage(message: string, values: Readonly<Record<string, string>>): string {
  return message.replace(/\{(\w+)\}/gu, (placeholder: string, name: string) =>
    Object.hasOwn(values, name) ? values[name] ?? placeholder : placeholder)
}
