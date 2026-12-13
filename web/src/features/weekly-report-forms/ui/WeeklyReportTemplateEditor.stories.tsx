import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, within } from 'storybook/test'
import { createTranslator } from '../../../shared/i18n/i18n'
import { weeklyReportTemplateFixtures } from '../fixtures'
import { toWeeklyReportTemplateDraft } from '../model/weeklyReportFormDraft'
import { WeeklyReportTemplateEditor } from './WeeklyReportTemplateEditor'

/** Metadata of the weekly report template editor stories. */
const meta = {
  title: 'Application/Weekly Report Forms/Template Editor',
  component: WeeklyReportTemplateEditor,
  decorators: [(Story) => <div className="grid gap-5 bg-[var(--workbench-canvas)] p-4"><Story /></div>],
  args: {
    t: createTranslator('ja'),
    draft: toWeeklyReportTemplateDraft(weeklyReportTemplateFixtures[0]),
    saving: false,
    onChange: fn(),
    onPublish: fn(),
    onCancel: fn(),
  },
} satisfies Meta<typeof WeeklyReportTemplateEditor>

export default meta

/** Story type of the weekly report template editor stories. */
type Story = StoryObj<typeof meta>

/** An administrator edits the next version of an existing template. */
export const EditExisting: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByLabelText('テンプレート名')).toHaveValue('標準')
    await expect(canvas.getByTestId('weekly-report-template-publish')).toBeEnabled()
  },
}

/** A new template starts empty, and its name is required. */
export const CreateNew: Story = {
  args: { draft: toWeeklyReportTemplateDraft() },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByLabelText('テンプレート名')).toBeRequired()
    await expect(canvas.getByTestId('weekly-report-template-publish')).toBeDisabled()
  },
}

/** A publish in flight holds the name and the publish button. */
export const Publishing: Story = {
  args: { saving: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByLabelText('テンプレート名')).toBeDisabled()
    await expect(canvas.getByTestId('weekly-report-template-publish')).toBeDisabled()
  },
}
