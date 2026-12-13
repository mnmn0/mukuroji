import { afterEach, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  beginGoogleCalendarConnection,
  CalendarTimeOffApiError,
  completeGoogleCalendarConnection,
  disconnectGoogleCalendar,
  getAvailabilityOutlook,
  getMyCalendarTimeOff,
  refreshMyCalendarTimeOff,
  setCalendarTimeOffExclusion,
} from '../src/features/calendar-time-off/api/calendarTimeOff'
import { availabilityOutlookFixture, myCalendarTimeOffFixture } from '../src/features/calendar-time-off/fixtures'
import { formatCalendarTimeOffSpan, formatHours } from '../src/features/calendar-time-off/model/calendarTimeOffDisplay'
import {
  forgetGoogleCalendarCallback,
  readGoogleCalendarCallbackFragment,
  takeGoogleCalendarCallback,
} from '../src/features/calendar-time-off/mutations/completeGoogleCalendarConnection'
import { AvailabilityOutlookField } from '../src/features/calendar-time-off/ui/AvailabilityOutlookField'
import {
  CalendarTimeOffPanel,
  type CalendarTimeOffPanelProps,
} from '../src/features/calendar-time-off/ui/CalendarTimeOffPanel'
import { createTranslator } from '../src/shared/i18n/i18n'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

/**
 * Builds panel props with every callback stubbed.
 *
 * @param overrides - Props to replace.
 * @returns Complete panel props.
 */
function panelProps(overrides: Partial<CalendarTimeOffPanelProps> = {}): CalendarTimeOffPanelProps {
  /** Callback that ignores its call. */
  const noop = () => undefined
  return {
    data: myCalendarTimeOffFixture,
    isLoading: false,
    hasLoadError: false,
    formatSpan: (entry) => entry.id,
    formatDateTime: (value) => value.slice(0, 10),
    t: createTranslator('ja'),
    onRefresh: noop,
    onReload: noop,
    onSetExcluded: noop,
    onConnectGoogle: noop,
    onDisconnectGoogle: noop,
    ...overrides,
  }
}

test('lists the calendars and the events read as time off with their exclusion switch', () => {
  const html = renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps()} />)

  expect(html).toContain('Outlook')
  expect(html).toContain('管理者が組織で接続します')
  expect(html).toContain('hanako@gmail.example')
  expect(html).toContain('接続を外す')
  expect(html).toContain('今すぐ読み取る')
  expect(html).toContain('夏季休暇')
  expect(html).toContain('休暇ではない')
  expect(html).toContain('休暇に戻す')
  expect(html).toContain('除外中')
})

test('offers to connect Google only where the Workspace allows it', () => {
  const connectable = renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({
    data: {
      connections: [
        { source: 'outlook-calendar', mode: 'organization', status: 'not-connected' },
        { source: 'google-calendar', mode: 'member', status: 'not-connected', connectable: true },
      ],
      entries: [],
      revision: 0,
    },
  })} />)
  expect(connectable).toContain('接続する')
  expect(connectable).toContain('組織で接続されていないため')
  expect(connectable).toContain('読み取った休暇の予定はありません。')
  expect(connectable).not.toContain('接続を外す')

  const unavailable = renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({
    data: {
      connections: [{ source: 'google-calendar', mode: 'member', status: 'not-connected' }],
      entries: [],
      revision: 0,
    },
  })} />)
  expect(unavailable).toContain('Google カレンダーを接続できません')
  expect(unavailable).not.toContain('>接続する<')

  const reauth = renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({
    data: {
      connections: [{ source: 'google-calendar', mode: 'member', status: 'needs-reauth', connectable: true }],
      entries: [],
      revision: 0,
    },
  })} />)
  expect(reauth).toContain('接続し直す')
  expect(reauth).toContain('接続を外す')

  const reauthUnavailable = renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({
    data: {
      connections: [{ source: 'google-calendar', mode: 'member', status: 'needs-reauth' }],
      entries: [],
      revision: 0,
    },
  })} />)
  expect(reauthUnavailable).toContain('Google カレンダーを接続できません')
  expect(reauthUnavailable).not.toContain('接続し直す')
  expect(reauthUnavailable).toContain('接続を外す')
})

test('shows the notice of a failed change and the load states', () => {
  expect(renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({ notice: 'too-soon' })} />))
    .toContain('1 分以内に読み取ったばかりです')
  expect(renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({ notice: 'conflict' })} />))
    .toContain('最新の内容を読み込みました')
  expect(renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({ data: undefined, hasLoadError: true })} />))
    .toContain('再読み込み')
  expect(renderToStaticMarkup(<CalendarTimeOffPanel {...panelProps({ data: undefined, isLoading: true })} />))
    .toContain('読み込んでいます')
})

test('formats all-day and timed spans without moving dates across time zones', () => {
  expect(formatCalendarTimeOffSpan({ kind: 'all-day', fromDate: '2026-12-08', toDate: '2026-12-08' }, 'en', 'All day'))
    .toBe('Dec 8, 2026 All day')
  expect(formatCalendarTimeOffSpan({ kind: 'all-day', fromDate: '2026-12-08', toDate: '2026-12-09' }, 'en', 'All day'))
    .toContain('8')
  const timed = formatCalendarTimeOffSpan(
    { kind: 'timed', startAt: '2026-12-10T04:00:00.000Z', endAt: '2026-12-10T09:00:00.000Z' },
    'en',
    'All day',
    'Asia/Tokyo',
  )
  expect(timed).toContain('1:00')
  expect(timed).toContain('6:00')
  expect(formatHours(450, 'ja')).toBe('7.5')
})

test('renders the availability outlook read-only with the days off', () => {
  const html = renderToStaticMarkup(
    <AvailabilityOutlookField
      hasLoadError={false}
      locale="ja"
      onReload={() => undefined}
      outlook={availabilityOutlookFixture}
      t={createTranslator('ja')}
    />,
  )
  expect(html).toContain('来週の稼働の見通し')
  expect(html).toContain('40 時間')
  expect(html).toContain('20 時間')
  expect(html).toContain('4 時間')
  expect(html).not.toContain('<input')
  expect(html).not.toContain('カレンダーが接続されていない')
  expect(html).not.toContain('読み取れていないカレンダー')
})

test('tells apart a calendar that could not be read from no calendar in the outlook', () => {
  /** Connection status of one calendar in the outlook. */
  type Status = 'connected' | 'not-connected' | 'needs-reauth' | 'failed'
  const unread: ReadonlyArray<readonly Status[]> = [['needs-reauth', 'not-connected'], ['connected', 'failed']]
  /**
   * Renders the outlook with calendars in the given statuses.
   *
   * @param statuses - Status of the Outlook and Google calendars, in that order.
   * @returns The rendered markup.
   */
  const render = (statuses: readonly Status[]) => renderToStaticMarkup(
    <AvailabilityOutlookField
      hasLoadError={false}
      locale="ja"
      onReload={() => undefined}
      outlook={{
        ...availabilityOutlookFixture,
        connections: [
          { source: 'outlook-calendar', mode: 'organization', status: statuses[0] ?? 'not-connected' },
          { source: 'google-calendar', mode: 'member', status: statuses[1] ?? 'not-connected' },
        ],
      }}
      t={createTranslator('ja')}
    />,
  )
  expect(render(['not-connected', 'not-connected'])).toContain('カレンダーが接続されていないため')
  for (const statuses of unread) {
    const html = render(statuses)
    expect(html).toContain('読み取れていないカレンダーがあるため')
    expect(html).not.toContain('カレンダーが接続されていないため')
  }
})

test('reads the callback fragment once and rejects malformed ones', () => {
  expect(readGoogleCalendarCallbackFragment('#state=s&code=c')).toEqual({ state: 's', code: 'c' })
  expect(readGoogleCalendarCallbackFragment('#state=s&cancelled=true')).toEqual({ state: 's' })
  expect(readGoogleCalendarCallbackFragment('#error=invalid-callback')).toBeUndefined()
  expect(readGoogleCalendarCallbackFragment('#state=s&state=t&code=c')).toBeUndefined()
  expect(readGoogleCalendarCallbackFragment('#state=s&code=c&code=d')).toBeUndefined()
  expect(readGoogleCalendarCallbackFragment('#state=s&cancelled=true&code=c')).toBeUndefined()
  expect(readGoogleCalendarCallbackFragment('')).toBeUndefined()
})

test('keeps the callback for a remount after the fragment was removed until it is finished', () => {
  const callback = takeGoogleCalendarCallback('#state=s&code=c')
  expect(callback).toEqual({ state: 's', code: 'c' })
  expect(takeGoogleCalendarCallback('')).toBe(callback)

  expect(takeGoogleCalendarCallback('#error=invalid-callback')).toBeUndefined()
  expect(takeGoogleCalendarCallback('')).toBeUndefined()

  const next = takeGoogleCalendarCallback('#state=t&cancelled=true')
  // A second read of the same fragment, as in a StrictMode double render, keeps the callback.
  expect(takeGoogleCalendarCallback('#state=t&cancelled=true')).toBe(next)
  // Finishing an older callback keeps the newer one.
  forgetGoogleCalendarCallback({ state: 's', code: 'c' })
  expect(takeGoogleCalendarCallback('')).toBe(next)
  forgetGoogleCalendarCallback({ state: 't' })
  expect(takeGoogleCalendarCallback('')).toBeUndefined()
})

test('sends the calendar time-off requests and validates their responses', async () => {
  const requests: string[] = []
  /** Fake fetch answering each calendar time-off route. */
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    requests.push(`${init?.method ?? 'GET'} ${url}${typeof init?.body === 'string' ? ` ${init.body}` : ''}`)
    if (url.endsWith('/google/authorization')) {
      return new Response(JSON.stringify({ authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' }), { status: 200 })
    }
    if (url.includes('/availability-outlook')) return new Response(JSON.stringify(availabilityOutlookFixture), { status: 200 })
    return new Response(JSON.stringify(myCalendarTimeOffFixture), { status: 200 })
  }
  globalThis.fetch = Object.assign(fakeFetch, { preconnect: originalFetch.preconnect })

  expect(await getMyCalendarTimeOff('token')).toEqual(myCalendarTimeOffFixture)
  await refreshMyCalendarTimeOff('token')
  await setCalendarTimeOffExclusion('token', 'google-calendar:evt/2', { excluded: true, expectedRevision: 4 })
  expect(await beginGoogleCalendarConnection('token')).toBe('https://accounts.google.com/o/oauth2/v2/auth?x=1')
  await completeGoogleCalendarConnection('token', { state: 's', code: 'c' })
  await disconnectGoogleCalendar('token')
  expect(await getAvailabilityOutlook('token', '2026-12-07')).toEqual(availabilityOutlookFixture)
  expect(requests).toEqual([
    'GET /api/me/calendar-time-off',
    'POST /api/me/calendar-time-off/refresh',
    'PATCH /api/me/calendar-time-off/entries/google-calendar%3Aevt%2F2 {"excluded":true,"expectedRevision":4}',
    'POST /api/me/calendar-time-off/google/authorization',
    'POST /api/me/calendar-time-off/google/connection {"state":"s","code":"c"}',
    'DELETE /api/me/calendar-time-off/google/connection',
    'GET /api/me/availability-outlook?weekStart=2026-12-07',
  ])
})

test('rejects an unexpected consent page and reports server errors with their code', async () => {
  globalThis.fetch = Object.assign(
    async () => new Response(JSON.stringify({ authorizationUrl: 'https://evil.example/auth' }), { status: 200 }),
    { preconnect: originalFetch.preconnect },
  )
  expect(beginGoogleCalendarConnection('token')).rejects.toMatchObject({ status: 502 })

  globalThis.fetch = Object.assign(
    async () => new Response(JSON.stringify({ code: 'CalendarTimeOffRefreshTooSoon', message: 'wait' }), { status: 429 }),
    { preconnect: originalFetch.preconnect },
  )
  const failure = await refreshMyCalendarTimeOff('token').catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(CalendarTimeOffApiError)
  expect(failure).toMatchObject({ status: 429, code: 'CalendarTimeOffRefreshTooSoon' })
})
