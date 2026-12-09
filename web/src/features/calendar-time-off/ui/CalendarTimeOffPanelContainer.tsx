import { useMemo } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import { formatCalendarTimeOffSpan } from '../model/calendarTimeOffDisplay'
import { useCalendarTimeOff } from '../mutations/useCalendarTimeOff'
import { CalendarTimeOffPanel } from './CalendarTimeOffPanel'

/** Inputs of the calendar time-off settings container. */
export type CalendarTimeOffPanelContainerProps = {
  /** Access token of the signed-in member. */
  accessToken: string
  /** Locale of the screen. */
  locale: Locale
  /** Member time zone timed events are shown in; the browser's when omitted. */
  timeZone?: string
}

/**
 * Leaves for the Google consent page.
 *
 * @param url - Consent page URL.
 */
function openConsentPage(url: string): void {
  window.location.assign(url)
}

/**
 * Connects the calendar time-off settings to the member's calendar API.
 *
 * @param props - Session, locale, and time zone.
 * @returns The settings section.
 */
export function CalendarTimeOffPanelContainer({ accessToken, locale, timeZone }: CalendarTimeOffPanelContainerProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const calendar = useCalendarTimeOff(accessToken, openConsentPage)
  const formatter = useMemo(
    () => new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone ? { timeZone } : {}),
    }),
    [locale, timeZone],
  )
  return (
    <CalendarTimeOffPanel
      busyOperation={calendar.busyOperation}
      data={calendar.data}
      formatDateTime={(value) => formatter.format(new Date(value))}
      formatSpan={(entry) => formatCalendarTimeOffSpan(entry.span, locale, t('calendarTimeOff.allDay'), timeZone)}
      hasLoadError={calendar.hasLoadError}
      isLoading={calendar.isLoading}
      notice={calendar.notice}
      onConnectGoogle={() => void calendar.connectGoogle()}
      onDisconnectGoogle={() => void calendar.disconnectGoogle()}
      onRefresh={() => void calendar.refresh()}
      onReload={() => void calendar.reload()}
      onSetExcluded={(entry, excluded) => void calendar.setExcluded(entry, excluded)}
      t={t}
    />
  )
}
