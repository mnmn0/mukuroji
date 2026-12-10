import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import {
  teamWeeklyReportFixtureMembers,
  timeTrackingFixtureMemberNames,
  timeTrackingFixtureWeekStart,
  weeklyReportFixtureSaved,
  weeklyReportFixtureSubmission,
} from '../fixtures'
import { createWeekPeriod } from '../model/timePeriod'
import { TeamWeeklyReports } from './TeamWeeklyReports'
import { createTimeTrackingFormatters } from './timeTrackingText'

/** Metadata of the Team weekly report stories. */
const meta = {
  title: 'Application/Time Tracking/Team Weekly Reports',
  component: TeamWeeklyReports,
  decorators: [(Story) => <div className="bg-[var(--workbench-canvas)] p-4"><Story /></div>],
  args: {
    t: createTranslator('ja'),
    formatters: createTimeTrackingFormatters('ja'),
    week: createWeekPeriod(timeTrackingFixtureWeekStart),
    members: teamWeeklyReportFixtureMembers,
    memberNames: timeTrackingFixtureMemberNames,
    isForbidden: false,
    hasLoadError: false,
    selectedMemberKey: 'demo@example.com',
    selectedReport: { ...weeklyReportFixtureSaved, draft: undefined },
    hasSelectedReportError: false,
    onSelectMember: fn(),
    onMoveWeek: fn(),
    onRetry: fn(),
    onRetrySelectedReport: fn(),
  },
} satisfies Meta<typeof TeamWeeklyReports>

export default meta
/** Typed Team weekly report story. */
type Story = StoryObj<typeof meta>

/** One member submitted and one did not; the submitted report hides a task the manager cannot view. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('提出 1 / 2 人')).toBeVisible()
    await expect(canvas.getAllByText('閲覧権限のないタスク').length).toBeGreaterThan(0)
  },
}

/** The reader manages no Project of the Team. */
export const Forbidden: Story = {
  args: { isForbidden: true, members: undefined },
}

/** The selected member answered the Project questions: yes or no, several choices and a long text. */
export const WithProjectAnswers: Story = {
  args: {
    projectNames: { billing: '請求基盤の刷新' },
    selectedReport: {
      ...weeklyReportFixtureSaved,
      draft: undefined,
      submission: {
        ...weeklyReportFixtureSubmission,
        projectAnswers: [{
          projectId: 'billing',
          formVersion: 2,
          fields: [
            { fieldId: 'on-track', label: '予定どおり進んでいますか', kind: 'yes-no' },
            { fieldId: 'areas', label: '今週触った領域', kind: 'checkbox', options: ['API', '画面', 'データ移行'] },
            { fieldId: 'notes', label: '来週に向けた相談', kind: 'long-text' },
          ],
          values: { 'on-track': true, areas: ['API', 'データ移行'], notes: '移行のリハーサル日程を Team で決めたいです。' },
        }],
      },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('請求基盤の刷新')).toBeVisible()
    await expect(canvas.getByText('はい')).toBeVisible()
    await expect(canvas.getByText('移行のリハーサル日程を Team で決めたいです。')).toBeVisible()
  },
}
