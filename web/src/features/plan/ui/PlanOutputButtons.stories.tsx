import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { planRowFixtures } from '../fixtures'
import { PlanOutputButtons } from './PlanOutputButtons'

/** Storybook metadata for the plan's export and print buttons. */
const meta = {
  args: {
    printRootRef: { current: null },
    rows: planRowFixtures,
    t: createTranslator('ja'),
    viewName: '標準の計画',
    timeline: { startDate: '2026-07-01', endDate: '2026-08-31' },
    today: '2026-07-22',
  },
  component: PlanOutputButtons,
  decorators: [
    (Story) => (
      <main className="bg-[var(--workbench-canvas)] p-6">
        <Story />
      </main>
    ),
  ],
  title: 'Application/Plan/PlanOutputButtons',
} satisfies Meta<typeof PlanOutputButtons>

export default meta

/** Story type derived from the plan output buttons metadata. */
type Story = StoryObj<typeof meta>

/** Table, print, and image buttons for a plan with dated lines. */
export const WithTimeline: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('plan-export-table-csv')).toBeVisible()
    await expect(canvas.getByTestId('plan-print-a3')).toBeVisible()
    await expect(canvas.getByTestId('plan-export-png')).toBeVisible()
  },
}

/** Without dated lines there is no timeline, so only the table and print buttons show. */
export const WithoutTimeline: Story = {
  args: { timeline: undefined },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('plan-print-a4')).toBeVisible()
    await expect(canvas.queryByTestId('plan-export-svg')).toBeNull()
  },
}

/** While a schedule change is under review, printing waits and says why. */
export const WhileChanging: Story = {
  args: { changing: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('plan-print-a4')).toBeDisabled()
    await expect(canvas.getByTestId('plan-print-waiting')).toBeVisible()
    await expect(canvas.getByTestId('plan-export-table-csv')).toBeEnabled()
  },
}

/** While some annotations could not be read, files wait for a reload and printing stays. */
export const Incomplete: Story = {
  args: { incomplete: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('plan-export-incomplete')).toBeVisible()
    await expect(canvas.queryByTestId('plan-export-table-csv')).toBeNull()
    await expect(canvas.queryByTestId('plan-export-png')).toBeNull()
    await expect(canvas.getByTestId('plan-print-a4')).toBeEnabled()
  },
}

/** While the built-in view stands in for a saved view, files and printing wait for the saved view. */
export const ViewUnsettled: Story = {
  args: { viewUnsettled: 'view' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('plan-export-view-unsettled')).toBeVisible()
    await expect(canvas.queryByTestId('plan-export-table-csv')).toBeNull()
    await expect(canvas.getByTestId('plan-print-a4')).toBeDisabled()
  },
}

/** Without the Team settings no saved view opens, so the note asks for the settings to be read again. */
export const ConfigurationUnsettled: Story = {
  args: { viewUnsettled: 'configuration' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('plan-export-view-unsettled')).toHaveTextContent('チームの設定を読み直してください')
    await expect(canvas.queryByTestId('plan-export-table-csv')).toBeNull()
    await expect(canvas.getByTestId('plan-print-a4')).toBeDisabled()
  },
}
