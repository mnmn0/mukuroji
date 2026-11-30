import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import type { AgentRunReportAnswerResult } from '../mutations/useAnswerAgentRunReport'
import { AgentRunReportAnswerForm, type AgentRunReportAnswerDraft, type AgentRunReportAnswerFormProps } from './AgentRunReportAnswerForm'
import { createAgentRunReportChipsLabels } from './agentRunReportLabels'

/** Answer text of the stories. */
const labels = createAgentRunReportChipsLabels('en').answer

/**
 * Creates a send action that ends the same way for every answer; an empty one fails, as the server refuses it.
 *
 * @param result - How every non-empty answer ends.
 * @returns Spy send action.
 */
function answerWith(result: AgentRunReportAnswerResult) {
  return fn(async (body: string): Promise<AgentRunReportAnswerResult> => (body === '' ? 'failed' : result))
}

/** Name of the story-only button that unmounts and remounts the form. */
const TOGGLE_MOUNT = 'Toggle form mount'

/**
 * Keeps the form's draft in a parent, the way the report chips do, and lets the story unmount and
 * remount the form to show the draft surviving.
 *
 * @param props - Text and send action of the form.
 * @returns Mount toggle and, while mounted, the answer form.
 */
function RetainedDraftHarness(props: AgentRunReportAnswerFormProps) {
  const [mounted, setMounted] = useState(true)
  const [draft, setDraft] = useState<AgentRunReportAnswerDraft>()
  return (
    <div className="flex flex-col items-start gap-2">
      <button className="workbench-button-secondary h-7 px-2 text-xs" onClick={() => setMounted((value) => !value)} type="button">
        {TOGGLE_MOUNT}
      </button>
      {mounted ? <AgentRunReportAnswerForm {...props} draft={draft} onDraftChange={setDraft} /> : null}
    </div>
  )
}

/** Metadata of the answer form stories. */
const meta = {
  title: 'Application/Work Items/Agent Run Report Answer Form',
  component: AgentRunReportAnswerForm,
  parameters: {
    layout: 'padded',
  },
  args: {
    labels,
    onAnswer: answerWith('saved'),
  },
} satisfies Meta<typeof AgentRunReportAnswerForm>

export default meta

/** Story type of the answer form. */
type Story = StoryObj<typeof meta>

/** Opens the form, sends a trimmed answer, and closes once it is saved. */
export const Saved: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await userEvent.type(canvas.getByRole('textbox', { name: labels.label }), '  Use the staging bucket.  ')
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(args.onAnswer).toHaveBeenCalledWith('Use the staging bucket.')
    await waitFor(() => expect(canvas.queryByRole('form', { name: labels.label })).toBeNull())
    await expect(canvas.getByRole('button', { name: labels.open })).toBeVisible()
  },
}

/** Someone answered first; the form keeps the text and says so. */
export const Conflict: Story = {
  args: { onAnswer: answerWith('conflict') },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await userEvent.type(canvas.getByRole('textbox', { name: labels.label }), 'Go ahead.')
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent(labels.conflict)
    await expect(canvas.getByRole('textbox', { name: labels.label })).toHaveValue('Go ahead.')
  },
}

/** The answer could not be sent; the text stays so it can be sent again. */
export const Failed: Story = {
  args: { onAnswer: answerWith('failed') },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await userEvent.type(canvas.getByRole('textbox', { name: labels.label }), 'Go ahead.')
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent(labels.failed)
    await expect(canvas.getByRole('button', { name: labels.submit })).toBeEnabled()
  },
}

/** Typed text survives the form unmounting and returning, and is gone once the answer is saved. */
export const RetainedDraft: Story = {
  render: (args) => <RetainedDraftHarness {...args} />,
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await userEvent.type(canvas.getByRole('textbox', { name: labels.label }), 'Keep this.')
    await userEvent.click(canvas.getByRole('button', { name: TOGGLE_MOUNT }))
    await expect(canvas.queryByRole('textbox', { name: labels.label })).toBeNull()
    await userEvent.click(canvas.getByRole('button', { name: TOGGLE_MOUNT }))
    await expect(canvas.getByRole('textbox', { name: labels.label })).toHaveValue('Keep this.')
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(args.onAnswer).toHaveBeenCalledWith('Keep this.')
    await waitFor(() => expect(canvas.queryByRole('textbox', { name: labels.label })).toBeNull())
    await userEvent.click(canvas.getByRole('button', { name: TOGGLE_MOUNT }))
    await userEvent.click(canvas.getByRole('button', { name: TOGGLE_MOUNT }))
    await expect(canvas.getByRole('button', { name: labels.open })).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await expect(canvas.getByRole('textbox', { name: labels.label })).toHaveValue('')
  },
}

/** Japanese text, with the form open. */
export const Japanese: Story = {
  args: { labels: createAgentRunReportChipsLabels('ja').answer },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: createAgentRunReportChipsLabels('ja').answer.open }))
  },
}
