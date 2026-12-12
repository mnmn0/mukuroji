import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { weeklyReportTemplateFixtures } from '../fixtures'
import { WeeklyReportTemplatesPanel } from './WeeklyReportTemplatesPanel'

/** Metadata of the Workspace weekly report template stories. */
const meta = {
  title: 'Application/Weekly Report Forms/Workspace Templates',
  component: WeeklyReportTemplatesPanel,
  decorators: [(Story) => <div className="grid gap-5 bg-[var(--workbench-canvas)] p-4"><Story /></div>],
  args: {
    t: createTranslator('ja'),
    templates: weeklyReportTemplateFixtures,
    canEdit: true,
    isLoading: false,
    hasLoadError: false,
    saveState: { kind: 'idle' },
    onPublish: fn(async () => true),
    onReload: fn(async () => weeklyReportTemplateFixtures),
  },
} satisfies Meta<typeof WeeklyReportTemplatesPanel>

export default meta

/** Story type of the Workspace weekly report template stories. */
type Story = StoryObj<typeof meta>

/** An administrator sees the templates with their version and item count. */
export const Templates: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('weekly-report-template-tpl-standard')).toHaveTextContent('標準')
    await expect(canvas.getByTestId('weekly-report-template-create')).toHaveTextContent('テンプレートを作る')
  },
}

/** Creating a template opens an empty editor whose name is required. */
export const Create: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByTestId('weekly-report-template-create'))
    await expect(canvas.getByTestId('weekly-report-template-editor')).toBeVisible()
    await expect(canvas.getByLabelText('テンプレート名')).toBeRequired()
  },
}

/** Editing a template opens its latest version in the editor. */
export const Edit: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const standard = within(canvas.getByTestId('weekly-report-template-tpl-standard'))
    await userEvent.click(standard.getByRole('button', { name: '編集' }))
    await expect(canvas.getByLabelText('テンプレート名')).toHaveValue('標準')
  },
}

/** A publish in flight holds every control. */
export const Publishing: Story = {
  args: { saveState: { kind: 'saving' } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('weekly-report-template-create')).toBeDisabled()
  },
}

/** A published version is reported with its name and version. */
export const Published: Story = {
  args: { saveState: { kind: 'published', name: '標準', version: 4 } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('weekly-report-template-published')).toHaveTextContent('「標準」を v4 で公開しました。')
  },
}
