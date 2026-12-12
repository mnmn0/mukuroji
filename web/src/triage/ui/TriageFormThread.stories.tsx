import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { createTranslator } from '../../shared/i18n/i18n'
import { TriageFormThread, type TriageFormThreadState } from './TriageFormThread'

const t = createTranslator('en')
const onOpenAttachment = fn<(attachmentId: string) => Promise<void>>(async () => undefined)
const onOpenAttachmentFailing = fn<(attachmentId: string) => Promise<void>>(async () => {
  throw new Error('The signed URL could not be issued.')
})
const onRetry = fn()

/**
 * Builds a loaded form thread with answers, scan-gated attachments, and a short conversation.
 *
 * @param openAttachment - Handler called when an available attachment is opened.
 * @returns A ready thread state for the stories.
 */
function readyThread(openAttachment: (attachmentId: string) => Promise<void>): TriageFormThreadState {
  return {
    kind: 'ready',
    answers: [
      {
        fieldId: 'summary',
        label: { en: 'What happened?', ja: '何が起きましたか' },
        options: [],
        value: 'The export button does nothing on Safari.\nIt works on Chrome.',
      },
      {
        fieldId: 'impact',
        label: { en: 'Impact', ja: '影響' },
        options: [
          { id: 'blocked', label: { en: 'Work is blocked', ja: '作業が止まっている' } },
          { id: 'slow', label: { en: 'Work is slower', ja: '作業が遅くなる' } },
        ],
        value: 'blocked',
      },
      {
        fieldId: 'customer',
        label: { en: 'Customer-facing', ja: '顧客に影響' },
        options: [],
        value: true,
      },
    ],
    attachments: [
      { contentType: 'image/png', fieldId: 'files', fileName: 'export-button.png', id: 'attachment-available', scanStatus: 'available', sizeBytes: 48_213 },
      { contentType: 'application/pdf', fieldId: 'files', fileName: 'invoice.pdf', id: 'attachment-scanning', scanStatus: 'scanning', sizeBytes: 120_400 },
      { contentType: 'application/zip', fieldId: 'files', fileName: 'logs.zip', id: 'attachment-blocked', scanStatus: 'blocked', sizeBytes: 902_311 },
    ],
    messages: [
      { body: 'Which Safari version are you on?', createdAt: '2026-08-09T01:00:00.000Z', direction: 'internal', id: 'message-1', source: 'internal' },
      { body: 'Safari 18 on macOS 15.', createdAt: '2026-08-09T02:00:00.000Z', direction: 'requester', id: 'message-2', source: 'web' },
    ],
    formDefaultLocale: 'en',
    onOpenAttachment: openAttachment,
  }
}

/** Storybook metadata for the intake form thread. */
const meta = {
  title: 'Application/Triage/Form Thread',
  component: TriageFormThread,
  args: {
    locale: 'en',
    t,
    thread: readyThread(onOpenAttachment),
  },
  decorators: [
    (Story) => (
      <div className="max-w-[720px] p-6">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TriageFormThread>

/** Storybook metadata for the intake form thread. */
export default meta

/** Story type of the intake form thread stories. */
type Story = StoryObj<typeof meta>

/** Answers, attachments, and replies are loaded; only the scan-approved file can be opened. */
export const Ready: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('Safari 18 on macOS 15.')).toBeVisible()
    await expect(canvas.getByText('Work is blocked')).toBeVisible()
    const openButtons = canvas.getAllByRole('button', { name: 'Open' })
    await expect(openButtons).toHaveLength(1)
    const [openButton] = openButtons
    if (!openButton) throw new Error('Missing open button.')
    await userEvent.click(openButton)
    await expect(onOpenAttachment).toHaveBeenCalledWith('attachment-available')
  },
}

/** Opening an attachment fails, so the row shows an error next to the file. */
export const AttachmentOpenFails: Story = {
  args: {
    thread: readyThread(onOpenAttachmentFailing),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: 'Open' }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent('The attachment could not be opened.')
  },
}

/** The submission is still loading. */
export const Loading: Story = {
  args: {
    thread: { kind: 'loading' },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('Loading answers and replies')
  },
}

/** The submission failed to load; the operator can retry instead of seeing an empty thread. */
export const LoadError: Story = {
  args: {
    thread: { kind: 'error', onRetry },
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Retry' }))
    await expect(onRetry).toHaveBeenCalled()
  },
}

/** Japanese labels and option names from the form version. */
export const Japanese: Story = {
  args: {
    locale: 'ja',
    t: createTranslator('ja'),
  },
}
