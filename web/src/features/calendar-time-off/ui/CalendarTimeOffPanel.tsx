import type {
  CalendarTimeOffConnection,
  CalendarTimeOffEntry,
  MyCalendarTimeOff,
} from '@mukuroji/contracts'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { SectionHeader } from '../../../shared/ui/WorkbenchPrimitives'
import type { CalendarTimeOffNotice } from '../mutations/useCalendarTimeOff'

/** Inputs of the calendar time-off settings section. */
export type CalendarTimeOffPanelProps = {
  /** The member's calendars and events, or `undefined` while loading. */
  data?: MyCalendarTimeOff
  /** Whether the data is loading for the first time. */
  isLoading: boolean
  /** Whether the data failed to load. */
  hasLoadError: boolean
  /** Key of the running operation, such as `refresh` or `exclude:<id>`. */
  busyOperation?: string
  /** Result of the last failed change. */
  notice?: CalendarTimeOffNotice
  /** Formats an event's span for display. */
  formatSpan: (entry: CalendarTimeOffEntry) => string
  /** Formats an ISO timestamp for display. */
  formatDateTime: (value: string) => string
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Reads the calendars now. */
  onRefresh: () => void
  /** Loads the data again after a load error. */
  onReload: () => void
  /** Excludes an event from time off, or counts it again. */
  onSetExcluded: (entry: CalendarTimeOffEntry, excluded: boolean) => void
  /** Opens the Google consent page. */
  onConnectGoogle: () => void
  /** Disconnects Google Calendar. */
  onDisconnectGoogle: () => void
}

/** Message of each notice. */
const NOTICE_KEYS: Record<CalendarTimeOffNotice, MessageKey> = {
  'operation-error': 'calendarTimeOff.operationError',
  conflict: 'calendarTimeOff.conflict',
  'too-soon': 'calendarTimeOff.refreshTooSoon',
}

/**
 * Builds the element ID of an event's title, which its exclusion button refers to.
 *
 * @param entry - Event read as time off.
 * @returns An ID safe to use in the document.
 */
function entryTitleId(entry: CalendarTimeOffEntry): string {
  return `calendar-time-off-entry-${encodeURIComponent(entry.id).replace(/%/gu, '_')}`
}

/**
 * Picks the hint shown under a calendar the member cannot act on, if any.
 *
 * @param connection - Calendar connection.
 * @returns The hint's message key, or `undefined` when the calendar needs no hint.
 */
function connectionHint(connection: CalendarTimeOffConnection): MessageKey | undefined {
  if (connection.mode === 'organization') {
    if (connection.status === 'not-connected') return 'calendarTimeOff.organizationHint'
    if (connection.status === 'needs-reauth') return 'calendarTimeOff.organizationNeedsReauth'
    return undefined
  }
  // Without OAuth settings the member can neither connect nor reconnect, only disconnect.
  return connection.status !== 'connected' && !connection.connectable
    ? 'calendarTimeOff.googleUnavailable'
    : undefined
}

/**
 * Renders one calendar with its state and, for Google Calendar, the connect actions.
 *
 * @param props - Connection, busy state, and actions.
 * @returns The calendar row.
 */
function ConnectionRow({
  connection,
  busy,
  connecting,
  formatDateTime,
  t,
  onConnectGoogle,
  onDisconnectGoogle,
}: {
  /** Calendar connection. */
  connection: CalendarTimeOffConnection
  /** Whether any operation is running. */
  busy: boolean
  /** Whether the browser is leaving for the Google consent page. */
  connecting: boolean
  /** Formats an ISO timestamp for display. */
  formatDateTime: (value: string) => string
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Opens the Google consent page. */
  onConnectGoogle: () => void
  /** Disconnects Google Calendar. */
  onDisconnectGoogle: () => void
}) {
  const hint = connectionHint(connection)
  const memberConnected = connection.mode === 'member' && connection.status !== 'not-connected'
  const canConnect = connection.mode === 'member' && connection.connectable === true && connection.status !== 'connected'
  const problem = connection.status === 'needs-reauth' || connection.status === 'failed'
  return (
    <li
      className="grid min-w-0 gap-2 rounded-lg border border-[var(--workbench-border)] px-4 py-3"
      data-testid={`calendar-time-off-connection-${connection.source}`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <span className="min-w-0">
          <strong className="block text-sm font-semibold text-[var(--workbench-text)]">
            {t(`calendarTimeOff.source.${connection.source}`)}
          </strong>
          <span className="text-xs font-medium text-[var(--workbench-muted)]">
            {t(`calendarTimeOff.mode.${connection.mode}`)}
          </span>
        </span>
        <span
          className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
            problem
              ? 'border-[var(--workbench-danger)] text-[var(--workbench-danger)]'
              : 'border-[var(--workbench-border)] text-[var(--workbench-text)]'
          }`}
        >
          {t(`calendarTimeOff.status.${connection.status}`)}
        </span>
      </div>
      {connection.accountName || connection.readAt ? (
        <dl className="grid gap-1 text-xs font-medium text-[var(--workbench-muted)] sm:grid-cols-[auto_1fr] sm:gap-x-3">
          {connection.accountName ? (
            <>
              <dt>{t('calendarTimeOff.accountLabel')}</dt>
              <dd className="min-w-0 break-all text-[var(--workbench-text)]">{connection.accountName}</dd>
            </>
          ) : null}
          {connection.readAt ? (
            <>
              <dt>{t('calendarTimeOff.readAtLabel')}</dt>
              <dd className="text-[var(--workbench-text)]">{formatDateTime(connection.readAt)}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {hint ? (
        <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]">{t(hint)}</p>
      ) : null}
      {canConnect || memberConnected ? (
        <div className="flex flex-wrap gap-2">
          {canConnect ? (
            <button
              className="workbench-button-primary min-h-10 px-4"
              disabled={busy}
              onClick={onConnectGoogle}
              type="button"
            >
              {connecting
                ? t('calendarTimeOff.connecting')
                : t(connection.status === 'not-connected' ? 'calendarTimeOff.connectGoogle' : 'calendarTimeOff.reconnectGoogle')}
            </button>
          ) : null}
          {memberConnected ? (
            <button
              className="workbench-button-secondary min-h-10 px-4"
              disabled={busy}
              onClick={onDisconnectGoogle}
              type="button"
            >
              {t('calendarTimeOff.disconnectGoogle')}
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

/**
 * Renders the calendar time-off settings: each calendar's connection, a manual read, and the
 * events read as time off with their exclusion switch.
 *
 * @param props - Data, state, formatters, and actions.
 * @returns The settings section.
 */
export function CalendarTimeOffPanel({
  data,
  isLoading,
  hasLoadError,
  busyOperation,
  notice,
  formatSpan,
  formatDateTime,
  t,
  onRefresh,
  onReload,
  onSetExcluded,
  onConnectGoogle,
  onDisconnectGoogle,
}: CalendarTimeOffPanelProps) {
  const busy = busyOperation !== undefined
  return (
    <section className="workbench-panel overflow-hidden" data-testid="calendar-time-off-panel">
      <SectionHeader title={t('calendarTimeOff.title')} />
      <p className="px-5 pb-4 text-sm font-medium leading-6 text-[var(--workbench-muted)]">
        {t('calendarTimeOff.description')}
      </p>
      <div className="divide-y divide-[var(--workbench-border)] border-t border-[var(--workbench-border)]">
        {notice ? (
          <p
            className={`px-5 py-3 text-sm font-semibold ${
              notice === 'operation-error' ? 'text-[var(--workbench-danger)]' : 'text-[var(--workbench-text)]'
            }`}
            role={notice === 'operation-error' ? 'alert' : 'status'}
          >
            {t(NOTICE_KEYS[notice])}
          </p>
        ) : null}

        {hasLoadError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4" role="alert">
            <span className="text-sm font-semibold text-[var(--workbench-danger)]">{t('calendarTimeOff.loadError')}</span>
            <button className="workbench-button-secondary min-h-10 px-4" onClick={onReload} type="button">
              {t('calendarTimeOff.retry')}
            </button>
          </div>
        ) : isLoading || !data ? (
          <p className="px-5 py-4 text-sm font-medium text-[var(--workbench-muted)]">{t('calendarTimeOff.loading')}</p>
        ) : (
          <>
            <div className="grid gap-3 px-5 py-5" data-testid="calendar-time-off-connections">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                <span className="min-w-0">
                  <h3 className="text-sm font-semibold text-[var(--workbench-text)]">
                    {t('calendarTimeOff.connections.title')}
                  </h3>
                  <p className="mt-1 text-xs font-medium text-[var(--workbench-muted)]">
                    {t('calendarTimeOff.refreshNote')}
                  </p>
                </span>
                <button
                  className="workbench-button-secondary min-h-10 px-4"
                  disabled={busy}
                  onClick={onRefresh}
                  type="button"
                >
                  {busyOperation === 'refresh' ? t('calendarTimeOff.refreshing') : t('calendarTimeOff.refresh')}
                </button>
              </div>
              <ul className="grid gap-2">
                {data.connections.map((connection) => (
                  <ConnectionRow
                    busy={busy}
                    connecting={busyOperation === `connect:${connection.source}`}
                    connection={connection}
                    formatDateTime={formatDateTime}
                    key={connection.source}
                    onConnectGoogle={onConnectGoogle}
                    onDisconnectGoogle={onDisconnectGoogle}
                    t={t}
                  />
                ))}
              </ul>
            </div>

            <div className="grid gap-3 px-5 py-5" data-testid="calendar-time-off-entries">
              <div className="min-w-0 max-w-[640px]">
                <h3 className="text-sm font-semibold text-[var(--workbench-text)]">{t('calendarTimeOff.entries.title')}</h3>
                <p className="mt-1 text-sm font-medium leading-6 text-[var(--workbench-muted)]">
                  {t('calendarTimeOff.entries.description')}
                </p>
              </div>
              {data.entries.length === 0 ? (
                <p className="text-sm font-medium text-[var(--workbench-muted)]">{t('calendarTimeOff.entries.empty')}</p>
              ) : (
                <ul className="grid gap-2">
                  {data.entries.map((entry) => (
                    <li
                      className={`flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-border)] px-4 py-3 ${
                        entry.excluded ? 'bg-[var(--workbench-surface-muted)]' : ''
                      }`}
                      data-testid="calendar-time-off-entry"
                      key={entry.id}
                    >
                      <span className="min-w-0">
                        <strong
                          id={entryTitleId(entry)}
                          className={`block break-words text-sm font-semibold ${
                            entry.excluded ? 'text-[var(--workbench-muted)] line-through' : 'text-[var(--workbench-text)]'
                          }`}
                        >
                          {entry.title}
                        </strong>
                        <span className="text-xs font-medium text-[var(--workbench-muted)]">
                          {[
                            formatSpan(entry),
                            t(`calendarTimeOff.source.${entry.source}`),
                            t(`calendarTimeOff.detectedBy.${entry.detectedBy}`),
                            ...(entry.excluded ? [t('calendarTimeOff.entries.excluded')] : []),
                          ].join(' · ')}
                        </span>
                      </span>
                      <button
                        aria-describedby={entryTitleId(entry)}
                        className="workbench-button-secondary min-h-10 px-4"
                        disabled={busy}
                        onClick={() => onSetExcluded(entry, !entry.excluded)}
                        type="button"
                      >
                        {t(entry.excluded ? 'calendarTimeOff.include' : 'calendarTimeOff.exclude')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  )
}
