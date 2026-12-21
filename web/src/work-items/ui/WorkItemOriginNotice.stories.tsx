import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState, type ComponentProps } from 'react'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { WorkItemOriginNotice, type WorkItemOriginReviewResult } from './WorkItemOriginNotice'

/** Storybook entry for the notice that marks text written outside the Workspace. */
const meta = {
  title: 'Application/Work Items/WorkItemOriginNotice',
  component: WorkItemOriginNotice,
  args: {
    onMarkReviewed: async (): Promise<WorkItemOriginReviewResult> => 'sent',
    origin: { kind: 'external-request', channel: 'form' },
    t: createTranslator('ja'),
    description: 'フォームからの依頼本文',
    descriptionShown: true,
    title: '問い合わせ',
  },
  decorators: [
    (Story) => <div className="mx-auto w-full max-w-xl bg-surface px-5 py-4"><Story /></div>,
  ],
} satisfies Meta<typeof WorkItemOriginNotice>

export default meta

/** One state of the origin notice. */
type Story = StoryObj<typeof meta>

/** An anonymous request nobody has checked yet. */
export const ExternalRequest: Story = {}

/** A webhook copy shown to a viewer who cannot edit the Work Item. */
export const ImportedReadOnly: Story = {
  args: { onMarkReviewed: undefined, origin: { kind: 'imported', channel: 'webhook' } },
}

/** Text a person already checked. */
export const Reviewed: Story = {
  args: {
    origin: { kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead@example.com', reviewedAt: '2026-12-15T03:00:00.000Z' } },
  },
}

/** Pressing the button with unsaved title or description edits asks the viewer to save first. */
export const UnsavedEdits: Story = {
  args: { onMarkReviewed: async (): Promise<WorkItemOriginReviewResult> => 'unsaved-edits' },
}

/** Text a sync with a linked GitHub issue rewrote. */
export const Connector: Story = {
  args: { origin: { kind: 'imported', channel: 'connector' } },
}

/** A type that hides the description cannot record the check for text the person cannot read. */
export const DescriptionHidden: Story = {
  args: { descriptionShown: false },
}

/** A failed save of the check. */
export const SaveFailed: Story = {
  args: { onMarkReviewed: async () => { throw new Error('conflict') } },
}

/** English labels. */
export const English: Story = {
  args: { t: createTranslator('en') },
}

/** Records the checks {@link TextChangedWhileReading} sends. */
const onCheckAfterTextChange = fn(async (): Promise<WorkItemOriginReviewResult> => 'sent')

/**
 * Shows the notice with a control that replaces the text as a connector sync would while the person reads.
 *
 * @param props - Story args passed to the notice.
 * @returns The notice and the control that changes its text.
 */
function NoticeWithSyncedText(props: ComponentProps<typeof WorkItemOriginNotice>) {
  const [description, setDescription] = useState(props.description)
  return (
    <div className="grid gap-2">
      <WorkItemOriginNotice {...props} description={description} />
      <button className="workbench-button-secondary min-h-11 px-3 text-sm" onClick={() => setDescription('同期で書き換わった本文')} type="button">
        同期で本文を書き換える
      </button>
    </div>
  )
}

/** Text that changed after the notice appeared needs one more press after the person reads it. */
export const TextChangedWhileReading: Story = {
  args: { onMarkReviewed: onCheckAfterTextChange },
  render: (args) => <NoticeWithSyncedText {...args} />,
  play: async ({ canvasElement }) => {
    onCheckAfterTextChange.mockClear()
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: '同期で本文を書き換える' }))
    await userEvent.click(canvas.getByTestId('work-item-origin-mark-reviewed'))
    await expect(await canvas.findByRole('alert')).toHaveTextContent('新しい本文を読んでから')
    await expect(onCheckAfterTextChange).not.toHaveBeenCalled()
    await userEvent.click(canvas.getByTestId('work-item-origin-mark-reviewed'))
    await expect(onCheckAfterTextChange).toHaveBeenCalledTimes(1)
  },
}
