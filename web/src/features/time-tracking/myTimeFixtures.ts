import {
  createDefaultDueDateWorkItemSchedule,
  type MyTimesheet,
  type TimeEntry,
  type TimeEntryCandidates,
  type TimeEntryCategory,
  type WeeklyReportResponse,
  type WeeklyReportSubmission,
} from '@mukuroji/contracts'
import { createTimeEntryFixture, createWorkItemFixture } from './fixtures'
import type { MyWeekReportRead, MyWeekReportReads, MyWeekTeam } from './model/myWeek'
import type { PersonalWeeklyReportItem } from './model/personalWeeklyReport'
import { createWeekPeriod } from './model/timePeriod'

/** Days of the fixture week: Monday 23 to Sunday 29 November 2026. */
export const myTimeFixtureDays = createWeekPeriod('2026-11-23', 1).days

/** Friday of the fixture week, the day the member finishes it. */
export const myTimeFixtureToday = '2026-11-27'

/** Notes saved in both Teams' drafts. */
const savedIssues = '請求書の再発行 API の仕様がまだ決まっていません。'

/**
 * Creates an entry of the fixture member at a time that falls on the same date in UTC and Japan.
 *
 * @param id - Entry ID.
 * @param teamId - Team of the entry.
 * @param day - Local date.
 * @param hours - Hours recorded.
 * @param fields - Work Item or category, and other fields that differ.
 * @returns Entry.
 */
function entry(id: string, teamId: string, day: string, hours: number, fields: Partial<TimeEntry> = {}): TimeEntry {
  const startAt = `${day}T00:30:00.000Z`
  return createTimeEntryFixture({
    id,
    teamId,
    userId: 'aoi@example.com',
    startAt,
    endAt: new Date(Date.parse(startAt) + hours * 3_600_000).toISOString(),
    durationMinutes: hours * 60,
    ...fields,
  })
}

/**
 * Creates indirect work of the fixture member, recorded without a Work Item or Project.
 *
 * @param id - Entry ID.
 * @param teamId - Team of the entry.
 * @param day - Local date.
 * @param hours - Hours recorded.
 * @param category - Work category.
 * @param status - Status of the entry.
 * @returns Entry without a Work Item.
 */
function indirect(id: string, teamId: string, day: string, hours: number, category: TimeEntryCategory, status: TimeEntry['status']): TimeEntry {
  const startAt = `${day}T00:30:00.000Z`
  return {
    schemaVersion: 1,
    id,
    workspaceId: 'workspace-demo',
    teamId,
    userId: 'aoi@example.com',
    category,
    startAt,
    endAt: new Date(Date.parse(startAt) + hours * 3_600_000).toISOString(),
    durationMinutes: hours * 60,
    billable: false,
    currency: 'USD',
    status,
    source: 'manual',
    revision: 1,
    createdAt: startAt,
    updatedAt: startAt,
  }
}

/** The fixture member's Work Items across both Teams. */
export const myTimeFixtureWorkItems = [
  createWorkItemFixture({
    id: 'invoice-pdf', teamId: 'dev-team', assignedProjectId: 'billing', key: 'DEV-41', title: '請求書 PDF の文字化けを直す',
    statusCategory: 'completed', workflowStatusId: 'done', actualStartDate: '2026-11-16', actualEndDate: '2026-11-25',
  }),
  createWorkItemFixture({
    id: 'monthly-report', teamId: 'dev-team', assignedProjectId: 'billing', key: 'DEV-38', title: '月次レポートの集計を速くする',
    statusCategory: 'started', workflowStatusId: 'active', actualStartDate: '2026-11-24',
    dueDate: '2026-12-04', schedule: createDefaultDueDateWorkItemSchedule('2026-12-04'),
  }),
  createWorkItemFixture({
    id: 'payment-alerts', teamId: 'dev-team', assignedProjectId: 'payments', key: 'DEV-44', title: '決済エラーの通知を見直す',
    statusCategory: 'started', workflowStatusId: 'active', actualStartDate: '2026-11-12',
  }),
  createWorkItemFixture({
    id: 'reissue-api', teamId: 'dev-team', assignedProjectId: 'billing', key: 'DEV-47', title: '請求書の再発行 API',
    dueDate: '2026-12-02', schedule: createDefaultDueDateWorkItemSchedule('2026-12-02'),
  }),
  createWorkItemFixture({
    id: 'receipt-template', teamId: 'dev-team', assignedProjectId: 'billing', key: 'DEV-39', title: '領収書のテンプレートを更新する',
    dueDate: '2026-11-20', schedule: createDefaultDueDateWorkItemSchedule('2026-11-20'),
  }),
  createWorkItemFixture({
    id: 'onboarding', teamId: 'core-team', assignedProjectId: 'refero', key: 'CORE-12', title: 'オンボーディングの手順を減らす',
    statusCategory: 'started', workflowStatusId: 'active', actualStartDate: '2026-11-10',
  }),
  createWorkItemFixture({
    id: 'survey', teamId: 'core-team', assignedProjectId: 'refero', key: 'CORE-21', title: '顧客アンケートを送る',
    dueDate: '2026-12-04', schedule: createDefaultDueDateWorkItemSchedule('2026-12-04'),
  }),
]

/**
 * Creates the fixture member's time of the week: 25.5 hours in the dev Team and 6 hours in the
 * core Team, which the member also manages.
 *
 * @param status - Status of every entry.
 * @returns Time across both Teams.
 */
export function createMyTimeFixtureTimesheet(status: TimeEntry['status']): MyTimesheet {
  const totals = { from: '2026-11-23', to: '2026-11-29', timeZone: 'Asia/Tokyo', days: [], weeks: [], costsRedacted: true, canManageTeam: false }
  const dev = [
    entry('dev-1', 'dev-team', '2026-11-23', 3, { workItemId: 'invoice-pdf', projectId: 'billing', category: 'implementation', status }),
    entry('dev-2', 'dev-team', '2026-11-24', 4, { workItemId: 'invoice-pdf', projectId: 'billing', category: 'implementation', status }),
    entry('dev-3', 'dev-team', '2026-11-25', 2.5, { workItemId: 'invoice-pdf', projectId: 'billing', category: 'implementation', status }),
    entry('dev-4', 'dev-team', '2026-11-24', 2, { workItemId: 'monthly-report', projectId: 'billing', category: 'implementation', status }),
    entry('dev-5', 'dev-team', '2026-11-25', 3, { workItemId: 'monthly-report', projectId: 'billing', category: 'implementation', status }),
    entry('dev-6', 'dev-team', '2026-11-26', 4, { workItemId: 'monthly-report', projectId: 'billing', category: 'implementation', status }),
    entry('dev-7', 'dev-team', '2026-11-27', 2, { workItemId: 'payment-alerts', projectId: 'payments', category: 'review', status }),
    indirect('dev-8', 'dev-team', '2026-11-23', 1, 'meeting', status),
    indirect('dev-9', 'dev-team', '2026-11-25', 1, 'meeting', status),
    indirect('dev-10', 'dev-team', '2026-11-26', 1, 'meeting', status),
    indirect('dev-11', 'dev-team', '2026-11-27', 2, 'meeting', status),
  ]
  const core = [
    entry('core-1', 'core-team', '2026-11-26', 2, { workItemId: 'onboarding', projectId: 'refero', category: 'design', status }),
    entry('core-2', 'core-team', '2026-11-27', 2.5, { workItemId: 'onboarding', projectId: 'refero', category: 'design', status }),
    indirect('core-3', 'core-team', '2026-11-24', 1.5, 'management', status),
  ]
  return {
    timeZone: 'Asia/Tokyo',
    teams: [
      { teamId: 'dev-team', name: '開発チーム', canRecordTime: true, canManageTeam: false, timesheet: totals, entries: dev },
      { teamId: 'core-team', name: 'コアチーム', canRecordTime: true, canManageTeam: true, timesheet: totals, entries: core },
    ],
  }
}

/**
 * Creates the time candidates of the fixture week: five, three of them on Friday. Each day stays
 * within the 8 hours the server fills up to, and two Work Items have no time yet, so they add rows.
 *
 * @returns Candidates as the server returns them.
 */
export function createMyTimeFixtureCandidates(): TimeEntryCandidates {
  return {
    timeZone: 'Asia/Tokyo',
    complete: true,
    candidates: [
      { id: 'tec_wed_reissue', teamId: 'dev-team', workItemId: 'reissue-api', date: '2026-11-25', minutes: 60, sources: ['comment'] },
      { id: 'tec_thu_alerts', teamId: 'dev-team', workItemId: 'payment-alerts', date: '2026-11-26', minutes: 60, sources: ['status', 'comment'] },
      { id: 'tec_fri_report', teamId: 'dev-team', workItemId: 'monthly-report', date: '2026-11-27', minutes: 30, sources: ['status'] },
      { id: 'tec_fri_reissue', teamId: 'dev-team', workItemId: 'reissue-api', date: '2026-11-27', minutes: 30, sources: ['comment'] },
      { id: 'tec_fri_survey', teamId: 'core-team', workItemId: 'survey', date: '2026-11-27', minutes: 30, sources: ['status'] },
    ],
  }
}

/**
 * Creates the stored weekly report of a Team.
 *
 * @param teamId - Team.
 * @param overrides - Fields that differ from a saved, never submitted draft.
 * @returns Stored report.
 */
export function createMyTimeFixtureReport(teamId: string, overrides: Partial<WeeklyReportResponse> = {}): WeeklyReportResponse {
  return {
    teamId,
    memberKey: 'aoi@example.com',
    weekStart: '2026-11-23',
    submissionCount: 0,
    draft: { revision: 1, updatedAt: '2026-11-26T09:00:00.000Z', notes: { issues: savedIssues, reflection: '' } },
    ...overrides,
  }
}

/** Stored reports of both Teams: drafts without a submission. */
export const myTimeFixtureDraftReads: MyWeekReportReads = {
  'dev-team': { status: 'loaded', report: createMyTimeFixtureReport('dev-team') },
  'core-team': { status: 'loaded', report: createMyTimeFixtureReport('core-team') },
}

/**
 * Creates the stored reports of Teams that already hold the version their facts and the saved
 * notes make.
 *
 * @param teams - Teams of the week, with their facts.
 * @returns Stored reports keyed by Team ID.
 */
export function createMyTimeFixtureSubmittedReads(teams: readonly MyWeekTeam[]): MyWeekReportReads {
  return Object.fromEntries(teams.map((team): [string, MyWeekReportRead] => {
    const facts = team.facts
    /**
     * Builds the stored Work Item rows of a submission from the report items.
     *
     * @param items - Report items of the Team.
     * @returns Stored rows.
     */
    const rows = (items: readonly PersonalWeeklyReportItem[]) =>
      items.map((item) => ({
        hidden: false,
        workItemId: item.id,
        ...(item.key ? { key: item.key } : {}),
        title: item.title,
        ...(item.plannedEndDate ? { plannedEndDate: item.plannedEndDate } : {}),
        minutes: item.minutes,
      }))
    const submission: WeeklyReportSubmission = {
      version: 1,
      submittedAt: '2026-11-27T09:00:00.000Z',
      weekStart: '2026-11-23',
      weekEnd: '2026-11-29',
      sections: {
        completed: rows(facts.completed),
        started: rows(facts.started),
        overdue: rows(facts.overdue),
        upcoming: rows(facts.upcoming),
      },
      time: facts.time.flatMap((row) => row.indirect ? [] : [{ hidden: false, workItemId: row.workItemId, title: row.title, minutes: row.minutes }]),
      indirectTime: facts.time.flatMap((row) => row.indirect && row.category !== undefined ? [{ category: row.category, minutes: row.minutes }] : []),
      totalMinutes: facts.totalMinutes,
      timeIsPartial: false,
      notes: { issues: savedIssues, reflection: '' },
      projectAnswers: [],
    }
    return [team.teamId, {
      status: 'loaded',
      report: createMyTimeFixtureReport(team.teamId, {
        submissionCount: 1,
        draft: { revision: 2, updatedAt: '2026-11-27T09:00:00.000Z', notes: { issues: savedIssues, reflection: '' } },
        submission,
      }),
    }]
  }))
}
