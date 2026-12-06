import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEFAULT_WORK_ITEM_TYPE, type TimeEntryCandidate } from '@mukuroji/contracts'
import {
  createIndirectTimeEntry,
  deleteTimeEntry,
  listTimeEntries,
  transitionTimeEntry,
  transitionTimesheet,
  updateIndirectTimeEntry,
  updateTimeEntry,
} from '../src/features/time-tracking/api/timeEntries'
import { getMyTimeEntryCandidates } from '../src/features/time-tracking/api/timeEntryCandidates'
import { TimeTrackingApiError } from '../src/features/time-tracking/api/timeTrackingRequest'
import { readTimeEntryHistory } from '../src/features/time-tracking/api/timeTrackingValidation'
import { getActiveTimer, stopTimer } from '../src/features/time-tracking/api/timers'
import { getTeamTimesheet } from '../src/features/time-tracking/api/teamTimesheet'
import {
  createTimeEntryFixture,
  timeTrackingFixtureEntries,
  timeTrackingFixtureMemberNames,
  timeTrackingFixtureNow,
  timeTrackingFixtureTeamEntries,
  timeTrackingFixtureTeamTimesheet,
  timeTrackingFixtureTimer,
  timeTrackingFixtureWeekStart,
  timeTrackingFixtureWorkItems,
} from '../src/features/time-tracking/fixtures'
import { groupTimeEntriesByMember, isTimerOverlong } from '../src/features/time-tracking/model/timeEntryLifecycle'
import { confirmTimeEntryCandidates } from '../src/features/time-tracking/mutations/useConfirmTimeEntryCandidates'
import {
  countLocalDaysBetween,
  createWeekPeriod,
  formatElapsed,
  formatMinutes,
  createTrailingPeriod,
  parseHoursInput,
  readIndirectMinutes,
  readLocalNoon,
  resolveLocalInstant,
  resolveWeekStart,
  shiftLocalDate,
  shiftWeek,
  toInstantFromLocal,
  toLocalDateKey,
} from '../src/features/time-tracking/model/timePeriod'
import { classifyTimeTrackingFailure, shouldRetainTimeTrackingMutation } from '../src/features/time-tracking/model/timeTrackingFailure'
import { selectIndirectTimeEntryTargets, selectTimeEntryWorkItemChoices } from '../src/features/time-tracking/model/timeEntryWorkItemOptions'
import { TimeApprovalQueue } from '../src/features/time-tracking/ui/TimeApprovalQueue'
import { TimeEntryForm } from '../src/features/time-tracking/ui/TimeEntryForm'
import { WorkItemTimePanel } from '../src/features/time-tracking/ui/WorkItemTimePanel'
import {
  createTimeTrackingFormatters,
  describeTimeEntrySubject,
  formatTimeEntryRange,
} from '../src/features/time-tracking/ui/timeTrackingText'
import { createTranslator } from '../src/shared/i18n/i18n'
import { createTeamTimeTrackingPath } from '../src/shared/routing/paths'

const originalFetch = globalThis.fetch
// The local-date assertions below are written for Japan time. The zone is set in `beforeAll`
// rather than at module scope because Bun may evaluate every test file before running any test,
// and a module-scope TZ change would then leak into other files' timezone-sensitive tests.
const originalTimeZone = process.env.TZ
// Bun 1.3 keeps the last zone, and ignores later TZ changes, after `delete process.env.TZ`;
// restore an explicit zone name instead so later files can still switch zones.
const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const t = createTranslator('en')
let formatters: ReturnType<typeof createTimeTrackingFormatters>
let week: ReturnType<typeof createWeekPeriod>
const workItemTitles = Object.fromEntries(timeTrackingFixtureWorkItems.map((item) => [item.id, item.title]))
const noop = async () => undefined

beforeAll(() => {
  process.env.TZ = 'Asia/Tokyo'
  formatters = createTimeTrackingFormatters('en')
  week = createWeekPeriod(timeTrackingFixtureWeekStart)
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

afterAll(() => {
  process.env.TZ = originalTimeZone ?? systemTimeZone
})

/** One request seen by the fetch mock. */
type RecordedRequest = {
  /** Request URL as passed to fetch. */
  url: string
  /** HTTP method, `GET` when omitted. */
  method: string
  /** Request headers. */
  headers: Headers
  /** Parsed JSON body, or undefined when the body is not a string. */
  body: unknown
}

/**
 * Replaces fetch with one that answers every request with the same JSON body.
 *
 * @param body - Response body.
 * @param status - HTTP status.
 * @returns Requests seen by the mock.
 */
function respondWith(body: unknown, status = 200): RecordedRequest[] {
  const requests: RecordedRequest[] = []
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }, { preconnect: originalFetch.preconnect })
  return requests
}

describe('time tracking periods', () => {
  test('builds a Monday-based local week and its instant range', () => {
    expect(resolveWeekStart('2026-11-12')).toBe('2026-11-09')
    expect(resolveWeekStart('2026-11-15')).toBe('2026-11-09')
    expect(resolveWeekStart('not-a-date', timeTrackingFixtureNow)).toBe('2026-11-09')
    // A notification link carries an instant; Monday 08:00 JST is still Sunday in UTC.
    expect(resolveWeekStart('2026-11-08T23:00:00.000Z')).toBe('2026-11-09')
    expect(shiftWeek('2026-11-09', -1)).toBe('2026-11-02')
    expect(week.days).toEqual(['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15'])
    expect(week.from).toBe('2026-11-08T15:00:00.000Z')
    expect(week.to).toBe('2026-11-15T15:00:00.000Z')
  })

  test('starts weeks on the Workspace week start day', () => {
    // 2026-11-12 is a Thursday.
    expect(resolveWeekStart('2026-11-12', undefined, 0)).toBe('2026-11-08')
    expect(resolveWeekStart('2026-11-08', undefined, 0)).toBe('2026-11-08')
    expect(resolveWeekStart('2026-11-12', undefined, 6)).toBe('2026-11-07')
    expect(resolveWeekStart('2026-11-12', undefined, 4)).toBe('2026-11-12')
    expect(resolveWeekStart('2026-11-11', undefined, 4)).toBe('2026-11-05')
    expect(shiftWeek('2026-11-08', 1, 0)).toBe('2026-11-15')
    const sundayWeek = createWeekPeriod('2026-11-12', 0)
    expect(sundayWeek.days).toEqual(['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14'])
    expect(sundayWeek.from).toBe('2026-11-07T15:00:00.000Z')
    expect(sundayWeek.to).toBe('2026-11-14T15:00:00.000Z')
  })

  test('converts local inputs and formats durations', () => {
    expect(toInstantFromLocal('2026-11-10', '09:30')).toBe('2026-11-10T00:30:00.000Z')
    expect(toInstantFromLocal('2026-02-30', '09:30')).toBeUndefined()
    process.env.TZ = 'America/New_York'
    try {
      expect(toInstantFromLocal('2026-03-08', '02:15')).toBeUndefined()
      expect(toInstantFromLocal('2026-03-08', '03:15')).toBe('2026-03-08T07:15:00.000Z')
      expect(toInstantFromLocal('2026-11-01', '01:30')).toBeDefined()
    } finally {
      process.env.TZ = 'Asia/Tokyo'
    }
    expect(toInstantFromLocal('2026-11-10', '24:00')).toBeUndefined()
    expect(toLocalDateKey('2026-11-09T15:30:00.000Z')).toBe('2026-11-10')
    expect(formatMinutes(90)).toBe('1:30')
    expect(formatMinutes(-5)).toBe('-0:05')
    expect(formatElapsed(3_723_000)).toBe('1:02:03')
    expect(parseHoursInput('1.5')).toBe(90)
    expect(parseHoursInput('2:15')).toBe(135)
    expect(parseHoursInput('-1')).toBeUndefined()
    expect(shiftLocalDate('2026-11-30', 1)).toBe('2026-12-01')
    expect(countLocalDaysBetween('2026-11-09', '2026-11-16')).toBe(7)
    expect(countLocalDaysBetween('2026-11-10', '2026-11-09')).toBe(-1)
    // The Work Item panel's window is rebuilt from the local date, ending at the next midnight.
    expect(createTrailingPeriod(1, readLocalNoon('2026-11-11'))).toEqual({ from: '2026-11-10T15:00:00.000Z', to: '2026-11-11T15:00:00.000Z' })
    // A timer entry's seconds survive an edit that leaves the fields alone.
    expect(resolveLocalInstant('2026-11-10T00:00:10.500Z', '2026-11-10', '09:00')).toBe('2026-11-10T00:00:10.500Z')
    expect(resolveLocalInstant('2026-11-10T00:00:10.500Z', '2026-11-10', '09:05')).toBe('2026-11-10T00:05:00.000Z')
    expect(resolveLocalInstant(undefined, '2026-11-10', '09:00')).toBe('2026-11-10T00:00:00.000Z')
    expect(createTeamTimeTrackingPath('core team', 'approvals', '2026-11-09')).toBe('/teams/core%20team/timesheet?view=approvals&week=2026-11-09')
  })
})

describe('time tracking model', () => {
  test('names indirect work by its work category, without a time range', () => {
    const meeting = createTimeEntryFixture({ id: 'meeting', workItemId: undefined, category: 'meeting', durationOnly: true, startAt: '2026-11-09T15:00:00.000Z', endAt: '2026-11-09T17:00:00.000Z', durationMinutes: 120 })
    expect(describeTimeEntrySubject(createTranslator('ja'), meeting, {})).toBe('間接作業・会議')
    expect(describeTimeEntrySubject(t, meeting, {})).toBe('Indirect: Meeting')
    expect(formatTimeEntryRange(formatters, meeting)).toBe('')
  })

  test('reads indirect hours as whole minutes within one day', () => {
    expect(readIndirectMinutes('1.5')).toBe(90)
    expect(readIndirectMinutes('0:15')).toBe(15)
    expect(readIndirectMinutes('24')).toBe(1440)
    for (const invalid of ['', '0', '-1', '24.5', 'abc']) expect(readIndirectMinutes(invalid)).toBeUndefined()
  })

  test('offers indirect work only on writable Projects, and without one only with the Team scope', () => {
    const projects = [{ id: 'refero', name: 'Refero' }, { id: 'atlas', name: 'Atlas' }]
    expect(selectIndirectTimeEntryTargets(projects, 'core-team', {
      writableProjectScopes: [{ teamId: 'core-team', projectId: 'refero' }, { teamId: 'other-team', projectId: 'atlas' }],
      writableTeamIds: [],
    })).toEqual({ projects: [{ id: 'refero', name: 'Refero' }], allowNoProject: false })
    expect(selectIndirectTimeEntryTargets(projects, 'core-team', { writableProjectScopes: [], writableTeamIds: ['core-team'] }))
      .toEqual({ projects: [], allowNoProject: true })
  })

  test('groups submitted entries by member for approval', () => {
    const groups = groupTimeEntriesByMember(timeTrackingFixtureTeamEntries, 'submitted')
    expect(groups.map((group) => [group.userId, group.entries.map((entry) => entry.id), group.totalMinutes])).toEqual([
      ['aoi@example.com', ['entry-submitted'], 60],
      ['ren@example.com', ['entry-ren-submitted'], 180],
    ])
  })

  test('flags timers that are too long to record', () => {
    expect(isTimerOverlong('2026-11-01T00:00:00.000Z', timeTrackingFixtureNow)).toBe(true)
    expect(isTimerOverlong(timeTrackingFixtureTimer.startedAt, timeTrackingFixtureNow)).toBe(false)
  })

  test('keeps the idempotency key only for failures that may have been applied', () => {
    expect(classifyTimeTrackingFailure(new TimeTrackingApiError(0, 'offline', 'NetworkUnavailable'))).toBe('offline')
    expect(classifyTimeTrackingFailure(new TimeTrackingApiError(409, 'conflict', 'TimeEntryRevisionConflict'))).toBe('conflict')
    expect(classifyTimeTrackingFailure(new TimeTrackingApiError(409, 'overlap', 'TimeBudgetPeriodOverlap'))).toBe('budgetPeriodOverlap')
    expect(classifyTimeTrackingFailure(new TimeTrackingApiError(409, 'limit', 'TimeBudgetPeriodLimit'))).toBe('budgetPeriodLimit')
    expect(classifyTimeTrackingFailure(new TimeTrackingApiError(409, 'closed', 'TimePeriodClosed'))).toBe('closed')
    expect(classifyTimeTrackingFailure(new TimeTrackingApiError(403, 'denied'))).toBe('forbidden')
    expect(shouldRetainTimeTrackingMutation(new TimeTrackingApiError(0, 'offline'))).toBe(true)
    expect(shouldRetainTimeTrackingMutation(new TimeTrackingApiError(503, 'unavailable'))).toBe(true)
    expect(shouldRetainTimeTrackingMutation(new TimeTrackingApiError(409, 'busy', 'TimeTrackingMutationInProgress'))).toBe(true)
    expect(shouldRetainTimeTrackingMutation(new TimeTrackingApiError(409, 'conflict', 'TimeEntryRevisionConflict'))).toBe(false)
    expect(shouldRetainTimeTrackingMutation(new TimeTrackingApiError(400, 'invalid'))).toBe(false)
  })
})

describe('time tracking API', () => {
  const context = { idempotencyKey: 'key-1', correlationId: 'key-1' }

  test('lists entries for a period and validates them', async () => {
    const requests = respondWith({ entries: timeTrackingFixtureEntries })
    const { entries, complete } = await listTimeEntries('token', 'core team', { from: week.from, to: week.to, userId: 'aoi@example.com' })
    expect(entries).toHaveLength(4)
    expect(complete).toBe(true)
    const url = new URL(requests[0]?.url ?? '', 'http://localhost')
    expect(url.pathname).toBe('/api/teams/core%20team/time-entries')
    expect(url.searchParams.get('userId')).toBe('aoi@example.com')
    expect(url.searchParams.get('from')).toBe(week.from)
    expect(requests[0]?.headers.get('Authorization')).toBe('Bearer token')
    respondWith({ entries: [{ id: 'broken' }] })
    await expect(listTimeEntries('token', 'core-team', week)).rejects.toMatchObject({ status: 502 })
  })

  test('reads every page of a busy period and flags a list it cannot finish', async () => {
    const minute = 60_000
    const start = Date.parse(week.from)
    const createEntry = (index: number) => createTimeEntryFixture({
      id: `entry-${String(index).padStart(4, '0')}`,
      startAt: new Date(start + index * minute).toISOString(),
      endAt: new Date(start + (index + 1) * minute).toISOString(),
      durationMinutes: 1,
    })
    const all = Array.from({ length: 700 }, (_, index) => createEntry(index))
    const froms: string[] = []
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
      const from = new URL(String(input), 'http://localhost').searchParams.get('from') ?? ''
      froms.push(from)
      // Like the server: entries overlapping the range, earliest start first, at most 500.
      const page = all.filter((entry) => Date.parse(entry.endAt) > Date.parse(from)).slice(0, 500)
      return Response.json({ entries: page })
    }, { preconnect: originalFetch.preconnect })
    const result = await listTimeEntries('token', 'core-team', week)
    expect(result.complete).toBe(true)
    expect(result.entries.map((entry) => entry.id)).toEqual(all.map((entry) => entry.id))
    expect(froms).toEqual([week.from, all[499]?.startAt])

    // 500 entries overlap one instant, so the next page cannot move forward.
    const stuck = Array.from({ length: 500 }, (_, index) => createTimeEntryFixture({ id: `stuck-${index}`, startAt: week.from, endAt: week.to }))
    respondWith({ entries: stuck })
    const partial = await listTimeEntries('token', 'core-team', week)
    expect(partial.complete).toBe(false)
    expect(partial.entries).toHaveLength(500)
  })

  test('sends the expected revision and idempotency key when editing and submitting', async () => {
    const entry = timeTrackingFixtureEntries[1] ?? createTimeEntryFixture({ id: 'missing' })
    let requests = respondWith({ entry: { ...entry, revision: 4, status: 'draft' } })
    await updateTimeEntry('token', entry, {
      workItemId: 'pricing',
      startAt: entry.startAt,
      endAt: entry.endAt,
      description: '  ',
      billable: true,
    }, context)
    expect(requests[0]?.method).toBe('PATCH')
    expect(requests[0]?.headers.get('Idempotency-Key')).toBe('key-1')
    expect(requests[0]?.body).toMatchObject({ expectedRevision: 3, description: null, billable: true })
    requests = respondWith({ entry: { ...entry, revision: 5, status: 'submitted' } })
    const submitted = await transitionTimeEntry('token', { ...entry, revision: 4 }, 'submit', context)
    expect(submitted.status).toBe('submitted')
    expect(requests[0]?.url).toEndWith('/time-entries/entry-rejected/submit')
    expect(requests[0]?.body).toEqual({ expectedRevision: 4 })
  })

  test('records indirect work as a date and minutes, keeps it so on edit, and deletes a draft', async () => {
    const meeting = createTimeEntryFixture({ id: 'meeting', workItemId: undefined, category: 'meeting', durationOnly: true, durationMinutes: 90 })
    let requests = respondWith({ entry: meeting })
    const input = { category: 'meeting' as const, date: '2026-11-10', minutes: 90, timeZone: 'Asia/Tokyo', description: ' Weekly sync ', billable: false }
    const { entry: created } = await createIndirectTimeEntry('token', 'core-team', input, context)
    expect(created).toMatchObject({ category: 'meeting', durationOnly: true })
    expect(created.workItemId).toBeUndefined()
    expect(requests[0]?.body).toEqual({ category: 'meeting', date: '2026-11-10', minutes: 90, timeZone: 'Asia/Tokyo', description: 'Weekly sync', billable: false })

    requests = respondWith({ entry: { ...meeting, revision: 2 } })
    await updateIndirectTimeEntry('token', meeting, { ...input, projectId: 'refero', description: '' }, context)
    expect(requests[0]?.method).toBe('PATCH')
    expect(requests[0]?.body).toEqual({
      expectedRevision: 1, category: 'meeting', projectId: 'refero', date: '2026-11-10', minutes: 90, timeZone: 'Asia/Tokyo', description: null, billable: false,
    })

    requests = respondWith({ entry: { ...meeting, revision: 2 } })
    await updateIndirectTimeEntry('token', meeting, { ...input, keepRecordedInterval: true }, context)
    expect(requests[0]?.body).toEqual({
      expectedRevision: 1, category: 'meeting', projectId: null, description: 'Weekly sync', billable: false,
    })

    requests = respondWith({}, 204)
    await deleteTimeEntry('token', meeting, context)
    expect(requests[0]?.method).toBe('DELETE')
    expect(requests[0]?.url).toEndWith('/teams/core-team/time-entries/meeting?expectedRevision=1')
    expect(requests[0]?.headers.get('Idempotency-Key')).toBe('key-1')
  })

  test('reads the time candidates of a period and drops source kinds it does not know', async () => {
    const candidate = { id: 'tec_1', teamId: 'core-team', workItemId: 'wi-1', date: '2026-11-10', minutes: 90 }
    const requests = respondWith({ timeZone: 'Asia/Tokyo', complete: false, candidates: [{ ...candidate, sources: ['calendar', 'comment', 'status'] }] })
    const period = { from: week.from, to: week.to, timeZone: 'Asia/Tokyo' }
    expect(await getMyTimeEntryCandidates('token', period)).toEqual({
      timeZone: 'Asia/Tokyo',
      complete: false,
      candidates: [{ ...candidate, sources: ['status', 'comment'] }],
    })
    const url = new URL(requests[0]?.url ?? '', 'http://localhost')
    expect(url.pathname).toBe('/api/time-tracking/my-candidates')
    expect([url.searchParams.get('from'), url.searchParams.get('to'), url.searchParams.get('timeZone')]).toEqual([week.from, week.to, 'Asia/Tokyo'])

    respondWith({ timeZone: 'Asia/Tokyo', complete: true, candidates: [{ ...candidate, minutes: 'soon', sources: [] }] })
    await expect(getMyTimeEntryCandidates('token', period)).rejects.toMatchObject({ status: 502 })
  })

  test('confirms each candidate as a draft of a date and minutes, keyed by the candidate, past a failed one', async () => {
    const requests: RecordedRequest[] = []
    const entry = createTimeEntryFixture({ id: 'confirmed', durationOnly: true })
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      requests.push({ url: String(input), method: init?.method ?? 'GET', headers: new Headers(init?.headers), body })
      const refused = typeof body === 'object' && body !== null && 'workItemId' in body && body.workItemId === 'wi-2'
      return refused
        ? new Response(JSON.stringify({ code: 'TimeEntryDailyLimitExceeded', message: 'Over the limit.' }), { status: 409 })
        : new Response(JSON.stringify({ entry }), { status: 201 })
    }, { preconnect: originalFetch.preconnect })
    const candidate = (id: string, workItemId: string): TimeEntryCandidate => ({ id, teamId: 'core-team', workItemId, date: '2026-11-10', minutes: 60, sources: ['status'] })
    const result = await confirmTimeEntryCandidates('token', 'Asia/Tokyo', [
      { candidate: candidate('tec_1', 'wi-1'), minutes: 120 },
      { candidate: candidate('tec_2', 'wi-2'), minutes: 60 },
      { candidate: candidate('tec_3', 'wi-3'), minutes: 60 },
    ])
    expect(requests.map((request) => [request.method, request.headers.get('Idempotency-Key')])).toEqual([
      ['POST', 'time-entry-candidate:tec_1'],
      ['POST', 'time-entry-candidate:tec_2'],
      ['POST', 'time-entry-candidate:tec_3'],
    ])
    expect(requests[0]?.url).toEndWith('/teams/core-team/time-entries')
    expect(requests[0]?.body).toEqual({ workItemId: 'wi-1', date: '2026-11-10', minutes: 120, timeZone: 'Asia/Tokyo', billable: false })
    expect(result.saved.map((saved) => saved.entry.id)).toEqual(['confirmed', 'confirmed'])
    expect(result.failures.map((failure) => failure.candidate.id)).toEqual(['tec_2'])
    expect(classifyTimeTrackingFailure(result.failures[0]?.error)).toBe('dailyLimit')
  })

  test('moves a candidate to its next key when the entry its key created was deleted', async () => {
    const keys: Array<string | null> = []
    const entry = createTimeEntryFixture({ id: 'recorded-again', durationOnly: true })
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const key = new Headers(init?.headers).get('Idempotency-Key')
      keys.push(key)
      return key === 'time-entry-candidate:tec_1:3'
        ? new Response(JSON.stringify({ entry }), { status: 201 })
        : new Response(JSON.stringify({ code: 'TimeEntryCreationReplayStale', message: 'Deleted.' }), { status: 409 })
    }, { preconnect: originalFetch.preconnect })
    const result = await confirmTimeEntryCandidates('token', 'Asia/Tokyo', [
      { candidate: { id: 'tec_1', teamId: 'core-team', workItemId: 'wi-1', date: '2026-11-10', minutes: 60, sources: ['status'] }, minutes: 60 },
    ])
    expect(keys).toEqual(['time-entry-candidate:tec_1', 'time-entry-candidate:tec_1:2', 'time-entry-candidate:tec_1:3'])
    expect(result.saved.map((saved) => saved.entry.id)).toEqual(['recorded-again'])
    expect(result.failures).toEqual([])
  })

  test('moves a candidate to its next key when its key was first sent with other minutes and the candidate is offered again', async () => {
    const calls: Array<[string, string | null]> = []
    const entry = createTimeEntryFixture({ id: 'recorded-again', durationOnly: true })
    const candidate: TimeEntryCandidate = { id: 'tec_1', teamId: 'core-team', workItemId: 'wi-1', date: '2026-11-10', minutes: 60, sources: ['status'] }
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = new Headers(init?.headers).get('Idempotency-Key')
      calls.push([new URL(String(input), 'http://localhost').pathname, key])
      if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ timeZone: 'Asia/Tokyo', complete: true, candidates: [candidate] }), { status: 200 })
      return key === 'time-entry-candidate:tec_1:2'
        ? new Response(JSON.stringify({ entry }), { status: 201 })
        : new Response(JSON.stringify({ code: 'IdempotencyKeyConflict', message: 'Used.' }), { status: 409 })
    }, { preconnect: originalFetch.preconnect })
    const result = await confirmTimeEntryCandidates('token', 'Asia/Tokyo', [{ candidate, minutes: 90 }])
    expect(calls).toEqual([
      ['/api/teams/core-team/time-entries', 'time-entry-candidate:tec_1'],
      ['/api/time-tracking/my-candidates', null],
      ['/api/teams/core-team/time-entries', 'time-entry-candidate:tec_1:2'],
    ])
    expect(result.saved.map((saved) => saved.entry.id)).toEqual(['recorded-again'])
    expect(result.failures).toEqual([])
  })

  test('reports a key first sent with other minutes as failed while its entry still holds', async () => {
    const keys: Array<string | null> = []
    const candidate: TimeEntryCandidate = { id: 'tec_1', teamId: 'core-team', workItemId: 'wi-1', date: '2026-11-10', minutes: 60, sources: ['status'] }
    globalThis.fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ timeZone: 'Asia/Tokyo', complete: true, candidates: [] }), { status: 200 })
      keys.push(new Headers(init?.headers).get('Idempotency-Key'))
      return new Response(JSON.stringify({ code: 'IdempotencyKeyConflict', message: 'Used.' }), { status: 409 })
    }, { preconnect: originalFetch.preconnect })
    const result = await confirmTimeEntryCandidates('token', 'Asia/Tokyo', [{ candidate, minutes: 90 }])
    expect(keys).toEqual(['time-entry-candidate:tec_1'])
    expect(result.saved).toEqual([])
    expect(result.failures.map((failure) => failure.candidate.id)).toEqual(['tec_1'])
  })

  test('reports the entries a period-wide action could not change', async () => {
    const requests = respondWith({ count: 1, failedEntryIds: ['entry-ren-submitted'], partialFailure: true, entries: [timeTrackingFixtureEntries[2]] })
    const result = await transitionTimesheet('token', 'core-team', 'approve', week, context)
    expect(result).toMatchObject({ count: 1, failedEntryIds: ['entry-ren-submitted'], partialFailure: true })
    expect(requests[0]?.url).toEndWith('/teams/core-team/timesheet/approve')
    expect(requests[0]?.body).toEqual({ from: week.from, to: week.to })
  })

  test('recovers the running timer and stops it into a draft', async () => {
    respondWith({ timer: timeTrackingFixtureTimer })
    expect(await getActiveTimer('token')).toEqual(timeTrackingFixtureTimer)
    respondWith({ timer: null })
    expect(await getActiveTimer('token')).toBeNull()
    const requests = respondWith({ entry: createTimeEntryFixture({ id: 'from-timer', source: 'timer' }) })
    expect((await stopTimer('token', 'timer-1', context)).source).toBe('timer')
    expect(requests[0]?.url).toEndWith('/time-tracking/timers/timer-1/stop')
  })

  test('reads the manager signal of the Team timesheet', async () => {
    const requests = respondWith({ ...timeTrackingFixtureTeamTimesheet, costsRedacted: true, canManageTeam: false })
    expect(await getTeamTimesheet('token', 'core-team', { ...week, timeZone: 'Asia/Tokyo' })).toMatchObject({ costsRedacted: true, canManageTeam: false })
    expect(new URL(requests[0]?.url ?? '', 'http://localhost').searchParams.get('timeZone')).toBe('Asia/Tokyo')
  })

  test('falls back to the cost flag when an older API omits the manager signal', async () => {
    respondWith({ ...timeTrackingFixtureTeamTimesheet, costsRedacted: true, canManageTeam: undefined })
    expect((await getTeamTimesheet('token', 'core-team', { ...week, timeZone: 'Asia/Tokyo' })).canManageTeam).toBe(false)
    respondWith({ ...timeTrackingFixtureTeamTimesheet, canManageTeam: 'yes' })
    await expect(getTeamTimesheet('token', 'core-team', { ...week, timeZone: 'Asia/Tokyo' })).rejects.toThrow()
  })

  test('reports a request that never reached the API as offline', async () => {
    globalThis.fetch = Object.assign(async () => {
      throw new TypeError('Failed to fetch')
    }, { preconnect: originalFetch.preconnect })
    await expect(getActiveTimer('token')).rejects.toMatchObject({ status: 0, code: 'NetworkUnavailable' })
  })

  test('reports a response cut off while its body is read as offline, since the request may have taken effect', async () => {
    globalThis.fetch = Object.assign(async () => new Response(new ReadableStream({
      start(controller) {
        controller.error(new TypeError('network error'))
      },
    }), { status: 201 }), { preconnect: originalFetch.preconnect })
    await expect(getActiveTimer('token')).rejects.toMatchObject({ status: 0, code: 'NetworkUnavailable' })
  })
})

describe('time tracking views', () => {
  test('the Work Item panel shows the canonical estimate against actual and the running timer', () => {
    const html = renderToStaticMarkup(
      <WorkItemTimePanel
        actualMinutes={540}
        entries={timeTrackingFixtureEntries.filter((entry) => entry.workItemId === 'onboarding')}
        plannedEffortMinutes={480}
        formatters={formatters}
        now={timeTrackingFixtureNow}
        onCreateEntry={noop}
        onDiscardTimer={noop}
        onRetry={() => undefined}
        onStartTimer={noop}
        onStopTimer={noop}
        onSubmitEntry={noop}
        onUpdateEntry={noop}
        t={t}
        teamId="core-team"
        timer={timeTrackingFixtureTimer}
        timesheetHref="/teams/core-team/timesheet"
        workItemId="onboarding"
      />,
    )
    expect(html).toContain('8:00')
    expect(html).toContain('9:00')
    expect(html).toContain('Over')
    expect(html).toContain('0:45:00')
    expect(html).toContain('Stop and record')
    expect(html).not.toContain('Start timer')
    expect(html).toContain('href="/teams/core-team/timesheet"')
    // The estimate is edited on the Work Item itself, so the panel has no estimate controls.
    expect(html).not.toContain('estimateHours')
    // Recorded remaining effort wins over the estimate minus actual time.
    const recordedHtml = renderToStaticMarkup(
      <WorkItemTimePanel
        actualMinutes={540}
        entries={[]}
        plannedEffortMinutes={480}
        remainingEffortMinutes={120}
        formatters={formatters}
        now={timeTrackingFixtureNow}
        onCreateEntry={noop}
        onDiscardTimer={noop}
        onRetry={() => undefined}
        onStartTimer={noop}
        onStopTimer={noop}
        onSubmitEntry={noop}
        onUpdateEntry={noop}
        t={t}
        teamId="core-team"
        timer={null}
        workItemId="onboarding"
      />,
    )
    expect(recordedHtml).toContain('2:00')
    expect(recordedHtml).not.toContain('Over')
  })

  test('a timer on another Work Item blocks starting a second one', () => {
    const html = renderToStaticMarkup(
      <WorkItemTimePanel
        actualMinutes={0}
        entries={[]}
        formatters={formatters}
        now={timeTrackingFixtureNow}
        onCreateEntry={noop}
        onDiscardTimer={noop}
        onRetry={() => undefined}
        onStartTimer={noop}
        onStopTimer={noop}
        onSubmitEntry={noop}
        onUpdateEntry={noop}
        t={t}
        teamId="core-team"
        timer={timeTrackingFixtureTimer}
        workItemId="pricing"
      />,
    )
    expect(html).toContain(t('timeTracking.timer.runningElsewhere'))
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*type="submit">Start timer<\/button>/u)
    expect(html).toContain('Not set')
    // Work Item identifiers are only unique within a Team: the same identifier in another Team is another item.
    const otherTeam = renderToStaticMarkup(
      <WorkItemTimePanel
        actualMinutes={0}
        entries={[]}
        formatters={formatters}
        now={timeTrackingFixtureNow}
        onCreateEntry={noop}
        onDiscardTimer={noop}
        onRetry={() => undefined}
        onStartTimer={noop}
        onStopTimer={noop}
        onSubmitEntry={noop}
        onUpdateEntry={noop}
        t={t}
        teamId="design-team"
        timer={timeTrackingFixtureTimer}
        workItemId={timeTrackingFixtureTimer.workItemId}
      />,
    )
    expect(otherTeam).toContain(t('timeTracking.timer.runningElsewhere'))
    expect(otherTeam).not.toContain('data-testid="work-item-time-running"')
    // The timer can still be stopped here, in case its own item no longer shows a time section.
    expect(otherTeam).toMatch(/data-testid="work-item-time-elsewhere"[\s\S]*Stop and record[\s\S]*Discard/u)
  })

  test('the approval queue hides everything but a notice from non-managers', () => {
    const html = renderToStaticMarkup(
      <TimeApprovalQueue
        canManage={false}
        entries={[]}
        formatters={formatters}
        memberNames={timeTrackingFixtureMemberNames}
        onMoveWeek={() => undefined}
        onRetry={() => undefined}
        onTransitionEntry={noop}
        onTransitionWeek={async () => ({ count: 0, failedEntryIds: [], partialFailure: false, entries: [] })}
        t={t}
        week={week}
        workItemTitles={workItemTitles}
      />,
    )
    expect(html).toContain(t('timeTracking.approval.permissionDenied'))
    expect(html).not.toContain('Approve all submitted this week')
  })

  test('the approval queue groups submitted entries by member without showing costs', () => {
    const html = renderToStaticMarkup(
      <TimeApprovalQueue
        canManage
        entries={timeTrackingFixtureTeamEntries}
        formatters={formatters}
        memberNames={timeTrackingFixtureMemberNames}
        onMoveWeek={() => undefined}
        onRetry={() => undefined}
        onTransitionEntry={noop}
        onTransitionWeek={async () => ({ count: 0, failedEntryIds: [], partialFailure: false, entries: [] })}
        t={t}
        teamTimesheet={timeTrackingFixtureTeamTimesheet}
        week={week}
        workItemTitles={workItemTitles}
      />,
    )
    expect(html).toContain('Awaiting approval (2)')
    expect(html).toContain('Aoi Tanaka')
    expect(html).toContain('Ren Sato')
    expect(html).toContain('Approved, not locked (1)')
    expect(html).toContain('Locked (1)')
    expect(html).toContain('aria-label="Return Aoi Tanaka Wed, 11/11 09:00–09:45 Reduce onboarding friction"')
    expect(html).toContain('aria-label="Return Ren Sato Thu, 11/12 09:00–10:00 Reduce onboarding friction"')
    expect(html).not.toContain('aria-label="Lock Ren Sato')
    expect(html).toContain('data-testid="team-timesheet-table"')
    expect(html).not.toContain('27000')
    expect(html).not.toContain('9000')
  })

  test('warns about a partial week and turns off week-wide approval actions', () => {
    const queue = renderToStaticMarkup(
      <TimeApprovalQueue
        canManage
        entries={timeTrackingFixtureTeamEntries}
        formatters={formatters}
        isPartial
        memberNames={timeTrackingFixtureMemberNames}
        onMoveWeek={() => undefined}
        onRetry={() => undefined}
        onTransitionEntry={noop}
        onTransitionWeek={async () => ({ count: 0, failedEntryIds: [], partialFailure: false, entries: [] })}
        t={t}
        week={week}
        workItemTitles={workItemTitles}
      />,
    )
    expect(queue).toContain(t('timeTracking.approval.partial'))
    expect(queue).toMatch(/<button[^>]*disabled=""[^>]*>Approve all submitted this week</)
  })

  test('keeps the end date of an overnight entry when editing it', () => {
    const overnight = createTimeEntryFixture({ id: 'overnight', startAt: '2026-11-11T14:00:00.000Z', endAt: '2026-11-11T16:00:00.000Z', durationMinutes: 120 })
    const html = renderToStaticMarkup(
      <TimeEntryForm defaultDate="2026-11-10" entry={overnight} fixedWorkItemId="onboarding" onCancel={() => undefined} onSave={noop} t={t} />,
    )
    expect(html).toMatch(/name="date"[^>]*value="2026-11-11"/)
    expect(html).toMatch(/name="endDate"[^>]*value="2026-11-12"/)
    expect(html).toMatch(/name="start"[^>]*value="23:00"/)
    expect(html).toMatch(/name="end"[^>]*value="01:00"/)
  })

  test('offers only Work Items inside the server write scopes', () => {
    const item = (id: string, overrides: { assignedProjectId?: string; teamId?: string; archivedAt?: string } = {}) => ({
      id,
      title: id,
      teamId: overrides.teamId ?? 'core-team',
      ...(overrides.assignedProjectId ? { assignedProjectId: overrides.assignedProjectId } : {}),
      ...(overrides.archivedAt ? { archivedAt: overrides.archivedAt } : {}),
    })
    const items = [
      item('writable', { assignedProjectId: 'alpha' }),
      item('read-only', { assignedProjectId: 'beta' }),
      item('same-project-other-team', { assignedProjectId: 'alpha', teamId: 'other-team' }),
      item('archived', { assignedProjectId: 'alpha', archivedAt: '2026-11-01T00:00:00.000Z' }),
      item('unassigned'),
    ]
    const scoped = { writableProjectScopes: [{ teamId: 'core-team', projectId: 'alpha' }], writableTeamIds: [] }
    expect(selectTimeEntryWorkItemChoices(items, 'core-team', scoped).map((choice) => choice.id)).toEqual(['writable'])
    expect(selectTimeEntryWorkItemChoices(items, 'core-team', { ...scoped, writableTeamIds: ['core-team'] }).map((choice) => choice.id))
      .toEqual(['unassigned', 'writable'])
    expect(selectTimeEntryWorkItemChoices(items, 'core-team', undefined)).toEqual([])
  })

  test('shows a partial own-entry list and an empty list only after a complete read', () => {
    const render = (props: { isPartial?: boolean; hasLoadError?: boolean }) => renderToStaticMarkup(
      <WorkItemTimePanel
        actualMinutes={540}
        entries={[]}
        formatters={formatters}
        hasLoadError={props.hasLoadError ?? false}
        isPartial={props.isPartial ?? false}
        now={timeTrackingFixtureNow}
        onCreateEntry={noop}
        onDiscardTimer={noop}
        onRetry={() => undefined}
        onStartTimer={noop}
        onStopTimer={noop}
        onSubmitEntry={noop}
        onUpdateEntry={noop}
        t={t}
        teamId="core-team"
        timer={null}
        workItemId="onboarding"
      />,
    )
    const loading = render({ isPartial: true })
    expect(loading).toContain(t('timeTracking.panel.partial'))
    expect(loading).not.toContain(t('timeTracking.panel.empty'))
    expect(render({})).toContain(t('timeTracking.panel.empty'))
    const failed = render({ hasLoadError: true })
    expect(failed).not.toContain(t('timeTracking.panel.empty'))
  })

  test('the default Work Item type includes the time section before activity', () => {
    const sections = DEFAULT_WORK_ITEM_TYPE.detailSections
    expect(sections.indexOf('time')).toBe(sections.indexOf('activity') - 1)
  })
})

describe('time entry history from a manager return', () => {
  test('keeps the returned action and its reason', () => {
    expect(readTimeEntryHistory({
      id: 'history-9',
      entryId: 'entry-approved',
      action: 'returned',
      fromStatus: 'approved',
      toStatus: 'rejected',
      actorUserId: 'manager-1',
      reason: 'Wrong Work Item',
      occurredAt: '2026-08-02T12:00:00.000Z',
    })).toEqual({
      id: 'history-9',
      entryId: 'entry-approved',
      action: 'returned',
      fromStatus: 'approved',
      toStatus: 'rejected',
      actorUserId: 'manager-1',
      reason: 'Wrong Work Item',
      occurredAt: '2026-08-02T12:00:00.000Z',
    })
  })
})
