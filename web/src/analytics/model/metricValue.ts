import type { AnalyticsWidgetResult } from '@mukuroji/contracts'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'

/**
 * Formats a metric value with its unit for display.
 *
 * @param value - Metric value, or null when it could not be calculated.
 * @param unit - Unit of the metric definition.
 * @param locale - Display locale.
 * @param t - Translator.
 * @param currency - ISO 4217 currency of a `money` value (ADR 0126); a `money` value without it is shown as currency unknown.
 * @returns The formatted value.
 */
export function formatMetricValue(
  value: number | null,
  unit: AnalyticsWidgetResult['definition']['unit'],
  locale: Locale,
  t: (key: MessageKey) => string,
  currency?: string,
) {
  if (value === null || !Number.isFinite(value)) {
    return t('analytics.value.unavailable')
  }

  if (unit === 'money' && currency !== undefined) {
    try {
      return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value)
    } catch {
      return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)} ${currency}`
    }
  }
  if (unit === 'money') {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)} (${t('analytics.value.currencyUnknown')})`
  }

  if (unit === 'usd') {
    return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(value)
  }
  if (unit === 'index') {
    return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)
  }
  const formatter = new Intl.NumberFormat(locale, {
    maximumFractionDigits: unit === 'count' || unit === 'tokens' ? 0 : unit === 'person-months' ? 2 : 1,
  })
  const formatted = formatter.format(value)

  if (unit === 'hours') return t('analytics.value.hours').replace('{value}', formatted)
  if (unit === 'items-per-week') return t('analytics.value.perWeek').replace('{value}', formatted)
  if (unit === 'hours-per-week') return t('analytics.value.hoursPerWeek').replace('{value}', formatted)
  if (unit === 'percent') return `${formatted}%`
  if (unit === 'tokens') return t('analytics.value.tokens').replace('{value}', formatted)
  if (unit === 'person-months') return t('analytics.value.personMonths').replace('{value}', formatted)
  return formatted
}
