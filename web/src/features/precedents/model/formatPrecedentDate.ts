import type { Locale } from '../../../shared/i18n/i18n'

/**
 * Formats an ISO date or time as a calendar date in the viewer's locale.
 *
 * @param value - `YYYY-MM-DD` or ISO 8601 time.
 * @param locale - Viewer's locale.
 * @returns The date, or the value as given when it cannot be read.
 */
export function formatPrecedentDate(value: string, locale: Locale): string {
  const date = new Date(value.length === 10 ? `${value}T00:00:00Z` : value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
    dateStyle: 'medium',
    ...(value.length === 10 ? { timeZone: 'UTC' } : {}),
  }).format(date)
}
