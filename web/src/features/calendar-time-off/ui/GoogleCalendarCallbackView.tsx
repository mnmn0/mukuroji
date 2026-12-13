import { Link } from 'react-router'
import type { MessageKey } from '../../../shared/i18n/i18n'

/** Inputs of the Google Calendar callback view. */
export type GoogleCalendarCallbackViewProps = {
  /** Whether the connection could not be completed. */
  failed: boolean
  /** Settings path the failure view links back to. */
  settingsPath: string
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Shows the progress or failure of completing a Google Calendar connection.
 *
 * @param props - Failure state, settings path, and messages.
 * @returns The progress message, or the failure with a link back to settings.
 */
export function GoogleCalendarCallbackView({ failed, settingsPath, t }: GoogleCalendarCallbackViewProps) {
  return (
    <div className="grid gap-5 px-[clamp(20px,3vw,34px)] py-5">
      {failed ? (
        <div className="grid max-w-xl gap-3" role="alert">
          <p className="text-base font-semibold text-[var(--workbench-text)]">
            {t('calendarTimeOff.callback.failed')}
          </p>
          <Link
            className="justify-self-start text-sm font-semibold text-[var(--workbench-primary-text)] underline"
            replace
            to={settingsPath}
          >
            {t('calendarTimeOff.callback.back')}
          </Link>
        </div>
      ) : (
        <p aria-live="polite" className="text-sm text-[var(--workbench-muted)]" role="status">
          {t('calendarTimeOff.callback.completing')}
        </p>
      )}
    </div>
  )
}
