import type { Meta, StoryObj } from '@storybook/react-vite'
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

/** A failed save of the check. */
export const SaveFailed: Story = {
  args: { onMarkReviewed: async () => { throw new Error('conflict') } },
}

/** English labels. */
export const English: Story = {
  args: { t: createTranslator('en') },
}
