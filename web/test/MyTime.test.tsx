import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { WEEKLY_REPORT_MAX_PROJECT_ANSWERS, WEEKLY_REPORT_MAX_PROJECT_ANSWERS_BYTES, WEEKLY_REPORT_NOTE_MAX_LENGTH, type MyTimesheet, type ProjectWeeklyReportForm, type TimeEntry, type TimeEntryCandidate, type TimeEntryCandidates, type WeeklyReportProjectAnswers } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { clearAuthSession, resetAuthSessionTabAccount, saveAuthSession } from '../src/auth/session'
import { discardSessionDrafts, registerSessionDraft } from '../src/auth/sessionDrafts'
import { createTimeEntryFixture } from '../src/features/time-tracking/fixtures'
import {
  createMyTimeFixtureCandidates,
  createMyTimeFixtureReport,
  createMyTimeFixtureSubmittedReads,
  createMyTimeFixtureTimesheet,
  myTimeFixtureDays,
  myTimeFixtureDraftReads,
  myTimeFixtureToday,
  myTimeFixtureWorkItems,
} from '../src/features/time-tracking/myTimeFixtures'
import { buildMyWeek, describeMyWeekSteps, planCandidateConfirmations, type MyWeek, type MyWeekReportReads } from '../src/features/time-tracking/model/myWeek'
import { mergeMyWeeklyReportHistory } from '../src/features/time-tracking/model/myWeeklyReportHistory'
import {
  answerDraftKey,
  checkMyWeekAnswers,
  measureStoredProjectAnswers,
  readMyWeekAnswerInputs,
  readMyWeekAnswerProblems,
  sameProjectAnswers,
  type MyWeekQuestionReads,
} from '../src/features/time-tracking/model/myWeekQuestions'
import { isMyWeekReportSubmitted, planMyWeekSubmission } from '../src/features/time-tracking/model/myWeekSubmission'
import { createTimeEntryFormSessionDraftKey } from '../src/features/time-tracking/model/timeEntryFormSessionDraft'
import { createWeekPeriod, formatHours, readIsoWeekNumber, shiftWeek } from '../src/features/time-tracking/model/timePeriod'
import { MyTimeView, type MyTimeViewProps } from '../src/features/time-tracking/ui/MyTimeView'
import { MyWeekProjectQuestions } from '../src/features/time-tracking/ui/MyWeekProjectQuestions'
import { SubmittedWeeklyReport } from '../src/features/time-tracking/ui/SubmittedWeeklyReport'
import { TimeEntryCandidateEditor } from '../src/features/time-tracking/ui/MyWeekCandidates'
import { MyWeekTimeSection, type MyWeekTimeSectionProps } from '../src/features/time-tracking/ui/MyWeekTimeSection'
import { createTimeTrackingFormatters } from '../src/features/time-tracking/ui/timeTrackingText'
import { createTranslator } from '../src/shared/i18n/i18n'
import { createMyTimePath, createTeamTimeTrackingPath } from '../src/shared/routing/paths'

// The overnight cases below are written for Japan time. The zone is set in `beforeAll` rather than
// at module scope so it does not leak into other files' timezone-sensitive tests.
const originalTimeZone = process.env.TZ
const systemTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const en = createTranslator('en')
const notes = { issues: '請求書の再発行 API の仕様がまだ決まっていません。', reflection: '' }

beforeAll(() => {
  process.env.TZ = 'Asia/Tokyo'
})

afterAll(() => {
  process.env.TZ = originalTimeZone ?? systemTimeZone
})

/**
 * Builds the fixture week with entries of one status and the given stored reports.
 *
 * @param status - Status of every entry.
 * @param reportReads - Stored weekly reports.
 * @param timesheet - Time to use instead of the fixture time.
 * @param candidates - Time candidates of the week; read and empty when absent.
 * @returns The week.
 */
function fixtureWeek(
  status: TimeEntry['status'],
  reportReads: MyWeekReportReads | undefined = myTimeFixtureDraftReads,
  timesheet: MyTimesheet = createMyTimeFixtureTimesheet(status),
  candidates: TimeEntryCandidates = { timeZone: 'Asia/Tokyo', candidates: [], complete: true },
): MyWeek {
  return buildMyWeek({
    days: myTimeFixtureDays,
    today: myTimeFixtureToday,
    timesheet,
    workItems: myTimeFixtureWorkItems,
    otherWorkItems: [],
    reportReads,
    candidates,
  })
}

/**
 * Builds the draft fixture week with the fixture candidates and any others.
 *
 * @param extra - Candidates added after the fixture ones.
 * @param timesheet - Time to use instead of the draft fixture time.
 * @returns The week.
 */
function candidateWeek(extra: readonly TimeEntryCandidate[] = [], timesheet: MyTimesheet = createMyTimeFixtureTimesheet('draft')): MyWeek {
  const candidates = createMyTimeFixtureCandidates()
  return fixtureWeek('draft', myTimeFixtureDraftReads, timesheet, { ...candidates, candidates: [...candidates.candidates, ...extra] })
}

/**
 * Changes the status of some fixture entries.
 *
 * @param timesheet - Time across Teams.
 * @param statuses - New status per entry ID.
 * @returns The time with those entries changed.
 */
function withStatuses(timesheet: MyTimesheet, statuses: Readonly<Record<string, TimeEntry['status']>>): MyTimesheet {
  return {
    ...timesheet,
    teams: timesheet.teams.map((team) => ({
      ...team,
      entries: team.entries.map((entry) => ({ ...entry, status: statuses[entry.id] ?? entry.status })),
    })),
  }
}

describe('buildMyWeek', () => {
  test('lays out the time of every Team as one table, Work Items before indirect work', () => {
    const week = fixtureWeek('draft')
    expect(week.totalMinutes).toBe(31.5 * 60)
    expect(week.teams.map((team) => [team.teamId, team.totalMinutes, team.pendingEntries.length])).toEqual([
      ['dev-team', 25.5 * 60, 11],
      ['core-team', 6 * 60, 3],
    ])
    expect(week.rows.map((row) => [row.kind, row.teamId, row.totalMinutes])).toEqual([
      ['work-item', 'dev-team', 570],
      ['work-item', 'dev-team', 540],
      ['work-item', 'core-team', 270],
      ['work-item', 'dev-team', 120],
      ['indirect', 'dev-team', 300],
      ['indirect', 'core-team', 90],
    ])
    expect(week.minutesByDay).toEqual({
      '2026-11-23': 240,
      '2026-11-24': 450,
      '2026-11-25': 390,
      '2026-11-26': 420,
      '2026-11-27': 390,
    })
    // Weekend days without time are left out of the columns.
    expect(week.shownDays).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27'])
    expect(week.timeState).toBe('draft')
  })

  test('names rows from the member Work Items and keeps a category only when every entry shares it', () => {
    const timesheet = createMyTimeFixtureTimesheet('draft')
    const mixed: MyTimesheet = {
      ...timesheet,
      teams: timesheet.teams.map((team) => team.teamId === 'dev-team'
        ? { ...team, entries: team.entries.map((entry) => entry.id === 'dev-1' ? { ...entry, category: 'research' } : entry) }
        : team),
    }
    const rows = fixtureWeek('draft', undefined, mixed).rows
    const invoice = rows.find((row) => row.kind === 'work-item' && row.workItemId === 'invoice-pdf')
    const report = rows.find((row) => row.kind === 'work-item' && row.workItemId === 'monthly-report')
    expect(invoice).toMatchObject({ workItemKey: 'DEV-41', title: '請求書 PDF の文字化けを直す', projectId: 'billing' })
    expect(invoice?.category).toBeUndefined()
    expect(report?.category).toBe('implementation')
  })

  test('shows a weekend day only when it holds time, and leads with time sent back', () => {
    const timesheet = withStatuses(createMyTimeFixtureTimesheet('submitted'), { 'dev-2': 'rejected' })
    const weekend: MyTimesheet = {
      ...timesheet,
      teams: timesheet.teams.map((team) => team.teamId === 'core-team'
        ? { ...team, entries: [...team.entries, createTimeEntryFixture({ id: 'saturday', teamId: 'core-team', workItemId: 'onboarding', startAt: '2026-11-28T00:30:00.000Z', endAt: '2026-11-28T01:30:00.000Z', durationMinutes: 60, status: 'submitted' })] }
        : team),
    }
    const week = fixtureWeek('submitted', undefined, weekend)
    expect(week.shownDays.at(-1)).toBe('2026-11-28')
    expect(week.timeState).toBe('rejected')
    expect(week.rows.find((row) => row.entries.some((entry) => entry.id === 'dev-2'))?.hasRejected).toBe(true)
    expect(week.teams.find((team) => team.teamId === 'dev-team')?.pendingEntries.map((entry) => entry.id)).toEqual(['dev-2'])
  })

  test('splits entries that cross local midnight across days and weeks', () => {
    /**
     * Builds the core Team's week of one entry.
     *
     * @param entry - The only entry.
     * @param weekStart - Monday of the week.
     * @returns The week.
     */
    const weekOf = (entry: TimeEntry, weekStart = '2026-11-09') => buildMyWeek({
      days: createWeekPeriod(weekStart, 1).days,
      today: weekStart,
      timesheet: { timeZone: 'Asia/Tokyo', teams: createMyTimeFixtureTimesheet('draft').teams.slice(1).map((team) => ({ ...team, entries: [entry] })) },
      workItems: [],
      otherWorkItems: [],
      reportReads: undefined,
    })
    // 23:00 Wednesday to 01:00 Thursday in Japan time.
    const overnight = createTimeEntryFixture({ id: 'overnight', startAt: '2026-11-11T14:00:00.000Z', endAt: '2026-11-11T16:00:00.000Z', durationMinutes: 120 })
    expect(weekOf(overnight).rows[0]?.minutesByDay).toEqual({ '2026-11-11': 60, '2026-11-12': 60 })
    // A one-minute timer across midnight counts once, as a whole minute, like the server timesheet.
    const sliver = createTimeEntryFixture({ id: 'sliver', startAt: '2026-11-11T14:59:40.000Z', endAt: '2026-11-11T15:00:20.000Z', durationMinutes: 1 })
    expect(weekOf(sliver).totalMinutes).toBe(1)
    // 23:58:00 to 00:00:01 records 3 minutes; the floor-left minute goes to the larger elapsed fraction.
    const roundedUp = createTimeEntryFixture({ id: 'rounded-up', startAt: '2026-11-11T14:58:00.000Z', endAt: '2026-11-11T15:00:01.000Z', durationMinutes: 3 })
    expect(weekOf(roundedUp).rows[0]?.minutesByDay).toMatchObject({ '2026-11-11': 2, '2026-11-12': 1 })
    // 23:00 Sunday to 02:00 Monday: each week counts its own part, and the next week still lists the entry.
    const acrossWeeks = createTimeEntryFixture({ id: 'across-weeks', startAt: '2026-11-15T14:00:00.000Z', endAt: '2026-11-15T17:00:00.000Z', durationMinutes: 180 })
    expect(weekOf(acrossWeeks).totalMinutes).toBe(60)
    const nextWeek = weekOf(acrossWeeks, shiftWeek('2026-11-09', 1))
    expect(nextWeek.totalMinutes).toBe(120)
    expect(nextWeek.rows[0]?.entries.map((entry) => entry.id)).toEqual(['across-weeks'])
  })

  test('gives indirect work one row per Team and work category', () => {
    const indirectRows = fixtureWeek('draft').rows.filter((row) => row.kind === 'indirect')
    expect(indirectRows.map((row) => [row.teamId, row.category, row.totalMinutes])).toEqual([
      ['dev-team', 'meeting', 300],
      ['core-team', 'management', 90],
    ])
  })

  test('reads the weekly report facts of every Team as one draft', () => {
    const report = fixtureWeek('draft').report
    expect(report.done.map((item) => [item.key, item.progress])).toEqual([
      ['DEV-41', 'completed'],
      ['DEV-38', 'started'],
      ['DEV-44', 'worked'],
      ['CORE-12', 'worked'],
    ])
    expect(report.next.map((item) => item.key)).toEqual(['DEV-47', 'CORE-21', 'DEV-38', 'CORE-12', 'DEV-44'])
    expect(report.overdue.map((item) => item.key)).toEqual(['DEV-39'])
  })

  test('leaves a Team the member can only view out of the report and the submission', () => {
    const timesheet = createMyTimeFixtureTimesheet('draft')
    const viewOnly: MyTimesheet = {
      ...timesheet,
      teams: timesheet.teams.map((team) => team.teamId === 'core-team' ? { ...team, canRecordTime: false } : team),
    }
    const week = fixtureWeek('draft', myTimeFixtureDraftReads, viewOnly)
    expect(week.teams.find((team) => team.teamId === 'core-team')?.report).toBeUndefined()
    expect(week.report.done.some((item) => item.teamId === 'core-team')).toBe(false)
    const plan = planMyWeekSubmission(week, notes, { 'dev-team': 1 })
    expect(new Set(plan.entries.map((entry) => entry.teamId))).toEqual(new Set(['dev-team']))
    expect(plan.reports.map((report) => report.teamId)).toEqual(['dev-team'])
  })
})

describe('buildMyWeek with time candidates', () => {
  test('puts each candidate on its Work Item row and keeps candidate minutes apart from recorded time', () => {
    const week = candidateWeek()
    // Recorded time is unchanged by candidates.
    expect(week.totalMinutes).toBe(31.5 * 60)
    expect(week.minutesByDay['2026-11-27']).toBe(390)
    expect(week.candidates.totalMinutes).toBe(210)
    expect(week.candidates.minutesByDay).toEqual({ '2026-11-25': 60, '2026-11-26': 60, '2026-11-27': 90 })
    expect(week.candidates.items.map((candidate) => candidate.id)).toEqual([
      'tec_wed_reissue', 'tec_thu_alerts', 'tec_fri_report', 'tec_fri_reissue', 'tec_fri_survey',
    ])
    const report = week.rows.find((row) => row.kind === 'work-item' && row.workItemId === 'monthly-report')
    expect(report?.kind === 'work-item' ? report.candidates.map((candidate) => candidate.date) : []).toEqual(['2026-11-27'])
    expect(report?.totalMinutes).toBe(540)
  })

  test('adds a row for a Work Item that has candidates but no time, after the rows with time', () => {
    const week = candidateWeek()
    const workItemRows = week.rows.filter((row) => row.kind === 'work-item')
    const reissue = workItemRows.find((row) => row.workItemId === 'reissue-api')
    expect(reissue).toMatchObject({ teamId: 'dev-team', workItemKey: 'DEV-47', title: '請求書の再発行 API', projectId: 'billing', totalMinutes: 0, entries: [] })
    expect(reissue?.kind === 'work-item' ? reissue.candidates.map((candidate) => candidate.id) : []).toEqual(['tec_wed_reissue', 'tec_fri_reissue'])
    expect(workItemRows.slice(-2).map((row) => row.workItemId)).toEqual(['survey', 'reissue-api'])
    // Indirect work still comes last.
    expect(week.rows.at(-1)?.kind).toBe('indirect')
  })

  test('leaves out candidates on a day that already holds time, outside the week, or in a Team that does not take time', () => {
    const extra: TimeEntryCandidate[] = [
      // Friday already holds 2 hours on the payment alerts, so a candidate read before they were recorded is dropped.
      { id: 'stale', teamId: 'dev-team', workItemId: 'payment-alerts', date: '2026-11-27', minutes: 60, sources: ['status'] },
      { id: 'next-week', teamId: 'dev-team', workItemId: 'reissue-api', date: '2026-11-30', minutes: 30, sources: ['comment'] },
      { id: 'unknown-team', teamId: 'ops-team', workItemId: 'runbook', date: '2026-11-26', minutes: 30, sources: ['comment'] },
    ]
    const timesheet = createMyTimeFixtureTimesheet('draft')
    const coreViewOnly = { ...timesheet, teams: timesheet.teams.map((team) => team.teamId === 'core-team' ? { ...team, canRecordTime: false } : team) }
    const week = candidateWeek(extra, coreViewOnly)
    expect(week.candidates.items.map((candidate) => candidate.id)).toEqual(['tec_wed_reissue', 'tec_thu_alerts', 'tec_fri_report', 'tec_fri_reissue'])
    expect(week.rows.some((row) => row.kind === 'work-item' && row.workItemId === 'survey')).toBe(false)
    expect(week.rows.some((row) => row.teamId === 'ops-team')).toBe(false)
  })

  test('shows a weekend day that has only candidates, and passes on whether every action was read', () => {
    const saturday: TimeEntryCandidate = { id: 'saturday', teamId: 'dev-team', workItemId: 'reissue-api', date: '2026-11-28', minutes: 60, sources: ['comment'] }
    const week = fixtureWeek('draft', myTimeFixtureDraftReads, createMyTimeFixtureTimesheet('draft'), { timeZone: 'Asia/Tokyo', candidates: [saturday], complete: false })
    expect(week.shownDays.at(-1)).toBe('2026-11-28')
    expect(week.candidates.complete).toBe(false)
    expect(fixtureWeek('draft').candidates).toEqual({ items: [], minutesByDay: {}, totalMinutes: 0, complete: true, loaded: true })
    const unread = buildMyWeek({
      days: myTimeFixtureDays,
      today: myTimeFixtureToday,
      timesheet: createMyTimeFixtureTimesheet('draft'),
      workItems: myTimeFixtureWorkItems,
      otherWorkItems: [],
      reportReads: myTimeFixtureDraftReads,
    })
    expect(unread.candidates).toEqual({ items: [], minutesByDay: {}, totalMinutes: 0, complete: true, loaded: false })
  })

  test('keeps the time step open while candidates wait, even when every entry was submitted', () => {
    const candidates = createMyTimeFixtureCandidates()
    const submitted = fixtureWeek('submitted', myTimeFixtureDraftReads, createMyTimeFixtureTimesheet('submitted'), candidates)
    expect(describeMyWeekSteps(submitted, false)).toEqual({ time: 'current', report: 'upcoming', submit: 'upcoming' })
  })

  test('counts unconfirmed candidates in the plan without sending them', () => {
    const plan = planMyWeekSubmission(candidateWeek(), notes, { 'dev-team': 1, 'core-team': 1 })
    expect(plan.entries).toHaveLength(14)
    expect(plan.unconfirmedCandidates).toBe(5)
  })
})

describe('planMyWeekSubmission', () => {
  test('sends every pending entry and each Team report with the counts it was read at', () => {
    const plan = planMyWeekSubmission(fixtureWeek('draft'), notes, { 'dev-team': 1, 'core-team': 1 })
    expect(plan.entries).toHaveLength(14)
    expect(plan.entries[0]).toEqual({ teamId: 'dev-team', entryId: 'dev-1', expectedRevision: 1 })
    expect(plan.reports.map((report) => [report.teamId, report.request.expectedSubmissionCount, report.request.expectedRevision])).toEqual([
      ['dev-team', 0, 1],
      ['core-team', 0, 1],
    ])
    expect(plan.reports[0]?.request.notes).toEqual(notes)
    expect(plan.unreadTeamIds).toEqual([])
  })

  test('skips a report the Team already holds and names a Team whose report could not be read', () => {
    const submitted = fixtureWeek('submitted', createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams))
    expect(planMyWeekSubmission(submitted, notes, { 'dev-team': 2, 'core-team': 2 })).toEqual({ entries: [], reports: [], unreadTeamIds: [], unconfirmedCandidates: 0, answerProblems: [] })
    const unread: MyWeek = { ...submitted, candidates: { ...submitted.candidates, loaded: false } }
    expect(planMyWeekSubmission(unread, notes, { 'dev-team': 2, 'core-team': 2 }).unconfirmedCandidates).toBeUndefined()
    // Changed notes make a new version.
    const edited = planMyWeekSubmission(submitted, { ...notes, reflection: '順調' }, { 'dev-team': 2, 'core-team': 2 })
    expect(edited.reports.map((report) => [report.teamId, report.request.expectedSubmissionCount])).toEqual([['dev-team', 1], ['core-team', 1]])

    const failed = fixtureWeek('submitted', {
      'dev-team': { status: 'loaded', report: createMyTimeFixtureReport('dev-team') },
      'core-team': { status: 'failed', error: new Error('offline') },
    })
    const plan = planMyWeekSubmission(failed, notes, { 'dev-team': 1 })
    expect(plan.reports.map((report) => report.teamId)).toEqual(['dev-team'])
    expect(plan.unreadTeamIds).toEqual(['core-team'])
  })
})

describe('planMyWeekSubmission after a Work Item changed', () => {
  test('sends the report again when a Work Item title changed after submission', () => {
    const reads = createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams)
    const submitted = fixtureWeek('submitted', reads)
    const revisions = { 'dev-team': 2, 'core-team': 2 }
    expect(planMyWeekSubmission(submitted, notes, revisions).reports).toEqual([])

    const renamed = {
      ...submitted,
      teams: submitted.teams.map((team) => ({
        ...team,
        facts: { ...team.facts, completed: team.facts.completed.map((item) => ({ ...item, title: `${item.title} (renamed)` })) },
      })),
    }
    const changedTeams = submitted.teams.filter((team) => team.facts.completed.length > 0).map((team) => team.teamId)
    expect(changedTeams.length).toBeGreaterThan(0)
    expect(planMyWeekSubmission(renamed, notes, revisions).reports.map((report) => report.teamId)).toEqual(changedTeams)
  })
})

describe('planMyWeekSubmission with a deleted Work Item', () => {
  test('counts the report as submitted though the Team left out a Work Item it could not find', () => {
    const reads = createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams)
    const submitted = fixtureWeek('submitted', reads)
    const revisions = { 'dev-team': 2, 'core-team': 2 }
    const withDeleted = {
      ...submitted,
      teams: submitted.teams.map((team, index) => index === 0
        ? { ...team, facts: { ...team.facts, time: [...team.facts.time, { workItemId: 'deleted-item', title: 'deleted-item', minutes: 30, unresolved: true as const }] } }
        : team),
    }
    expect(planMyWeekSubmission(withDeleted, notes, revisions).reports).toEqual([])
  })

  test('still compares a row the Team stored though its Work Item is not named here', () => {
    const reads = createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams)
    const submitted = fixtureWeek('submitted', reads)
    const revisions = { 'dev-team': 2, 'core-team': 2 }
    const first = submitted.teams[0]
    const stored = first?.facts.time.find((row) => !row.indirect)
    expect(stored).toBeDefined()
    // The lookup that names the Work Item failed, but the Team stored the row with other minutes.
    const unnamed = {
      ...submitted,
      teams: submitted.teams.map((team, index) => index === 0
        ? { ...team, facts: { ...team.facts, time: team.facts.time.map((row) => row === stored ? { ...row, minutes: row.minutes + 30, unresolved: true as const } : row) } }
        : team),
    }
    expect(planMyWeekSubmission(unnamed, notes, revisions).reports.map((report) => report.teamId)).toEqual([first?.teamId])
  })
})

describe('isMyWeekReportSubmitted', () => {
  test('counts the report as submitted only when every Team that records time holds it', () => {
    const submitted = fixtureWeek('submitted', createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams))
    const revisions = { 'dev-team': 2, 'core-team': 2 }
    expect(isMyWeekReportSubmitted(submitted, planMyWeekSubmission(submitted, notes, revisions))).toBe(true)

    // A Team whose report could not be read may not hold it, so the week is not done.
    const reads = createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams)
    const partly = fixtureWeek('submitted', { ...reads, 'core-team': { status: 'failed', error: new Error('offline') } })
    expect(isMyWeekReportSubmitted(partly, planMyWeekSubmission(partly, notes, revisions))).toBe(false)
    const unread = fixtureWeek('submitted', { 'dev-team': reads['dev-team'] ?? { status: 'failed', error: new Error('missing') } })
    expect(isMyWeekReportSubmitted(unread, planMyWeekSubmission(unread, notes, revisions))).toBe(false)
  })
})

describe('describeMyWeekSteps', () => {
  test('moves from the time to the report to done', () => {
    expect(describeMyWeekSteps(fixtureWeek('draft'), true)).toEqual({ time: 'current', report: 'upcoming', submit: 'upcoming' })
    expect(describeMyWeekSteps(fixtureWeek('submitted'), true)).toEqual({ time: 'done', report: 'current', submit: 'upcoming' })
    expect(describeMyWeekSteps(fixtureWeek('submitted'), false)).toEqual({ time: 'done', report: 'done', submit: 'done' })
  })

  test('counts a week without time as done once every Team holds its report', () => {
    const empty: MyWeek = { ...fixtureWeek('submitted'), timeState: 'empty' }
    expect(describeMyWeekSteps(empty, true)).toEqual({ time: 'done', report: 'current', submit: 'upcoming' })
    expect(describeMyWeekSteps(empty, false)).toEqual({ time: 'done', report: 'done', submit: 'done' })
  })

  test('keeps the time step open while the candidates are not read', () => {
    const week = fixtureWeek('submitted')
    const unread: MyWeek = { ...week, candidates: { ...week.candidates, loaded: false } }
    expect(describeMyWeekSteps(unread, false)).toEqual({ time: 'current', report: 'upcoming', submit: 'upcoming' })
  })
})

describe('mergeMyWeeklyReportHistory', () => {
  test('reads one row per week across Teams, newest first, and names Teams it could not read', () => {
    const history = mergeMyWeeklyReportHistory([
      { teamId: 'dev-team', name: '開発チーム', weeks: [{ weekStart: '2026-11-16', submissionCount: 2 }, { weekStart: '2026-11-09', submissionCount: 0 }] },
      { teamId: 'core-team', name: 'コアチーム', weeks: [{ weekStart: '2026-11-16', submissionCount: 1 }] },
      { teamId: 'ops-team', name: '運用チーム' },
    ])
    expect(history.weeks).toEqual([
      { weekStart: '2026-11-16', teams: [{ teamId: 'dev-team', name: '開発チーム', submissionCount: 2 }, { teamId: 'core-team', name: 'コアチーム', submissionCount: 1 }] },
      { weekStart: '2026-11-09', teams: [{ teamId: 'dev-team', name: '開発チーム', submissionCount: 0 }] },
    ])
    expect(history.failedTeamNames).toEqual(['運用チーム'])
  })
})

describe('my time paths and numbers', () => {
  test('reads the ISO week and formats hours with one decimal', () => {
    expect(readIsoWeekNumber('2026-11-26')).toBe(48)
    expect(readIsoWeekNumber('2027-01-01')).toBe(53)
    expect(readIsoWeekNumber('later')).toBeUndefined()
    expect(formatHours(31.5 * 60)).toBe('31.5')
    expect(formatHours(360)).toBe('6.0')
  })

  test('opens the member week at /time and a Team at its weekly reports', () => {
    expect(createMyTimePath()).toBe('/time')
    expect(createMyTimePath('2026-11-23')).toBe('/time?week=2026-11-23')
    expect(createMyTimePath('2026-11-24', true)).toBe('/time?week=2026-11-24&exactWeek=1')
    expect(createTeamTimeTrackingPath('core-team')).toBe('/teams/core-team/timesheet')
    expect(createTeamTimeTrackingPath('core-team', 'team-weekly-reports', '2026-11-23')).toBe('/teams/core-team/timesheet?week=2026-11-23')
  })
})

/** Changes that do nothing, for rendering. */
const noTimeActions: MyWeekTimeSectionProps['actions'] = {
  create: async () => undefined,
  createIndirect: async () => undefined,
  update: async () => undefined,
  updateIndirect: async () => undefined,
  remove: async () => undefined,
}

/** Candidate actions that do nothing, for rendering. */
const noCandidateActions: MyWeekTimeSectionProps['candidateActions'] = {
  isConfirming: false,
  isPaused: false,
  confirm: async () => ({ saved: [], failures: [] }),
  dismiss: () => undefined,
}

/**
 * Renders the time section of a week.
 *
 * @param week - The week.
 * @param overrides - Props that differ.
 * @returns Markup.
 */
function renderTimeSection(week: MyWeek, overrides: Partial<MyWeekTimeSectionProps> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <MyWeekTimeSection
        actions={noTimeActions}
        candidateActions={noCandidateActions}
        formatters={createTimeTrackingFormatters('en')}
        indirectTargets={{}}
        projectNames={{ 'dev-team': { billing: 'Billing' } }}
        submittingTeams={week.teams}
        t={en}
        today={myTimeFixtureToday}
        week={week}
        workItemOptions={{ 'dev-team': [{ id: 'invoice-pdf', title: '請求書 PDF の文字化けを直す' }] }}
        {...overrides}
      />
    </MemoryRouter>,
  )
}

/** In-memory Web Storage used for both localStorage and sessionStorage. */
class MemoryStorage {
  /** Stored values by key. */
  private readonly values = new Map<string, string>()

  /**
   * Reads one value.
   *
   * @param key - Storage key.
   * @returns The value, or null.
   */
  getItem(key: string) {
    return this.values.get(key) ?? null
  }

  /**
   * Writes one value.
   *
   * @param key - Storage key.
   * @param value - Value.
   */
  setItem(key: string, value: string) {
    this.values.set(key, value)
  }

  /**
   * Removes one value.
   *
   * @param key - Storage key.
   */
  removeItem(key: string) {
    this.values.delete(key)
  }
}

/**
 * Runs a check while a form of the given kind kept input from a session that ended.
 *
 * @param kind - Work Item time or indirect work.
 * @param fields - Input the form kept.
 * @param check - Check to run.
 */
function withKeptInput(kind: 'work-item' | 'indirect', fields: Record<string, string>, check: () => void) {
  const previousWindow = Reflect.get(globalThis, 'window')
  Reflect.set(globalThis, 'window', { localStorage: new MemoryStorage(), sessionStorage: new MemoryStorage() })
  resetAuthSessionTabAccount()
  const payload = Buffer.from(JSON.stringify({ sub: 'member-a' })).toString('base64url')
  const session = { accessToken: `header.${payload}.signature`, expiresAt: Date.now() + 60_000, refreshToken: 'refresh', remember: false, tokenType: 'Bearer' }
  try {
    saveAuthSession(session)
    const unregister = registerSessionDraft(createTimeEntryFormSessionDraftKey(kind, ['timesheet', 'dev-team']), 'member-a', () => ({ billable: false, fields }))
    clearAuthSession()
    unregister()
    saveAuthSession(session)
    check()
  } finally {
    discardSessionDrafts()
    resetAuthSessionTabAccount()
    Reflect.set(globalThis, 'window', previousWindow)
  }
}

describe('MyWeekTimeSection', () => {
  test('shows the table, day totals, and the Teams the submission sends', () => {
    const html = renderTimeSection(fixtureWeek('draft'))
    expect(html).toContain('data-testid="my-week-time-table"')
    expect(html).toContain('data-testid="my-week-day-chips"')
    expect(html).toContain('31.5 h')
    expect(html).toContain('Submits 開発チーム 25.5 h and コアチーム 6.0 h together.')
    expect(html).toContain('href="/browse/DEV-41"')
    expect(html).toContain('Billing · Implementation')
    // Every row starts closed while nothing was sent back.
    expect(html).not.toContain('aria-expanded="true"')
  })

  test('opens a row with time sent back, with the reason and the edit action', () => {
    const week = fixtureWeek('submitted', undefined, withStatuses(createMyTimeFixtureTimesheet('submitted'), { 'dev-2': 'rejected' }))
    const html = renderTimeSection(week, { rejectionReasons: { 'dev-2': 'Split the review from the fix.' } })
    expect(html).toContain('Sent back')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('Split the review from the fix.')
    // The entry is fixed here and goes back with the week's submit rather than on its own.
    expect(html).toContain('>Edit</button>')
    expect(html).not.toContain('>Resubmit</button>')
  })

  test('offers no way to add time without a Team that records it', () => {
    const timesheet = createMyTimeFixtureTimesheet('draft')
    const viewOnly = { ...timesheet, teams: timesheet.teams.map((team) => ({ ...team, canRecordTime: false })) }
    const html = renderTimeSection(fixtureWeek('draft', undefined, viewOnly))
    expect(html).toContain(en('timeTracking.myTime.time.noRecordableTeam'))
    expect(html).not.toContain(en('timeTracking.myTime.time.addWorkItem'))
  })

  test('offers to add time only once the choices of the Teams are known', () => {
    /**
     * Reads the add button of one kind.
     *
     * @param html - Markup.
     * @param label - Button label.
     * @returns The button's opening tag and label.
     */
    const button = (html: string, label: string) => new RegExp(`<button[^>]*>${label}</button>`, 'u').exec(html)?.[0] ?? ''
    const loading = renderTimeSection(fixtureWeek('draft'), { workItemOptions: {} })
    expect(button(loading, 'Add task time')).toContain('disabled=""')
    expect(button(loading, 'Add indirect work')).toContain('disabled=""')
    const known = renderTimeSection(fixtureWeek('draft'), {
      indirectTargets: { 'dev-team': { projects: [], allowNoProject: true }, 'core-team': { projects: [], allowNoProject: true } },
    })
    expect(button(known, 'Add task time')).not.toContain('disabled')
    expect(button(known, 'Add indirect work')).not.toContain('disabled')
  })

  test('reopens a Work Item form kept when the session ended, only in the same Team', () => {
    withKeptInput('work-item', { workItemId: 'invoice-pdf' }, () => {
      expect(renderTimeSection(fixtureWeek('draft'))).toContain('aria-label="Add time"')
      // While the choices load, the kept input waits, and the member can still leave.
      expect(renderTimeSection(fixtureWeek('draft'), { workItemOptions: {} }))
        .toMatch(/data-testid="my-week-add-entry"[^]*opens once the tasks you can record it on are loaded[^]*>Cancel</u)
      const timesheet = createMyTimeFixtureTimesheet('draft')
      const coreOnly = { ...timesheet, teams: timesheet.teams.map((team) => ({ ...team, canRecordTime: team.teamId === 'core-team' })) }
      // Work Item IDs are unique only in their Team, so another Team never gets the input.
      expect(renderTimeSection(fixtureWeek('draft', undefined, coreOnly))).not.toContain('aria-label="Add time"')
    })
  })

  test('shows candidates dashed in their days with where they came from, and a totals row kept apart', () => {
    const html = renderTimeSection(candidateWeek())
    expect(html).toContain('aria-label="Open the 0.5 h candidate for DEV-38 月次レポートの集計を速くする on Fri, 11/27"')
    expect(html).toContain('>Confirm 5 candidates</button>')
    expect(html).toContain('From when you changed the status')
    expect(html).toContain('From your status changes and comments')
    // Recorded time stays the week total; candidates have their own row.
    expect(html).toContain('31.5 h')
    expect(html).toMatch(/data-testid="my-week-candidate-totals"[^]*>3\.5<\/td>/u)
    expect(html).toContain('Candidate (from when you changed a status or commented)')
    // A Work Item with only candidates has no entries to open.
    expect(html).not.toContain('aria-label="Open the entries of DEV-47 請求書の再発行 API"')
    expect(html).toContain('aria-label="Open the entries of DEV-38 月次レポートの集計を速くする"')
  })

  test('lists today\'s candidates on a phone with one button for the day', () => {
    const html = renderTimeSection(candidateWeek())
    expect(html).toContain('Candidates for today (Fri): 3')
    expect(html).toContain('>Confirm all 3</button>')
    // Each day with candidates is a dashed chip; today is the one listed.
    expect(html.match(/aria-pressed="(?:true|false)"/gu)).toEqual(['aria-pressed="false"', 'aria-pressed="false"', 'aria-pressed="true"'])
  })

  test('lists the first day with candidates in a past week, and says when some actions were not read', () => {
    const candidates = { ...createMyTimeFixtureCandidates(), complete: false }
    const html = renderTimeSection(fixtureWeek('draft', myTimeFixtureDraftReads, createMyTimeFixtureTimesheet('draft'), candidates), { today: '2026-12-04' })
    expect(html).toContain('Candidates for Wed, 11/25: 1')
    expect(html).toContain(en('timeTracking.myTime.candidates.incomplete'))
  })

  test('says some actions were not read even on a week without rows', () => {
    const empty = { ...fixtureWeek('draft'), rows: [], candidates: { items: [], minutesByDay: {}, totalMinutes: 0, complete: false, loaded: true } }
    expect(renderTimeSection(empty)).toContain(en('timeTracking.myTime.candidates.incomplete'))
  })

  test('shows the hours the parent keeps, so the phone and table editors agree', () => {
    const candidate = candidateWeek().candidates.items[0]
    if (!candidate) throw new Error('fixture has no candidate')
    const html = renderToStaticMarkup(
      <TimeEntryCandidateEditor
        candidate={candidate}
        disabled={false}
        formatters={createTimeTrackingFormatters('en')}
        hours="2.5"
        onClose={() => {}}
        onConfirm={async () => {}}
        onDismiss={() => {}}
        onHoursChange={() => {}}
        t={en}
        work="Reissue API"
      />,
    )
    expect(html).toContain('value="2.5"')
  })

  test('confirms candidates together with the hours typed for them, and the suggested hours otherwise', () => {
    const [first, second] = candidateWeek().candidates.items
    if (!first || !second) throw new Error('fixture has fewer than two candidates')
    expect(planCandidateConfirmations([first, second], { [first.id]: '2' })).toEqual({
      kind: 'ready',
      confirmations: [{ candidate: first, minutes: 120 }, { candidate: second, minutes: second.minutes }],
    })
    expect(planCandidateConfirmations([first, second], { [second.id]: 'abc' })).toEqual({ kind: 'invalid', candidates: [second] })
  })

  test('holds confirming candidates while the week is being submitted', () => {
    const html = renderTimeSection(candidateWeek(), { candidateActions: { ...noCandidateActions, isPaused: true } })
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Confirm 5 candidates<\/button>/u)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Confirm all 3<\/button>/u)
  })

  test('shows nothing about candidates in a week without any', () => {
    const html = renderTimeSection(fixtureWeek('draft'))
    expect(html).not.toContain('data-testid="my-week-candidates"')
    expect(html).not.toContain('data-testid="my-week-candidates-phone"')
    expect(html).not.toContain('data-testid="my-week-candidates-legend"')
    expect(html).not.toContain('aria-pressed')
  })

  test('lets a member leave indirect work kept from an ended session while its targets load', () => {
    withKeptInput('indirect', { hours: '2' }, () => {
      const html = renderTimeSection(fixtureWeek('draft'))
      expect(html).not.toContain('data-testid="indirect-time-entry-form"')
      expect(html).toMatch(/data-testid="my-week-add-entry"[^]*opens once the Projects you can record it on are loaded[^]*>Cancel</u)
    })
  })
})

/** Question reads in which no Project asks anything. */
const noQuestions: MyWeekQuestionReads = { 'dev-team': { status: 'loaded', forms: [] }, 'core-team': { status: 'loaded', forms: [] } }

/**
 * Renders the member's page for a week.
 *
 * @param overrides - Props that differ from a draft week.
 * @returns Markup.
 */
function renderMyTime(overrides: Partial<MyTimeViewProps> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <MyTimeView
        answerDrafts={{}}
        backHref="/home"
        candidateActions={noCandidateActions}
        createManageHref={(teamId) => createTeamTimeTrackingPath(teamId, 'team-weekly-reports', '2026-11-23')}
        days={myTimeFixtureDays}
        formatters={createTimeTrackingFormatters('en')}
        hasCandidateError={false}
        hasFactsError={false}
        hasLookupError={false}
        hasTimeError={false}
        hasWeekStarted
        history={{ isOpen: false, onToggle: () => undefined, failedTeamNames: [], hasError: false, onRetry: () => undefined, onOpenWeek: () => undefined }}
        indirectTargets={{}}
        isCurrentWeek
        isLoadingFacts={false}
        isSubmitting={false}
        onAnswerDraftChange={() => undefined}
        onMoveWeek={() => undefined}
        onRetry={() => undefined}
        onSaveNotes={async () => 'done'}
        onSubmit={async () => undefined}
        projectNames={{}}
        questionReads={noQuestions}
        t={en}
        timeActions={noTimeActions}
        today={myTimeFixtureToday}
        week={fixtureWeek('draft')}
        workItemOptions={{}}
        {...overrides}
      />
    </MemoryRouter>,
  )
}

describe('MyTimeView', () => {
  test('names the week and sends every Team with one submit', () => {
    const html = renderMyTime()
    expect(html).toContain('>Time and weekly report</h1>')
    expect(html).toContain('Week 48 · ')
    expect(html).toContain('Submits for 開発チーム and コアチーム together')
    // One submit for each layout: the header on a wide screen, the bar on a phone.
    expect(html.match(/workbench-button-primary/gu)).toHaveLength(2)
    expect(html).toContain('請求書の再発行 API の仕様がまだ決まっていません。')
    // Next week moves only away from the current week.
    expect(html).not.toContain(`type="button">${en('timeTracking.week.next')}</button>`)
    expect(renderMyTime({ isCurrentWeek: false })).toContain(`type="button">${en('timeTracking.week.next')}</button>`)
  })

  test('links only the Teams the member manages to their time management', () => {
    const html = renderMyTime()
    expect(html).toContain('href="/teams/core-team/timesheet?week=2026-11-23"')
    expect(html).toContain('Time management of コアチーム')
    expect(html).not.toContain('Time management of 開発チーム')
  })

  test('offers no submit once every Team holds the week', () => {
    const html = renderMyTime({ week: fixtureWeek('submitted', createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams)) })
    expect(html).not.toContain('workbench-button-primary')
    expect(html).not.toContain('data-testid="my-time-submit-bar"')
    // What each Team received stays readable, as stored.
    expect(html).toContain('data-testid="my-time-submitted"')
    expect(html).toContain('What 開発チーム received')
  })

  test('sends only time while the time could not be read again', () => {
    const html = renderMyTime({ hasTimeError: true })
    expect(html).toContain('Submits for 開発チーム and コアチーム together')
    const plan = planMyWeekSubmission(fixtureWeek('draft'), notes, { 'dev-team': 1, 'core-team': 1 })
    expect(plan.reports.length).toBeGreaterThan(0)
    expect(renderMyTime({ hasTimeError: true, week: fixtureWeek('submitted') })).not.toContain('data-testid="my-time-submit-bar"')
  })

  test('sends only time while the member Work Items could not be read', () => {
    const html = renderMyTime({ hasFactsError: true })
    expect(html).toContain(en('timeTracking.myTime.report.factsError'))
    expect(html).toContain('Submits for 開発チーム and コアチーム together')
    const submittedTime = renderMyTime({ hasFactsError: true, week: fixtureWeek('submitted') })
    expect(submittedTime).not.toContain('data-testid="my-time-submit-bar"')
  })

  test('counts the candidates on the time step and says when they could not be read', () => {
    const html = renderMyTime({ week: candidateWeek(), hasCandidateError: true })
    expect(html).toMatch(/data-testid="my-time-step-candidates"[^>]*>5 candidates</u)
    expect(html).toContain(en('timeTracking.myTime.candidates.loadError'))
    expect(renderMyTime()).not.toContain('data-testid="my-time-step-candidates"')
  })

  test('holds the submit while candidates are confirmed and read again', () => {
    const idle = renderMyTime({ week: candidateWeek() })
    const confirming = renderMyTime({ week: candidateWeek(), candidateActions: { ...noCandidateActions, isConfirming: true } })
    expect(idle.match(/<button[^>]*workbench-button-primary[^>]*>/gu)?.every((button) => !button.includes('disabled'))).toBe(true)
    expect(confirming.match(/<button[^>]*workbench-button-primary[^>]*>/gu)?.every((button) => button.includes('disabled'))).toBe(true)
  })

  test('tells how many candidates a submission left out', () => {
    const html = renderMyTime({
      week: candidateWeek(),
      outcome: { weekStart: '2026-11-23', time: { kind: 'submitted', count: 14 }, reports: [], unconfirmedCandidates: 5 },
    })
    expect(html).toMatch(/data-testid="my-time-outcome"[^]*Submitted 14 time entries\.[^]*5 unconfirmed candidates were not submitted\./u)
  })

  test('says unconfirmed candidates may be left when they could not be read', () => {
    const html = renderMyTime({ outcome: { weekStart: '2026-11-23', time: { kind: 'submitted', count: 14 }, reports: [], candidatesUnread: true } })
    expect(html).toContain(en('timeTracking.myTime.outcome.candidatesUnread'))
    expect(renderMyTime({ outcome: { weekStart: '2026-11-23', time: { kind: 'submitted', count: 14 }, reports: [] } }))
      .not.toContain(en('timeTracking.myTime.outcome.candidatesUnread'))
  })

  test('holds the submit while the names of other Work Items in the week load', () => {
    const html = renderMyTime({ isLoadingFacts: true })
    expect(html.match(/<button[^>]*workbench-button-primary[^>]*>/gu)?.every((button) => button.includes('disabled'))).toBe(true)
  })

  test('keeps the time when a Team weekly report could not be read', () => {
    const html = renderMyTime({
      week: fixtureWeek('draft', {
        'dev-team': { status: 'loaded', report: createMyTimeFixtureReport('dev-team') },
        'core-team': { status: 'failed', error: new Error('offline') },
      }),
    })
    expect(html).toContain('Could not load the weekly report of コアチーム.')
    expect(html).toContain('data-testid="my-week-time-table"')
  })
})

/** Billing's questions this week: one required choice, an optional number, and yes or no. */
const billingForm: ProjectWeeklyReportForm = {
  teamId: 'dev-team',
  projectId: 'billing',
  version: 2,
  effectiveFromWeek: '2026-11-23',
  fields: [
    { fieldId: 'risk', label: 'Risk this week', kind: 'select', required: true, options: ['low', 'high'] },
    { fieldId: 'hours', label: 'Hours left', kind: 'number', required: false },
    { fieldId: 'demo', label: 'Ready to demo', kind: 'yes-no', required: false },
  ],
  autoItems: [],
  updatedAt: '2026-11-20T00:00:00.000Z',
  updatedBy: 'manager',
}

/** Answers the Team holds for Billing's version 2. */
const storedBillingAnswers: WeeklyReportProjectAnswers = {
  projectId: 'billing',
  formVersion: 2,
  fields: billingForm.fields.map(({ fieldId, kind, label, options }) => ({ fieldId, kind, label, ...(options ? { options } : {}) })),
  values: { risk: 'low', hours: 12 },
}

/** Question reads in which Billing asks its questions. */
const billingQuestions: MyWeekQuestionReads = { 'dev-team': { status: 'loaded', forms: [billingForm] }, 'core-team': { status: 'loaded', forms: [] } }

describe('myWeekQuestions', () => {
  test('opens a Project with the answers held for the same version until the member types', () => {
    const key = answerDraftKey('dev-team', 'billing', 2)
    expect(readMyWeekAnswerInputs('dev-team', billingForm, {}, [storedBillingAnswers])).toEqual({ risk: 'low', hours: '12' })
    expect(readMyWeekAnswerInputs('dev-team', billingForm, {}, [{ ...storedBillingAnswers, formVersion: 1 }])).toEqual({})
    expect(readMyWeekAnswerInputs('dev-team', billingForm, { [key]: { risk: 'high' } }, [storedBillingAnswers])).toEqual({ risk: 'high' })
  })

  test('drops answers typed for an earlier version of the form', () => {
    const typedForOne = { [answerDraftKey('dev-team', 'billing', 1)]: { risk: 'high' } }
    expect(readMyWeekAnswerInputs('dev-team', billingForm, typedForOne, [])).toEqual({})
    expect(readMyWeekAnswerInputs('dev-team', { ...billingForm, version: 1 }, typedForOne, [])).toEqual({ risk: 'high' })
  })

  test('measures the answers with their questions copied in, as the server stores them', () => {
    const answers = [{ projectId: 'billing', formVersion: 2, values: { risk: 'low', hours: 12 } }]
    expect(measureStoredProjectAnswers([billingForm], answers)).toBe(new TextEncoder().encode(JSON.stringify([storedBillingAnswers])).length)
  })

  test('reads number text as a number and leaves out empty answers', () => {
    const drafts = { [answerDraftKey('dev-team', 'billing', 2)]: { risk: 'high', hours: ' 3.5 ', demo: false } }
    expect(checkMyWeekAnswers('dev-team', billingForm, drafts)).toEqual({
      ok: true,
      input: { projectId: 'billing', formVersion: 2, values: { risk: 'high', hours: 3.5, demo: false } },
    })
    expect(checkMyWeekAnswers('dev-team', { ...billingForm, fields: billingForm.fields.slice(1) }, {})).toEqual({ ok: true })
  })

  test('marks a required question left empty and an answer that does not fit', () => {
    expect(checkMyWeekAnswers('dev-team', billingForm, {}).ok).toBe(false)
    expect(readMyWeekAnswerProblems(billingForm, { hours: 'many' })).toEqual({ risk: 'missing', hours: 'invalid' })
    expect(readMyWeekAnswerProblems(billingForm, { risk: 'low', hours: '' })).toEqual({})
  })

  test('reads no inherited property as an answer', () => {
    const form = { ...billingForm, fields: [{ fieldId: 'constructor', label: 'Notes', kind: 'short-text' as const, required: false }] }
    expect(checkMyWeekAnswers('dev-team', form, { [answerDraftKey('dev-team', 'billing', 2)]: {} })).toEqual({ ok: true })
    expect(readMyWeekAnswerProblems(form, {})).toEqual({})
  })

  test('compares stored and sent answers by value', () => {
    const sent = { projectId: 'billing', formVersion: 2, values: { hours: 12, risk: 'low' } }
    expect(sameProjectAnswers([storedBillingAnswers], [sent])).toBe(true)
    expect(sameProjectAnswers([storedBillingAnswers], [{ ...sent, values: { risk: 'high' } }])).toBe(false)
    expect(sameProjectAnswers([storedBillingAnswers], [{ ...sent, formVersion: 3 }])).toBe(false)
    expect(sameProjectAnswers([], [sent])).toBe(false)
  })
})

describe('planMyWeekSubmission with Project questions', () => {
  const revisions = { 'dev-team': 1, 'core-team': 1 }

  test('waits for the questions, and names a Team whose questions could not be read', () => {
    const loading = planMyWeekSubmission(fixtureWeek('draft'), notes, revisions, { reads: undefined, drafts: {} })
    expect(loading.reports).toEqual([])
    expect(loading.unreadTeamIds).toEqual([])
    const failed = planMyWeekSubmission(fixtureWeek('draft'), notes, revisions, {
      reads: { ...billingQuestions, 'core-team': { status: 'failed', error: new Error('offline') } },
      drafts: { [answerDraftKey('dev-team', 'billing', 2)]: { risk: 'low' } },
    })
    expect(failed.reports.map((report) => report.teamId)).toEqual(['dev-team'])
    expect(failed.unreadTeamIds).toEqual(['core-team'])
  })

  test('holds a Team report until its required questions are answered, while time still goes', () => {
    const plan = planMyWeekSubmission(fixtureWeek('draft'), notes, revisions, { reads: billingQuestions, drafts: {} })
    expect(plan.answerProblems).toEqual([{ kind: 'answer', teamId: 'dev-team', projectId: 'billing', message: '"risk" must be answered.' }])
    expect(plan.reports.map((report) => report.teamId)).toEqual(['core-team'])
    expect(plan.entries).toHaveLength(14)
  })

  test('holds answers to a week that has not started in the Workspace, but not a report without answers', () => {
    const drafts = { [answerDraftKey('dev-team', 'billing', 2)]: { risk: 'low' } }
    const plan = planMyWeekSubmission(fixtureWeek('draft'), notes, revisions, { reads: billingQuestions, drafts, hasWeekStarted: false })
    expect(plan.answerProblems).toEqual([{ kind: 'not-started', teamId: 'dev-team', message: 'Project questions can be answered once their week has started.' }])
    expect(plan.reports.map((report) => report.teamId)).toEqual(['core-team'])
    const html = renderToStaticMarkup(
      <MyWeekProjectQuestions
        blockedTeamNames={[]}
        disabled={false}
        drafts={drafts}
        failedTeamNames={[]}
        groups={[{ teamId: 'dev-team', teamName: '開発チーム', forms: [billingForm], stored: [], submissionCount: 0 }]}
        isLoading={false}
        notStartedTeamNames={['開発チーム']}
        onChange={() => undefined}
        onRetry={() => undefined}
        oversizedTeamNames={[]}
        projectNames={{}}
        t={en}
      />,
    )
    expect(html).toContain('Answers for 開発チーム can be submitted once this week starts.')
  })

  test('holds a Team report that answers more Projects than one report may', () => {
    const forms = Array.from({ length: WEEKLY_REPORT_MAX_PROJECT_ANSWERS + 1 }, (_, index) => ({ ...billingForm, projectId: `p${index}` }))
    const drafts = Object.fromEntries(forms.map((form) => [answerDraftKey('dev-team', form.projectId, 2), { risk: 'low' }]))
    const plan = planMyWeekSubmission(fixtureWeek('draft'), notes, revisions, {
      reads: { ...billingQuestions, 'dev-team': { status: 'loaded', forms } },
      drafts,
    })
    expect(plan.answerProblems).toEqual([{ kind: 'too-large', teamId: 'dev-team', message: `At most ${WEEKLY_REPORT_MAX_PROJECT_ANSWERS} Projects may be answered in one report.` }])
    expect(plan.reports.map((report) => report.teamId)).toEqual(['core-team'])
  })

  test('holds a Team report whose answers together are larger than the server keeps', () => {
    // Each answer fits on its own; six of them, three bytes a character, do not fit together.
    const fieldIds = ['a', 'b', 'c', 'd', 'e', 'f']
    const notesForm: ProjectWeeklyReportForm = {
      ...billingForm,
      fields: fieldIds.map((fieldId) => ({ fieldId, label: `Notes ${fieldId}`, kind: 'long-text' as const, required: false })),
    }
    const longNotes = 'あ'.repeat(WEEKLY_REPORT_NOTE_MAX_LENGTH)
    expect(fieldIds.length * longNotes.length * 3).toBeGreaterThan(WEEKLY_REPORT_MAX_PROJECT_ANSWERS_BYTES)
    const plan = planMyWeekSubmission(fixtureWeek('draft'), notes, revisions, {
      reads: { ...billingQuestions, 'dev-team': { status: 'loaded', forms: [notesForm] } },
      drafts: { [answerDraftKey('dev-team', 'billing', 2)]: Object.fromEntries(fieldIds.map((fieldId) => [fieldId, longNotes])) },
    })
    expect(plan.answerProblems).toHaveLength(1)
    expect(plan.answerProblems[0]?.kind).toBe('too-large')
    expect(plan.reports.map((report) => report.teamId)).toEqual(['core-team'])
    const html = renderToStaticMarkup(
      <MyWeekProjectQuestions
        blockedTeamNames={[]}
        disabled={false}
        drafts={{}}
        failedTeamNames={[]}
        groups={[{ teamId: 'dev-team', teamName: '開発チーム', forms: [notesForm], stored: [], submissionCount: 0 }]}
        isLoading={false}
        notStartedTeamNames={[]}
        onChange={() => undefined}
        onRetry={() => undefined}
        oversizedTeamNames={['開発チーム']}
        projectNames={{}}
        t={en}
      />,
    )
    expect(html).toContain('The answers for 開発チーム are too many or too long to submit together.')
  })

  test('sends the answers with the report and skips a report whose answers the Team already holds', () => {
    const drafts = { [answerDraftKey('dev-team', 'billing', 2)]: { risk: 'high', hours: '' } }
    const plan = planMyWeekSubmission(fixtureWeek('draft'), notes, revisions, { reads: billingQuestions, drafts })
    expect(plan.reports.find((report) => report.teamId === 'dev-team')?.request.projectAnswers).toEqual([
      { projectId: 'billing', formVersion: 2, values: { risk: 'high' } },
    ])
    expect(plan.reports.find((report) => report.teamId === 'core-team')?.request.projectAnswers).toEqual([])

    const submittedReads = createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams)
    const devRead = submittedReads['dev-team']
    if (devRead?.status !== 'loaded' || !devRead.report.submission) throw new Error('fixture')
    const withAnswers: MyWeekReportReads = {
      ...submittedReads,
      'dev-team': { status: 'loaded', report: { ...devRead.report, submission: { ...devRead.report.submission, projectAnswers: [storedBillingAnswers] } } },
    }
    const submitted = fixtureWeek('submitted', withAnswers)
    const unchanged = planMyWeekSubmission(submitted, notes, { 'dev-team': 2, 'core-team': 2 }, { reads: billingQuestions, drafts: {} })
    expect(unchanged.reports).toEqual([])
    expect(isMyWeekReportSubmitted(submitted, unchanged)).toBe(true)
    const changed = planMyWeekSubmission(submitted, notes, { 'dev-team': 2, 'core-team': 2 }, {
      reads: billingQuestions,
      drafts: { [answerDraftKey('dev-team', 'billing', 2, 1)]: { risk: 'high', hours: '12' } },
    })
    expect(changed.reports.map((report) => report.teamId)).toEqual(['dev-team'])
    // Answers typed before the Team took the version now stored give way to it.
    const typedBefore = planMyWeekSubmission(submitted, notes, { 'dev-team': 2, 'core-team': 2 }, {
      reads: billingQuestions,
      drafts: { [answerDraftKey('dev-team', 'billing', 2, 0)]: { risk: 'high' } },
    })
    expect(typedBefore.reports).toEqual([])
    // A Project the member no longer answers for keeps its answers in the earlier versions only.
    const leftBilling = planMyWeekSubmission(submitted, notes, { 'dev-team': 2, 'core-team': 2 }, {
      reads: { ...billingQuestions, 'dev-team': { status: 'loaded', forms: [] } },
      drafts: {},
    })
    expect(leftBilling.reports).toEqual([])
  })
})

describe('Project questions on the page', () => {
  test('asks the questions under the Project name and holds the submit until required ones are answered', () => {
    const html = renderMyTime({ questionReads: billingQuestions, projectNames: { 'dev-team': { billing: 'Billing' } } })
    expect(html).toContain('Project questions')
    expect(html).toContain('Billing</legend>')
    expect(html).toContain('Risk this week')
    expect(html).toContain('>Required</span>')
    expect(html).toContain('Answer the required questions or fix the answers to submit the weekly report to 開発チーム.')
    expect(html.match(/<button[^>]*workbench-button-primary[^>]*>/gu)?.every((button) => button.includes('disabled'))).toBe(true)
  })

  test('lets an optional yes or no question go unanswered again, and waits for the Team report', () => {
    const html = renderMyTime({ questionReads: billingQuestions, projectNames: { 'dev-team': { billing: 'Billing' } } })
    expect(html).toContain('No answer')
    const loading = renderMyTime({
      questionReads: billingQuestions,
      // The dev team's report is still being read.
      week: fixtureWeek('draft', Object.fromEntries(Object.entries(myTimeFixtureDraftReads).filter(([teamId]) => teamId !== 'dev-team'))),
    })
    expect(loading).not.toContain('Risk this week')
  })

  test('names a Team whose questions could not be read and holds the submit while they load', () => {
    const failed = renderMyTime({ questionReads: { ...noQuestions, 'core-team': { status: 'failed', error: new Error('offline') } } })
    expect(failed).toContain('Could not load the Project questions of コアチーム.')
    expect(failed).not.toContain('Could not load the weekly report')
    const loading = renderMyTime({ questionReads: undefined })
    expect(loading).toContain('Loading the Project questions…')
    expect(loading.match(/<button[^>]*workbench-button-primary[^>]*>/gu)?.every((button) => button.includes('disabled'))).toBe(true)
  })

  test('shows submitted answers under the questions as asked', () => {
    const read = createMyTimeFixtureSubmittedReads(fixtureWeek('draft').teams)['dev-team']
    if (read?.status !== 'loaded' || !read.report.submission) throw new Error('fixture')
    const html = renderToStaticMarkup(
      <SubmittedWeeklyReport
        formatters={createTimeTrackingFormatters('en')}
        projectNames={{ billing: 'Billing' }}
        submission={{
          ...read.report.submission,
          projectAnswers: [{
            ...storedBillingAnswers,
            fields: [...storedBillingAnswers.fields, { fieldId: 'constructor', label: 'Anything else', kind: 'short-text' }],
            values: { risk: 'low', demo: true },
          }],
        }}
        t={en}
      />,
    )
    expect(html).toContain('Answers to Project questions')
    expect(html).toContain('<h5 class="text-sm font-semibold text-[var(--workbench-text)]">Billing</h5>')
    expect(html).toContain('Risk this week')
    expect(html).toContain('>low</dd>')
    expect(html).toContain('>Yes</dd>')
    expect(html).not.toContain('Hours left')
    expect(html).not.toContain('Anything else')
  })
})
