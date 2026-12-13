import { useMemo } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import { useAvailabilityOutlookQuery } from '../queries/useAvailabilityOutlookQuery'
import { AvailabilityOutlookField } from './AvailabilityOutlookField'

/** Inputs of the availability outlook container. */
export type AvailabilityOutlookFieldContainerProps = {
  /** Access token of the signed-in member. */
  accessToken: string
  /** Locale of the screen. */
  locale: Locale
  /** First date of the week the outlook covers; next week when omitted. */
  weekStart?: string
}

/**
 * Loads the member's outlook for a week and renders it read-only, for the weekly report.
 *
 * @param props - Session, locale, and week.
 * @returns The read-only field.
 */
export function AvailabilityOutlookFieldContainer({ accessToken, locale, weekStart }: AvailabilityOutlookFieldContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const { data, error, mutate } = useAvailabilityOutlookQuery(accessToken, weekStart)
  return (
    <AvailabilityOutlookField
      hasLoadError={Boolean(error)}
      locale={locale}
      onReload={() => void mutate()}
      outlook={data}
      t={t}
    />
  )
}
