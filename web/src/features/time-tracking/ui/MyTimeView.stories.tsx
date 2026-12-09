import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState, type ComponentProps } from 'react'
import { MemoryRouter } from 'react-router'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { TimeTrackingApiError } from '../api/timeTrackingRequest'
import { createTimeEntryFixture } from '../fixtures'
import {
  createMyTimeFixtureCandidates,
  createMyTimeFixtureSubmittedReads,
  createMyTimeFixtureTimesheet,
  myTimeFixtureDays,
  myTimeFixtureDraftReads,
  myTimeFixtureToday,
  myTimeFixtureWorkItems,
} from '../myTimeFixtures'
import { buildMyWeek } from '../model/myWeek'
import type { MyWeekAnswerDrafts } from '../model/myWeekQuestions'
import type { WeeklyReportActionResult } from '../model/myWeekSubmission'
import type { TimeEntryCandidateConfirmResult } from '../mutations/useConfirmTimeEntryCandidates'
import { MyTimeView } from './MyTimeView'
import { createTimeTrackingFormatters } from './timeTrackingText'

/** Days of the story week. */
const days = myTimeFixtureDays
/** Friday of the story week. */
const today = myTimeFixtureToday

/** The week with every entry still a draft. */
const draftWeek = buildMyWeek({
  days,
  today,
  timesheet: createMyTimeFixtureTimesheet('draft'),
  workItems: myTimeFixtureWorkItems,
  otherWorkItems: [],
  reportReads: myTimeFixtureDraftReads,
})

/** The same week with five time candidates, three of them on Friday. */
const candidateWeek = buildMyWeek({
  days,
  today,
  timesheet: createMyTimeFixtureTimesheet('draft'),
  workItems: myTimeFixtureWorkItems,
  otherWorkItems: [],
  reportReads: myTimeFixtureDraftReads,
  candidates: createMyTimeFixtureCandidates(),
})


/**
 * Holds the typed answers the way the page does, so answers typed in a story stay on screen.
 *
 * @param props - Story arguments of the view.
 * @returns The view with its answers kept in state.
 */
function MyTimeViewWithAnswers(props: ComponentProps<typeof MyTimeView>) {
  const [answerDrafts, setAnswerDrafts] = useState<MyWeekAnswerDrafts>(props.answerDrafts)
  return (
    <MyTimeView
      {...props}
      answerDrafts={answerDrafts}
      onAnswerDraftChange={(key, inputs) => {
        props.onAnswerDraftChange(key, inputs)
        setAnswerDrafts((current) => ({ ...current, [key]: inputs }))
      }}
    />
  )
}
/** Metadata of the member's time and weekly report page stories. */
const meta = {
  title: 'Application/Time Tracking/My Time',
  component: MyTimeView,
  render: (args) => <MyTimeViewWithAnswers {...args} />,
  parameters: { layout: 'fullscreen' },
  decorators: [(Story) => (
    <MemoryRouter initialEntries={['/time']}>
      <div className="min-h-svh bg-[var(--workbench-canvas)]">
        <Story />
      </div>
    </MemoryRouter>
  )],
  args: {
    t: createTranslator('ja'),
    formatters: createTimeTrackingFormatters('ja'),
    days,
    answerDrafts: {},
    onAnswerDraftChange: fn(),
    hasWeekStarted: true,
    isCurrentWeek: true,
    today,
    week: draftWeek,
    hasTimeError: false,
    hasLookupError: false,
    hasFactsError: false,
    hasCandidateError: false,
    isLoadingFacts: false,
    candidateActions: {
      isConfirming: false,
      isPaused: false,
      confirm: fn(async (): Promise<TimeEntryCandidateConfirmResult> => ({ saved: [], failures: [] })),
      dismiss: fn(),
    },
    onRetry: fn(),
    projectNames: {
      'dev-team': { billing: '請求基盤', payments: '決済' },
      'core-team': { refero: 'Refero' },
    },
    questionReads: {
      'dev-team': {
        status: 'loaded',
        forms: [{
          teamId: 'dev-team',
          projectId: 'billing',
          version: 1,
          effectiveFromWeek: days[0] ?? '',
          fields: [
            { fieldId: 'risk', label: '今週のリスク', kind: 'select', required: false, options: ['低', '中', '高'] },
            { fieldId: 'demo', label: 'デモできる状態ですか', kind: 'yes-no', required: false },
            { fieldId: 'memo', label: 'マネージャーへの連絡', kind: 'long-text', required: false },
          ],
          autoItems: [],
          updatedAt: '2026-11-30T00:00:00.000Z',
          updatedBy: 'manager',
        }],
      },
      'core-team': { status: 'loaded', forms: [] },
    },
    workItemOptions: {
      'dev-team': [{ id: 'invoice-pdf', title: '請求書 PDF の文字化けを直す' }, { id: 'monthly-report', title: '月次レポートの集計を速くする' }],
      'core-team': [{ id: 'onboarding', title: 'オンボーディングの手順を減らす' }],
    },
    indirectTargets: {
      'dev-team': { projects: [{ id: 'billing', name: '請求基盤' }], allowNoProject: true },
      'core-team': { projects: [{ id: 'refero', name: 'Refero' }], allowNoProject: true },
    },
    timeActions: {
      create: fn(async () => undefined),
      createIndirect: fn(async () => undefined),
      update: fn(async () => undefined),
      updateIndirect: fn(async () => undefined),
      remove: fn(async () => undefined),
    },
    onSaveNotes: fn(async (): Promise<WeeklyReportActionResult> => 'done'),
    onSubmit: fn(async () => undefined),
    isSubmitting: false,
    onMoveWeek: fn(),
    history: {
      isOpen: false,
      onToggle: fn(),
      failedTeamNames: [],
      hasError: false,
      onRetry: fn(),
      onOpenWeek: fn(),
    },
    backHref: '/home',
    createManageHref: (teamId: string) => `/teams/${teamId}/timesheet`,
  },
} satisfies Meta<typeof MyTimeView>

export default meta

/** Story type of the member's time and weekly report page. */
type Story = StoryObj<typeof meta>

/** Friday of a week still in draft, on a wide screen: one table across Teams and one submit. */
export const Desktop: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('heading', { level: 1, name: '工数と週報' })).toBeVisible()
    await expect(canvas.getByTestId('my-time-week')).toHaveTextContent('第 48 週')
    await expect(canvas.getByTestId('my-week-total')).toHaveTextContent('31.5 時間')
    await expect(canvas.getByTestId('my-week-time-summary')).toHaveTextContent('開発チーム 25.5 時間とコアチーム 6.0 時間をまとめて提出します。')
    await expect(canvas.getByRole('button', { name: '提出' })).toBeEnabled()
  },
}

/** The same week on a phone: day totals, a list, and the submit button kept at the bottom. */
export const Phone: Story = {
  globals: { viewport: { value: 'mobile1', isRotated: false } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('my-time-submit-bar')).toHaveTextContent('開発チームとコアチームの分をまとめて提出')
    await expect(canvas.getByTestId('my-week-day-chips')).toBeVisible()
  },
}

/** A week whose time and weekly reports every Team already holds. */
export const Submitted: Story = {
  args: {
    week: buildMyWeek({
      days,
      today,
      timesheet: createMyTimeFixtureTimesheet('submitted'),
      workItems: myTimeFixtureWorkItems,
      otherWorkItems: [],
      reportReads: createMyTimeFixtureSubmittedReads(draftWeek.teams),
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('my-week-time-state')).toHaveTextContent('提出済み')
    await expect(canvas.getByTestId('my-weekly-report-state')).toHaveTextContent('提出済み')
    await expect(canvas.queryByRole('button', { name: '提出' })).toBeNull()
  },
}

/** One Team took the weekly report and the other refused it, so pressing again sends only that one. */
export const OneTeamFailed: Story = {
  args: {
    outcome: {
      weekStart: '2026-11-23',
      time: { kind: 'submitted', count: 14 },
      reports: [{ teamId: 'dev-team', result: 'done' }, { teamId: 'core-team', result: 'conflict' }],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('my-time-outcome')).toHaveTextContent('コアチーム: ')
    await expect(canvas.getByTestId('my-time-outcome')).toHaveTextContent('開発チームに週報を提出しました。')
  },
}

/** The past submissions opened above the week. */
export const History: Story = {
  args: {
    history: {
      isOpen: true,
      onToggle: fn(),
      weeks: [
        { weekStart: '2026-11-16', teams: [{ teamId: 'dev-team', name: '開発チーム', submissionCount: 2 }, { teamId: 'core-team', name: 'コアチーム', submissionCount: 1 }] },
        { weekStart: '2026-11-09', teams: [{ teamId: 'dev-team', name: '開発チーム', submissionCount: 0 }] },
      ],
      failedTeamNames: [],
      hasError: false,
      onRetry: fn(),
      onOpenWeek: fn(),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('my-weekly-report-history')).toHaveTextContent('開発チーム 第2版')
  },
}

/** A week with time candidates on a wide screen: dashed in their days, confirmed one by one or all at once. */
export const CandidatesDesktop: Story = {
  args: { week: candidateWeek },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('my-time-step-candidates')).toHaveTextContent('候補 5 件')
    await expect(canvas.getByRole('button', { name: '候補 5 件をまとめて確定' })).toBeEnabled()
    await expect(canvas.getByTestId('my-week-candidates-legend')).toHaveTextContent('候補（状態を変えた時刻、コメントから算出）')
    await userEvent.click(canvas.getByRole('button', { name: 'DEV-38 月次レポートの集計を速くする の 11/27(金) の候補 0.5 時間を開く' }))
    await expect(canvas.getByRole('form', { name: 'DEV-38 月次レポートの集計を速くする の 11/27(金) の候補' })).toBeVisible()
  },
}

/** The same week on a phone: today's candidates as large rows, and one button for the day. */
export const CandidatesPhone: Story = {
  args: { week: candidateWeek },
  globals: { viewport: { value: 'mobile1', isRotated: false } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('my-week-candidates-phone')).toHaveTextContent('今日（金）の候補 3 件')
    await expect(canvas.getByRole('button', { name: '3 件をまとめて確定' })).toBeVisible()
  },
}

/** Confirming every candidate where one day would pass the Team's daily limit: the rest are recorded and the one left is named. */
export const CandidateConfirmFailed: Story = {
  args: {
    week: candidateWeek,
    candidateActions: {
      isConfirming: false,
      isPaused: false,
      confirm: fn(async (confirmations): Promise<TimeEntryCandidateConfirmResult> => {
        const [refused, ...rest] = [...confirmations].reverse()
        return {
          saved: rest.map(({ candidate, minutes }) => ({
            entry: createTimeEntryFixture({ id: `entry-${candidate.id}`, teamId: candidate.teamId, workItemId: candidate.workItemId, durationMinutes: minutes, durationOnly: true }),
            warnings: [],
          })),
          failures: refused ? [{ candidate: refused.candidate, error: new TimeTrackingApiError(409, 'Over the limit.', 'TimeEntryDailyLimitExceeded') }] : [],
        }
      }),
      dismiss: fn(),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '候補 5 件をまとめて確定' }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent('候補 4 件を確定しました。1 件は確定できませんでした。')
  },
}
