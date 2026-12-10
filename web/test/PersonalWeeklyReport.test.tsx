import { afterEach, describe, expect, test } from 'bun:test'
import { createWeeklyReportDraftSaveQueue, type WeeklyReportDraftTarget } from '../src/features/time-tracking/mutations/weeklyReportDraftSaveQueue'
import { createDefaultDueDateWorkItemSchedule, type TimeEntry } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  createTimeEntryFixture,
  createWorkItemFixture,
  timeTrackingFixtureEntries,
  timeTrackingFixtureWeekStart,
  teamWeeklyReportFixtureMembers,
  weeklyReportFixtureSubmission,
  weeklyReportFixtureWorkItems,
} from '../src/features/time-tracking/fixtures'
import type { MyWeekReportReads } from '../src/features/time-tracking/model/myWeek'
import { buildPersonalWeeklyReport, toSubmitWeeklyReportRequest } from '../src/features/time-tracking/model/personalWeeklyReport'
import { getTeamWeeklyReportStatus } from '../src/features/time-tracking/api/weeklyReports'
import {
  selectWeeklyReportSubmission,
  weeklyReportSubmissionContent,
} from '../src/features/time-tracking/mutations/pendingWeeklyReportSubmission'
import { createWeekPeriod } from '../src/features/time-tracking/model/timePeriod'
import {
  loadSavedWeeklyReportNotes,
  planWeeklyReportNotesSave,
  readWeeklyReportNotesBase,
  reconcileWeeklyReportEditor,
} from '../src/features/time-tracking/model/weeklyReportNotesEditor'
import { SubmittedWeeklyReport } from '../src/features/time-tracking/ui/SubmittedWeeklyReport'
import { TeamWeeklyReports } from '../src/features/time-tracking/ui/TeamWeeklyReports'
import { createTimeTrackingFormatters } from '../src/features/time-tracking/ui/timeTrackingText'
import { createTranslator } from '../src/shared/i18n/i18n'

const week = createWeekPeriod(timeTrackingFixtureWeekStart)
/** Saved report of a week nothing was saved for. */
const savedReport = { teamId: 'core-team', memberKey: 'demo@example.com', weekStart: timeTrackingFixtureWeekStart, submissionCount: 0 }

/**
 * Returns an ISO instant at a whole local hour of a date.
 *
 * @param date - Local `YYYY-MM-DD` date.
 * @param hour - Local hour.
 * @returns ISO instant.
 */
function readLocalHourIso(date: string, hour: number): string {
  const [year, month, day] = date.split('-').map(Number)
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1, hour).toISOString()
}
const en = createTranslator('en')
const ja = createTranslator('ja')

/**
 * Creates a timed entry that starts at a whole local hour.
 *
 * @param id - Entry identifier.
 * @param workItemId - Work Item the time was recorded against.
 * @param date - Local `YYYY-MM-DD` date.
 * @param hour - Local start hour.
 * @param minutes - Duration in minutes.
 * @returns Time entry.
 */
function createLocalEntry(id: string, workItemId: string, date: string, hour: number, minutes: number) {
  const startAt = readLocalHourIso(date, hour)
  return createTimeEntryFixture({
    id,
    workItemId,
    startAt,
    endAt: new Date(Date.parse(startAt) + minutes * 60_000).toISOString(),
    durationMinutes: minutes,
  })
}

describe('buildPersonalWeeklyReport', () => {
  test('sorts the member Work Items into completed, started, overdue, and upcoming', () => {
    const report = buildPersonalWeeklyReport({
      weekDays: week.days,
      today: '2026-11-13',
      workItems: weeklyReportFixtureWorkItems,
      entries: timeTrackingFixtureEntries,
    })

    expect(report.weekStart).toBe('2026-11-09')
    expect(report.weekEnd).toBe('2026-11-15')
    expect(report.completed.map((item) => item.id)).toEqual(['onboarding'])
    expect(report.started.map((item) => item.id)).toEqual(['pricing'])
    expect(report.overdue.map((item) => item.id)).toEqual(['invoice'])
    expect(report.upcoming.map((item) => item.id)).toEqual(['survey', 'pricing'])
  })

  test('totals the recorded minutes per Work Item and attaches them to the items', () => {
    const report = buildPersonalWeeklyReport({
      weekDays: week.days,
      today: '2026-11-13',
      workItems: weeklyReportFixtureWorkItems,
      entries: [
        createLocalEntry('a', 'onboarding', '2026-11-10', 9, 90),
        createLocalEntry('b', 'onboarding', '2026-11-11', 9, 30),
        createLocalEntry('c', 'other-team-item', '2026-11-12', 9, 45),
      ],
      workItemTitles: { 'other-team-item': 'Review a teammate task' },
    })

    expect(report.totalMinutes).toBe(165)
    expect(report.completed[0]?.minutes).toBe(120)
    expect(report.time).toEqual([
      { workItemId: 'onboarding', title: 'Reduce onboarding friction', minutes: 120 },
      { workItemId: 'other-team-item', title: 'Review a teammate task', minutes: 45 },
    ])
  })

  test('counts only the minutes inside the week, like the timesheet', () => {
    const report = buildPersonalWeeklyReport({
      weekDays: week.days,
      today: '2026-11-13',
      workItems: [],
      entries: [
        // Starts on the previous Sunday and runs into Monday, so only Monday's part is counted.
        createTimeEntryFixture({
          id: 'overnight',
          startAt: readLocalHourIso('2026-11-08', 23),
          endAt: readLocalHourIso('2026-11-09', 1),
          durationMinutes: 120,
        }),
      ],
    })

    expect(report.totalMinutes).toBe(60)
    // The Work Item is not among those read, so it is named by its identifier and marked unresolved.
    expect(report.time).toEqual([{ workItemId: 'onboarding', title: 'onboarding', minutes: 60, unresolved: true }])
  })

  test('counts a due date as overdue only once it is before today in the current week', () => {
    const dueToday = createWorkItemFixture({
      id: 'due-today',
      title: 'Due today',
      dueDate: '2026-11-11',
      schedule: createDefaultDueDateWorkItemSchedule('2026-11-11'),
    })
    const current = buildPersonalWeeklyReport({ weekDays: week.days, today: '2026-11-11', workItems: [dueToday], entries: [] })
    expect(current.overdue).toEqual([])
    expect(current.upcoming.map((item) => item.id)).toEqual(['due-today'])

    // A past week is judged at its end, so an item due inside it and still open is overdue.
    const past = buildPersonalWeeklyReport({ weekDays: week.days, today: '2026-12-01', workItems: [dueToday], entries: [] })
    expect(past.overdue.map((item) => item.id)).toEqual(['due-today'])
  })

  test('leaves out completed, canceled, archived, and far-future items from the open sections', () => {
    const report = buildPersonalWeeklyReport({
      weekDays: week.days,
      today: '2026-11-13',
      workItems: [
        createWorkItemFixture({ id: 'canceled', title: 'Canceled', statusCategory: 'canceled', dueDate: '2026-11-01', schedule: createDefaultDueDateWorkItemSchedule('2026-11-01') }),
        createWorkItemFixture({ id: 'old-done', title: 'Done earlier', statusCategory: 'completed', actualEndDate: '2026-11-02' }),
        createWorkItemFixture({ id: 'archived', title: 'Archived', archivedAt: '2026-11-10T00:00:00.000Z', statusCategory: 'started' }),
        createWorkItemFixture({ id: 'later', title: 'Later', dueDate: '2026-12-20', schedule: createDefaultDueDateWorkItemSchedule('2026-12-20') }),
      ],
      entries: [],
    })

    expect(report.completed).toEqual([])
    expect(report.started).toEqual([])
    expect(report.overdue).toEqual([])
    expect(report.upcoming).toEqual([])
  })
})

describe('reconcileWeeklyReportEditor', () => {
  /**
   * Builds the stored reports of both Teams, each with notes at a revision.
   *
   * @param core - Revision and reflection saved in the core Team.
   * @param dev - Revision and reflection saved in the dev Team.
   * @returns Stored reports keyed by Team ID.
   */
  const reads = (core: [number, string, string], dev: [number, string, string]): MyWeekReportReads => ({
    'core-team': { status: 'loaded', report: saved('core-team', ...core) },
    'dev-team': { status: 'loaded', report: saved('dev-team', ...dev) },
  })

  /**
   * Builds one Team's saved report with notes at a revision.
   *
   * @param teamId - Team ID.
   * @param revision - Saved revision.
   * @param reflection - Saved reflection.
   * @param updatedAt - When the draft was saved.
   * @returns Saved report.
   */
  function saved(teamId: string, revision: number, reflection: string, updatedAt: string) {
    return {
      ...savedReport,
      teamId,
      draft: { revision, updatedAt, notes: { issues: '', reflection } },
    }
  }

  test('starts from the most recently saved draft across Teams', () => {
    const state = reconcileWeeklyReportEditor(undefined, reads([1, 'Older', '2026-11-13T09:00:00.000Z'], [3, 'Newer', '2026-11-13T10:00:00.000Z']))
    expect(state.notes.reflection).toBe('Newer')
    expect(state.base.revisions).toEqual({ 'core-team': 1, 'dev-team': 3 })
  })

  test('follows notes saved elsewhere while nothing is typed', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'Mine', '2026-11-13T09:00:00.000Z'], [1, 'Mine', '2026-11-13T09:00:00.000Z']))
    const next = reconcileWeeklyReportEditor(first, reads([2, 'From another tab', '2026-11-13T11:00:00.000Z'], [1, 'Mine', '2026-11-13T09:00:00.000Z']))
    expect(next.notes.reflection).toBe('From another tab')
    expect(next.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
  })

  test('keeps typed notes tied to the revisions they started from when another tab saves', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'Mine', '2026-11-13T09:00:00.000Z'], [1, 'Mine', '2026-11-13T09:00:00.000Z']))
    const typing = { ...first, notes: { issues: '', reflection: 'Mine, edited' } }
    const next = reconcileWeeklyReportEditor(typing, reads([2, 'From another tab', '2026-11-13T11:00:00.000Z'], [1, 'Mine', '2026-11-13T09:00:00.000Z']))
    expect(next.notes.reflection).toBe('Mine, edited')
    expect(next.base.revisions).toEqual({ 'core-team': 1, 'dev-team': 1 })
  })

  test('moves to the revisions its own save produced, even after more typing', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'Mine', '2026-11-13T09:00:00.000Z'], [1, 'Mine', '2026-11-13T09:00:00.000Z']))
    const sent = { issues: '', reflection: 'Mine, edited' }
    const typing = { ...first, sent, notes: { issues: '', reflection: 'Mine, edited and more' } }
    const next = reconcileWeeklyReportEditor(typing, reads([2, 'Mine, edited', '2026-11-13T11:00:00.000Z'], [2, 'Mine, edited', '2026-11-13T11:00:00.000Z']))
    expect(next.notes.reflection).toBe('Mine, edited and more')
    expect(next.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 2 })
  })

  test('takes notes another tab saves back to this editor\'s earlier save for a save elsewhere', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'A', '2026-11-13T09:00:00.000Z'], [1, 'A', '2026-11-13T09:00:00.000Z']))
    const sent = { issues: '', reflection: 'B' }
    const own = reconcileWeeklyReportEditor({ ...first, sent, notes: sent }, reads([2, 'B', '2026-11-13T10:00:00.000Z'], [2, 'B', '2026-11-13T10:00:00.000Z']))
    const followed = reconcileWeeklyReportEditor(own, reads([3, 'C', '2026-11-13T11:00:00.000Z'], [3, 'C', '2026-11-13T11:00:00.000Z']))
    expect(followed.notes.reflection).toBe('C')
    expect(followed.sent).toBeUndefined()
    const typing = { ...followed, notes: { issues: '', reflection: 'D' } }
    const restored = reconcileWeeklyReportEditor(typing, reads([4, 'B', '2026-11-13T12:00:00.000Z'], [4, 'B', '2026-11-13T12:00:00.000Z']))
    // The typed notes stay tied to the revisions they started from, so the member chooses.
    expect(restored.notes.reflection).toBe('D')
    expect(restored.base.revisions).toEqual({ 'core-team': 3, 'dev-team': 3 })
  })

  test('moves only the Teams that took its own save when another Team holds a save from elsewhere', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'A', '2026-11-13T09:00:00.000Z'], [1, 'A', '2026-11-13T09:00:00.000Z']))
    const sent = { issues: '', reflection: 'B' }
    const typing = { ...first, sent, notes: { issues: '', reflection: 'D' } }
    // The core Team took this editor's save; the dev Team refused it after another tab saved there.
    const next = reconcileWeeklyReportEditor(typing, reads([2, 'B', '2026-11-13T11:00:00.000Z'], [2, 'From another tab', '2026-11-13T10:00:00.000Z']))
    expect(next.notes.reflection).toBe('D')
    expect(next.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
    expect(next.base.notes.reflection).toBe('A')
    expect(next.sent).toEqual(sent)
  })

  test('keeps a Team saved elsewhere for the member to choose though its own later save matches the typing', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'A', '2026-11-13T09:00:00.000Z'], [1, 'A', '2026-11-13T09:00:00.000Z']))
    const sent = { issues: '', reflection: 'B' }
    // Nothing was typed after the save; the core Team took it after the dev Team took C elsewhere.
    const next = reconcileWeeklyReportEditor({ ...first, sent, notes: sent }, reads([2, 'B', '2026-11-13T11:00:00.000Z'], [2, 'C', '2026-11-13T10:00:00.000Z']))
    expect(next.notes.reflection).toBe('B')
    expect(next.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
    // Later reads, including one where the dev Team cannot be read, keep the dev Team held back.
    const reread = reconcileWeeklyReportEditor(next, reads([2, 'B', '2026-11-13T11:00:00.000Z'], [2, 'C', '2026-11-13T10:00:00.000Z']))
    expect(reread.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
    const failed = reconcileWeeklyReportEditor(reread, {
      'core-team': reread.known['core-team'],
      'dev-team': { status: 'failed', error: new Error('offline') },
    })
    expect(failed.notes.reflection).toBe('B')
    expect(failed.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
  })

  test('keeps a held-back Team for the member to choose after the typing returns to the notes it started from', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'A', '2026-11-13T09:00:00.000Z'], [1, 'A', '2026-11-13T09:00:00.000Z']))
    const sent = { issues: '', reflection: 'B' }
    // The member saved B and then typed back to A while the save ran.
    const next = reconcileWeeklyReportEditor({ ...first, sent, notes: { issues: '', reflection: 'A' } }, reads([2, 'B', '2026-11-13T11:00:00.000Z'], [2, 'C', '2026-11-13T10:00:00.000Z']))
    expect(next.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
    const reread = reconcileWeeklyReportEditor(next, reads([2, 'B', '2026-11-13T11:00:00.000Z'], [2, 'C', '2026-11-13T10:00:00.000Z']))
    expect(reread.notes.reflection).toBe('A')
    expect(reread.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
    const failed = reconcileWeeklyReportEditor(reread, {
      'core-team': reread.known['core-team'],
      'dev-team': { status: 'failed', error: new Error('offline') },
    })
    expect(failed.notes.reflection).toBe('A')
    expect(failed.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 1 })
  })

  test('loading the saved notes ends the tie to its own earlier save', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'A', '2026-11-13T09:00:00.000Z'], [1, 'A', '2026-11-13T09:00:00.000Z']))
    const sent = { issues: '', reflection: 'B' }
    const held = reconcileWeeklyReportEditor({ ...first, sent, notes: sent }, reads([2, 'B', '2026-11-13T10:00:00.000Z'], [2, 'C', '2026-11-13T11:00:00.000Z']))
    const loaded = loadSavedWeeklyReportNotes(held)
    expect(loaded.notes.reflection).toBe('C')
    expect(loaded.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 2 })
    expect(loaded.sent).toBeUndefined()
    expect(loaded.heldBack).toBeUndefined()
    // The member types D; another tab then saves B into the dev Team, which is not this editor's save.
    const next = reconcileWeeklyReportEditor({ ...loaded, notes: { issues: '', reflection: 'D' } }, reads([2, 'B', '2026-11-13T10:00:00.000Z'], [3, 'B', '2026-11-13T12:00:00.000Z']))
    expect(next.notes.reflection).toBe('D')
    expect(next.base.revisions).toEqual({ 'core-team': 2, 'dev-team': 2 })
  })

  test('keeps typed notes across a reread of the same revisions', () => {
    const first = reconcileWeeklyReportEditor(undefined, reads([1, 'Mine', '2026-11-13T09:00:00.000Z'], [1, 'Mine', '2026-11-13T09:00:00.000Z']))
    const typing = { ...first, notes: { issues: 'Blocked', reflection: 'Mine' } }
    const next = reconcileWeeklyReportEditor(typing, reads([1, 'Mine', '2026-11-13T09:00:00.000Z'], [1, 'Mine', '2026-11-13T09:00:00.000Z']))
    expect(next.notes.issues).toBe('Blocked')
    expect(next.base.revisions).toEqual({ 'core-team': 1, 'dev-team': 1 })
  })
})

describe('readWeeklyReportNotesBase', () => {
  test('leaves out a Team whose report could not be read and starts empty without drafts', () => {
    const base = readWeeklyReportNotesBase({
      'core-team': { status: 'loaded', report: savedReport },
      'dev-team': { status: 'failed', error: new Error('offline') },
    })
    expect(base).toEqual({ revisions: { 'core-team': 0 }, notes: { issues: '', reflection: '' } })
  })
})

describe('reconcileWeeklyReportEditor after a failed read', () => {
  test('keeps the notes and revision a Team last returned when its read now fails', () => {
    const draft = { revision: 3, updatedAt: '2026-11-13T09:00:00.000Z', notes: { issues: 'Newest', reflection: '' } }
    const first = reconcileWeeklyReportEditor(undefined, {
      'dev-team': { status: 'loaded', report: { ...savedReport, teamId: 'dev-team', draft } },
    })
    const next = reconcileWeeklyReportEditor(first, { 'dev-team': { status: 'failed', error: new Error('offline') } })
    expect(next.notes).toEqual({ issues: 'Newest', reflection: '' })
    expect(next.base.revisions).toEqual({ 'dev-team': 3 })
  })
})

describe('planWeeklyReportNotesSave', () => {
  test('saves only into Teams whose draft differs, expecting the revision the edit started from', () => {
    const notes = { issues: 'Blocked', reflection: '' }
    const plan = planWeeklyReportNotesSave({
      'core-team': { status: 'loaded', report: { ...savedReport, draft: { revision: 2, updatedAt: '2026-11-13T09:00:00.000Z', notes: { issues: 'Blocked ', reflection: '' } } } },
      'dev-team': { status: 'loaded', report: { ...savedReport, teamId: 'dev-team', draft: { revision: 4, updatedAt: '2026-11-13T09:00:00.000Z', notes: { issues: '', reflection: '' } } } },
      'ops-team': { status: 'failed', error: new Error('offline') },
    }, notes, { 'dev-team': 3 })
    expect(plan).toEqual([{ teamId: 'dev-team', expectedRevision: 3 }])
  })

  test('names every Team while a save is in flight, so notes changed back still reach the queue', () => {
    const notes = { issues: 'A', reflection: '' }
    const reads = {
      'dev-team': { status: 'loaded' as const, report: { ...savedReport, teamId: 'dev-team', draft: { revision: 4, updatedAt: '2026-11-13T09:00:00.000Z', notes } } },
    }
    expect(planWeeklyReportNotesSave(reads, notes, { 'dev-team': 4 })).toEqual([])
    expect(planWeeklyReportNotesSave(reads, notes, { 'dev-team': 4 }, true)).toEqual([{ teamId: 'dev-team', expectedRevision: 4 }])
  })
})

describe('toSubmitWeeklyReportRequest', () => {
  test('sends only Work Item IDs and minutes with trimmed notes', () => {
    const report = buildPersonalWeeklyReport({
      weekDays: week.days,
      today: '2026-11-13',
      workItems: weeklyReportFixtureWorkItems,
      entries: timeTrackingFixtureEntries,
    })
    const request = toSubmitWeeklyReportRequest(report, { issues: ' Blocked ', reflection: '' }, {
      timeIsPartial: true,
      expectedSubmissionCount: 1,
      expectedRevision: 3,
    })

    expect(request.expectedSubmissionCount).toBe(1)
    expect(request.expectedRevision).toBe(3)
    expect(request.timeIsPartial).toBe(true)
    expect(request.notes).toEqual({ issues: 'Blocked', reflection: '' })
    expect(request.sections.completed).toEqual(report.completed.map((item) => ({ workItemId: item.id, minutes: item.minutes })))
    expect(JSON.stringify(request)).not.toContain('Reduce onboarding friction')
    expect(request.totalMinutes).toBe(report.totalMinutes)
  })

  test('sends indirect work per work category instead of as Work Items', () => {
    const meeting: TimeEntry = { ...createLocalEntry('meeting', 'unused', '2026-11-10', 9, 45), category: 'meeting' }
    delete meeting.workItemId
    const report = buildPersonalWeeklyReport({
      weekDays: week.days,
      today: '2026-11-13',
      workItems: weeklyReportFixtureWorkItems,
      entries: [...timeTrackingFixtureEntries, meeting],
      indirectTitle: (category) => `Indirect: ${category ?? 'none'}`,
    })
    expect(report.time).toContainEqual({ workItemId: 'indirect:meeting', title: 'Indirect: meeting', minutes: 45, indirect: true, category: 'meeting' })

    const request = toSubmitWeeklyReportRequest(report, { issues: '', reflection: '' }, {
      timeIsPartial: false,
      expectedSubmissionCount: 0,
      expectedRevision: 0,
    })

    expect(request.indirectTime).toEqual([{ category: 'meeting', minutes: 45 }])
    expect(request.time.map((row) => row.workItemId)).not.toContain('indirect:meeting')
    expect(request.totalMinutes).toBe(report.totalMinutes)
  })
})

describe('selectWeeklyReportSubmission', () => {
  const report = buildPersonalWeeklyReport({
    weekDays: week.days,
    today: '2026-11-13',
    workItems: weeklyReportFixtureWorkItems,
    entries: timeTrackingFixtureEntries,
  })
  const first = toSubmitWeeklyReportRequest(report, { issues: 'Blocked', reflection: '' }, {
    timeIsPartial: false,
    expectedSubmissionCount: 0,
    expectedRevision: 1,
  })
  const pending = { scope: 'submit:core-team:2026-11-09', content: weeklyReportSubmissionContent(first), input: first }

  test('retries a submission with a lost response as first sent, even after a refresh read new counts', () => {
    const refreshed = { ...first, expectedSubmissionCount: 1, expectedRevision: 2 }
    expect(selectWeeklyReportSubmission(pending, pending.scope, refreshed)).toBe(first)
  })

  test('sends changed content, or content for another week, as a new submission', () => {
    const edited = { ...first, expectedSubmissionCount: 1, expectedRevision: 2, notes: { issues: 'Unblocked', reflection: '' } }
    expect(selectWeeklyReportSubmission(pending, pending.scope, edited)).toBe(edited)
    const answered = { ...first, projectAnswers: [{ projectId: 'refero', formVersion: 1, values: { risk: 'low' } }] }
    expect(selectWeeklyReportSubmission(pending, pending.scope, answered)).toBe(answered)
    expect(selectWeeklyReportSubmission(pending, 'submit:core-team:2026-11-16', first)).toBe(first)
    expect(selectWeeklyReportSubmission(null, pending.scope, first)).toBe(first)
  })
})

describe('SubmittedWeeklyReport', () => {
  test('shows a task the reader cannot view without its name', () => {
    const html = renderToStaticMarkup(
      <SubmittedWeeklyReport formatters={createTimeTrackingFormatters('ja')} submission={weeklyReportFixtureSubmission} t={ja} />,
    )

    expect(html).toContain('Reduce onboarding friction')
    expect(html).toContain('閲覧権限のないタスク')
    expect(html).toContain('Waiting for the pricing review.')
    // Indirect work is listed by its work category.
    expect(html).toContain('間接作業・会議')
  })
})

describe('TeamWeeklyReports', () => {
  test('counts the submitted members and explains a refusal', () => {
    const props = {
      formatters: createTimeTrackingFormatters('en'),
      week,
      memberNames: { 'sato@example.com': 'Sato' },
      hasLoadError: false,
      selectedMemberKey: 'sato@example.com',
      selectedReport: { teamId: 'core-team', memberKey: 'sato@example.com', weekStart: timeTrackingFixtureWeekStart, submissionCount: 0 },
      hasSelectedReportError: false,
      onSelectMember: () => undefined,
      onMoveWeek: () => undefined,
      onRetry: () => undefined,
      onRetrySelectedReport: () => undefined,
      t: en,
    }
    const listed = renderToStaticMarkup(<TeamWeeklyReports {...props} isForbidden={false} members={teamWeeklyReportFixtureMembers} />)
    expect(listed).toContain('1 of 2 submitted')
    expect(listed).toContain('Sato')
    expect(listed).toContain(en('timeTracking.teamWeeklyReports.notSubmitted'))

    const forbidden = renderToStaticMarkup(<TeamWeeklyReports {...props} isForbidden members={undefined} />)
    expect(forbidden).toContain('Only Team managers (Project managers)')
  })

  test('notes a report submitted under an earlier week start', () => {
    const formatters = createTimeTrackingFormatters('en')
    const markup = renderToStaticMarkup(
      <TeamWeeklyReports
        formatters={formatters}
        hasLoadError={false}
        hasSelectedReportError={false}
        isForbidden={false}
        memberNames={{}}
        members={[{ memberKey: 'sato@example.com', submissionCount: 1, lastSubmittedAt: '2026-11-20T09:00:00.000Z', weekStart: '2026-11-10' }]}
        onMoveWeek={() => undefined}
        onRetry={() => undefined}
        onRetrySelectedReport={() => undefined}
        onSelectMember={() => undefined}
        selectedMemberKey={undefined}
        selectedReport={undefined}
        t={en}
        week={week}
      />,
    )
    expect(markup).toContain(en('timeTracking.teamWeeklyReports.otherWeekStart').replace('{date}', formatters.day('2026-11-10')))
  })
})

describe('getTeamWeeklyReportStatus', () => {
  /** Fetch before a test replaced it. */
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  /**
   * Answers every request with one JSON body.
   *
   * @param body - Response body.
   */
  function respondWith(body: unknown) {
    const fakeFetch: typeof fetch = async () => Response.json(body)
    globalThis.fetch = fakeFetch
  }

  test('keeps the stored week start of a report submitted under an earlier week start', async () => {
    respondWith({
      teamId: 'core-team',
      weekStart: '2026-11-15',
      members: [{ memberKey: 'sato@example.com', submissionCount: 1, lastSubmittedAt: '2026-11-20T09:00:00.000Z', weekStart: '2026-11-16' }],
    })
    const status = await getTeamWeeklyReportStatus('token', 'core-team', '2026-11-15')
    expect(status.members[0]?.weekStart).toBe('2026-11-16')
  })

  test('rejects a member status with an invalid stored week start', async () => {
    respondWith({ teamId: 'core-team', weekStart: '2026-11-15', members: [{ memberKey: 'sato@example.com', submissionCount: 1, weekStart: 'later' }] })
    await expect(getTeamWeeklyReportStatus('token', 'core-team', '2026-11-15')).rejects.toThrow()
  })
})

describe('createWeeklyReportDraftSaveQueue', () => {
  test('saves notes left during a save once it ends, from the revision it produced, and answers every caller then', async () => {
    const calls: Array<{ target: WeeklyReportDraftTarget; issues: string }> = []
    let release: () => void = () => undefined
    const firstHeld = new Promise<void>((resolve) => { release = resolve })
    let refreshes = 0
    const save = createWeeklyReportDraftSaveQueue(async (target, notes) => {
      calls.push({ target, issues: notes.issues })
      if (calls.length === 1) await firstHeld
      return { teamId: target.teamId, result: 'done', revision: target.expectedRevision + 1 }
    }, async () => { refreshes += 1 })

    const first = save([{ teamId: 'dev-team', expectedRevision: 1 }], { issues: 'a', reflection: '' })
    const second = save([{ teamId: 'dev-team', expectedRevision: 1 }], { issues: 'ab', reflection: '' })
    const third = save([{ teamId: 'dev-team', expectedRevision: 1 }], { issues: 'abc', reflection: '' })
    release()

    expect(await Promise.all([first, second, third])).toEqual(['done', 'done', 'done'])
    // Only the latest waiting notes are saved, expecting the revision the first save produced.
    expect(calls).toEqual([
      { target: { teamId: 'dev-team', expectedRevision: 1 }, issues: 'a' },
      { target: { teamId: 'dev-team', expectedRevision: 2 }, issues: 'abc' },
    ])
    expect(refreshes).toBe(1)
  })

  test('keeps a save asked for while the reports are read again in the same queue', async () => {
    const calls: Array<{ target: WeeklyReportDraftTarget; issues: string }> = []
    let releaseRefresh: () => void = () => undefined
    const refreshHeld = new Promise<void>((resolve) => { releaseRefresh = resolve })
    let refreshStarted: () => void = () => undefined
    const refreshing = new Promise<void>((resolve) => { refreshStarted = resolve })
    let refreshes = 0
    const save = createWeeklyReportDraftSaveQueue(async (target, notes) => {
      calls.push({ target, issues: notes.issues })
      return { teamId: target.teamId, result: 'done', revision: target.expectedRevision + 1 }
    }, async () => {
      refreshes += 1
      if (refreshes === 1) {
        refreshStarted()
        await refreshHeld
      }
    })

    const first = save([{ teamId: 'dev-team', expectedRevision: 1 }], { issues: 'a', reflection: '' })
    await refreshing
    const second = save([{ teamId: 'dev-team', expectedRevision: 1 }], { issues: 'ab', reflection: '' })
    releaseRefresh()

    expect(await Promise.all([first, second])).toEqual(['done', 'done'])
    expect(calls.map((call) => call.target.expectedRevision)).toEqual([1, 2])
    expect(refreshes).toBe(2)
  })

  test('stops at a failed save and leaves the waiting notes to the member', async () => {
    const issues: string[] = []
    const save = createWeeklyReportDraftSaveQueue(async (target, notes) => {
      issues.push(notes.issues)
      await Promise.resolve()
      return { teamId: target.teamId, result: 'conflict' }
    }, async () => undefined)
    const first = save([{ teamId: 'dev-team', expectedRevision: 1 }], { issues: 'a', reflection: '' })
    const second = save([{ teamId: 'dev-team', expectedRevision: 1 }], { issues: 'ab', reflection: '' })
    expect(await Promise.all([first, second])).toEqual(['conflict', 'conflict'])
    expect(issues).toEqual(['a'])
  })
})
