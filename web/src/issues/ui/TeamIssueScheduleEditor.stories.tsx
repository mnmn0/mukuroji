import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { TeamIssueScheduleEditor } from './TeamIssueScheduleEditor'

const t = createTranslator('ja')

/** Storybook metadata for the schedule editor of a Work Item page. */
const meta = {
  title: 'Application/Issues/Team Issue Schedule Editor',
  component: TeamIssueScheduleEditor,
  args: {
    disabled: false,
    onSave: fn(async () => undefined),
    schedule: {
      calendarPolicy: { timeZone: 'Asia/Tokyo', workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], holidays: [] },
      durationDays: 5,
      endDate: '2026-06-12',
      mode: 'date-range',
      plannedEffortMinutes: 240,
      startDate: '2026-06-08',
    },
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

/** Taking the dates off keeps the planned effort. */
export const Unschedule: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.selectOptions(canvas.getByLabelText('スケジュール種別'), 'unscheduled')
    await userEvent.click(canvas.getByRole('button', { name: '日程を保存' }))
    await expect(args.onSave).toHaveBeenCalledWith(expect.objectContaining({ mode: 'unscheduled', plannedEffortMinutes: 240 }))
  },
}

/** While another save is sent, nothing can be changed. */
export const Disabled: Story = {
  args: { disabled: true },
}
