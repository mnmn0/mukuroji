import type { AvailabilityOutlook } from '@mukuroji/contracts'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import { formatHours, formatOutlookDate, outlookCalendarNotice } from '../model/calendarTimeOffDisplay'

/** Inputs of the read-only availability outlook in the weekly report. */
export type AvailabilityOutlookFieldProps = {
  /** The week's outlook, or `undefined` while loading. */
  outlook?: AvailabilityOutlook
  /** Whether the outlook failed to load. */
  hasLoadError: boolean
  /** Locale of the screen. */
  locale: Locale
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Loads the outlook again after a load error. */
  onReload: () => void
}

/**
 * Renders next week's working time, time off, and time left to work, filled in from the work
 * schedule and calendar time off. The member cannot edit it; the weekly report copies it.
 *
 * @param props - Outlook, state, and copy.
 * @returns The read-only field.
 */
export function AvailabilityOutlookField({ outlook, hasLoadError, locale, t, onReload }: AvailabilityOutlookFieldProps) {
  const notice = outlook ? outlookCalendarNotice(outlook.connections) : undefined
  /**
   * Formats a duration in hours with its unit.
   *
   * @param minutes - Duration in minutes.
   * @returns The localized hours followed by the unit.
   */
  const hours = (minutes: number) => `${formatHours(minutes, locale)} ${t('calendarTimeOff.outlook.hours')}`
  return (
    <section
      aria-labelledby="availability-outlook-title"
      className="grid min-w-0 gap-3"
      data-testid="availability-outlook-field"
    >
      <div className="min-w-0">
        <h3 className="text-sm font-semibold text-[var(--workbench-text)]" id="availability-outlook-title">
          {t('calendarTimeOff.outlook.title')}
        </h3>
        <p className="mt-1 text-xs font-medium text-[var(--workbench-muted)]">
          {t('calendarTimeOff.outlook.description')}
        </p>
      </div>
      {hasLoadError ? (
        <div className="flex flex-wrap items-center gap-3" role="alert">
          <span className="text-sm font-semibold text-[var(--workbench-danger)]">{t('calendarTimeOff.outlook.loadError')}</span>
          <button className="workbench-button-secondary min-h-10 px-4" onClick={onReload} type="button">
            {t('calendarTimeOff.retry')}
          </button>
        </div>
      ) : !outlook ? (
        <p className="text-sm font-medium text-[var(--workbench-muted)]">{t('calendarTimeOff.outlook.loading')}</p>
      ) : (
        <>
          <dl className="grid grid-cols-3 gap-2">
            {([
              ['calendarTimeOff.outlook.scheduled', outlook.scheduledMinutes],
              ['calendarTimeOff.outlook.timeOff', outlook.timeOffMinutes],
              ['calendarTimeOff.outlook.available', outlook.availableMinutes],
            ] as const).map(([label, minutes]) => (
              <div className="min-w-0 rounded-lg border border-[var(--workbench-border)] px-3 py-2" key={label}>
                <dt className="text-xs font-medium text-[var(--workbench-muted)]">{t(label)}</dt>
                <dd className="text-base font-semibold tabular-nums text-[var(--workbench-text)]">{hours(minutes)}</dd>
              </div>
            ))}
          </dl>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-medium tabular-nums text-[var(--workbench-muted)]">
            {outlook.days.filter((day) => day.timeOffMinutes > 0).map((day) => (
              <li key={day.date}>
                {`${formatOutlookDate(day.date, locale)} ${t('calendarTimeOff.outlook.timeOff')} ${hours(day.timeOffMinutes)}`}
              </li>
            ))}
          </ul>
          {notice ? (
            <p className="text-xs font-medium text-[var(--workbench-muted)]">
              {t(notice === 'stale' ? 'calendarTimeOff.outlook.staleCalendar' : 'calendarTimeOff.outlook.noCalendar')}
            </p>
          ) : null}
        </>
      )}
    </section>
  )
}
