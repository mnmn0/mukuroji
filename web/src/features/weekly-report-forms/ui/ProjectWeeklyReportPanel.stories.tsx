import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import {
  weeklyReportCurrentFormFixture,
  weeklyReportFormResponseFixture,
  weeklyReportTemplateFixtures,
} from '../fixtures'
import { ProjectWeeklyReportPanel } from './ProjectWeeklyReportPanel'

/** Metadata of the Project weekly report item stories. */
const meta = {
  title: 'Application/Weekly Report Forms/Project Weekly Report',
  component: ProjectWeeklyReportPanel,
  decorators: [(Story) => <div className="grid gap-5 bg-[var(--workbench-canvas)] p-4"><Story /></div>],
  args: {
    t: createTranslator('ja'),
    locale: 'ja',
    response: weeklyReportFormResponseFixture,
    templates: weeklyReportTemplateFixtures,
    hasLoadError: false,
    saveState: { kind: 'idle' },
    onSave: fn(),
    onReload: fn(),
    onRefreshTemplates: fn(),
  },
} satisfies Meta<typeof ProjectWeeklyReportPanel>

export default meta

/** Story type of the Project weekly report item stories. */
type Story = StoryObj<typeof meta>

/** A manager sees this week's items, next week's change, and the editor. */
export const Manager: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('weekly-report-current-template')).toHaveTextContent('テンプレート「標準」v2 から')
    await expect(canvas.getByTestId('weekly-report-latest-template')).toHaveTextContent('新しい版 v3')
    await expect(canvas.getByTestId('weekly-report-save')).toHaveTextContent('来週から使う')
  },
}

/** Another viewer reads the items without the editor. */
export const Viewer: Story = {
  args: {
    response: { ...weeklyReportFormResponseFixture, upcoming: null, canEdit: false },
    templates: undefined,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByTestId('weekly-report-editor')).toBeNull()
    await expect(canvas.getByTestId('weekly-report-current')).toHaveTextContent('気になっていること')
  },
}

/** A Project with no decided items tells a manager that only the automatic items are asked. */
export const NoItemsYet: Story = {
  args: {
    response: { ...weeklyReportFormResponseFixture, current: null, upcoming: null },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('weekly-report-empty')).toHaveTextContent('記録から自動で入る項目だけ')
  },
}

/** The cached template list is behind the reported version, so the editor offers a reload first. */
export const StaleTemplateList: Story = {
  args: {
    templates: weeklyReportTemplateFixtures.map((template) => ({ ...template, version: 1 })),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('weekly-report-latest-template')).toHaveTextContent('新しい版 v3')
    await expect(canvas.queryByTestId('weekly-report-latest-template-apply')).toBeNull()
    await expect(canvas.getByTestId('weekly-report-latest-template-refresh')).toHaveTextContent('読み込み直す')
  },
}

/** Another manager saved first, so the editor asks for a reload. */
export const Conflict: Story = {
  args: {
    response: { ...weeklyReportFormResponseFixture, upcoming: null, current: weeklyReportCurrentFormFixture },
    saveState: { kind: 'conflict' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('weekly-report-conflict')).toHaveTextContent('ほかの人が先に変更しました。')
  },
}
