import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import type { AgentRunAnswerBriefTarget } from '../model/agentRunAnswerBrief'
import { AgentRunAnswerBriefForm, type AgentRunAnswerBriefResult } from './AgentRunAnswerBriefForm'
import { createAgentRunReportChipsLabels } from './agentRunReportLabels'

/** Text of the stories. */
const labels = createAgentRunReportChipsLabels('en').answerBrief

/**
 * Creates a save action that ends the same way every time.
 *
 * @param result - How every save ends.
 * @returns Spy save action.
 */
function saveWith(result: AgentRunAnswerBriefResult) {
  return fn(async (...args: [AgentRunAnswerBriefTarget, string]): Promise<AgentRunAnswerBriefResult> => (args[1] === '' ? 'failed' : result))
}

/** Metadata of the brief form stories. */
const meta = {
  title: 'Application/Work Items/Agent Run Answer Brief Form',
  component: AgentRunAnswerBriefForm,
  parameters: {
    layout: 'padded',
  },
  args: {
    labels,
    hasProject: true,
    initialEntry: '- Which bucket should I use for the import test?\n  Use the staging bucket. Never touch production.',
    onSave: saveWith('saved'),
  },
} satisfies Meta<typeof AgentRunAnswerBriefForm>

export default meta

/** Story type of the brief form. */
type Story = StoryObj<typeof meta>

/** Closed behind its button, as it appears under an answered question. */
export const Closed: Story = {}

/** Saving to the Project brief by default, then showing the saved message. */
export const SavesToProjectBrief: Story = {
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(args.onSave).toHaveBeenCalledWith('project', args.initialEntry)
    await expect(await canvas.findByRole('status')).toHaveTextContent(labels.saved)
  },
}

/** A Work Item without a Project offers only the Team brief. */
export const TeamBriefOnly: Story = {
  args: { hasProject: false },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await expect(canvas.queryByRole('combobox')).toBeNull()
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(args.onSave).toHaveBeenCalledWith('team', args.initialEntry)
  },
}

/** Settings saved by someone else first: the text stays for another try after a reload. */
export const Conflict: Story = {
  args: { onSave: saveWith('conflict') },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent(labels.conflict)
    await expect(canvas.getByRole('textbox')).toHaveValue(meta.args.initialEntry)
  },
}

/** The brief would exceed its size limit. */
export const TooLong: Story = {
  args: { onSave: saveWith('too-long') },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByRole('button', { name: labels.open }))
    await userEvent.click(canvas.getByRole('button', { name: labels.submit }))
    await expect(await canvas.findByRole('alert')).toHaveTextContent(labels.tooLong)
  },
}
