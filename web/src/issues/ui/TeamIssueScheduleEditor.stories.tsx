import type { WorkItemSchedule, WorkItemScheduleChangePreview } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { TeamIssueScheduleEditor } from './TeamIssueScheduleEditor'

/** Japanese translator the stories label their fields with. */
const t = createTranslator('ja')

/** A five-day range with a planned effort, as a Work Item may have it. */
const rangeSchedule: WorkItemSchedule = {
  calendarPolicy: { timeZone: 'Asia/Tokyo', workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], holidays: [] },
  durationDays: 5,
  endDate: '2026-06-12',
  mode: 'date-range',
  plannedEffortMinutes: 240,
  startDate: '2026-06-08',
}

/** Storybook metadata for the schedule editor of a Work Item page. */
const meta = {
  title: 'Application/Issues/Team Issue Schedule Editor',
  component: TeamIssueScheduleEditor,
  args: {
    disabled: false,
    onConfirm: fn(async () => undefined),
    onPreview: fn(async (schedule: WorkItemSchedule): Promise<WorkItemScheduleChangePreview> => ({
      affectedMilestoneIds: [],
      affectedProjects: [],
      conflicts: [],
      evaluatedRevisions: [{ expectedRevision: 3, teamId: 'core-team', workItemId: 'wireframe' }],
      expectedRevision: 3,
      impacts: [{ after: schedule, before: rangeSchedule, dateDeltaDays: 0, expectedRevision: 3, kind: 'direct', teamId: 'core-team', workItemId: 'wireframe' }],
      planningRevision: 1,
      relationGraphRevision: 1,
      requiresConfirmation: true,
      warnings: [],
    })),
    schedule: rangeSchedule,
    t,
  },
} satisfies Meta<typeof TeamIssueScheduleEditor>

export default meta

/** Story type for the schedule editor. */
type Story = StoryObj<typeof meta>

/** A date range, with its start and end. */
export const DateRange: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByLabelText('開始日')).toHaveValue('2026-06-08')
    await expect(canvas.getByLabelText('終了日')).toHaveValue('2026-06-12')
  },
}

/** Taking the dates off is previewed first, keeps the planned effort, and applies once confirmed. */
export const Unschedule: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByLabelText('スケジュール種別'), 'unscheduled')
    await userEvent.click(canvas.getByRole('button', { name: '日程変更を確認' }))
    await expect(args.onPreview).toHaveBeenCalledWith(expect.objectContaining({ mode: 'unscheduled', plannedEffortMinutes: 240 }))
    await expect(await canvas.findByTestId('team-issue-schedule-after')).toHaveTextContent('未計画')
    await userEvent.click(canvas.getByTestId('team-issue-schedule-confirm'))
    await expect(args.onConfirm).toHaveBeenCalled()
  },
}

/** While another save is sent, nothing can be changed. */
export const Disabled: Story = {
  args: { disabled: true },
}
