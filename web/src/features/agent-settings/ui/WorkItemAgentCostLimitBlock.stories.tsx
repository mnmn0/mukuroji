import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import {
  workItemAgentCostLimitLowerBoundFixture,
  workItemAgentCostLimitManagerLimitedFixture,
  workItemAgentCostLimitNoTeamLimitFixture,
  workItemAgentCostLimitOwnLimitFixture,
  workItemAgentCostLimitViewerLimitedFixture,
} from '../fixtures'
import { readWorkItemAgentCostLimitDisplay } from '../model/workItemAgentCostLimit'
import { WorkItemAgentCostLimitBlock } from './WorkItemAgentCostLimitBlock'

/** Storybook metadata for the Work Item AI cost limit block. */
const meta = {
  title: 'Application/Agent Settings/Work Item AI Cost Limit',
  component: WorkItemAgentCostLimitBlock,
  parameters: { layout: 'padded' },
  decorators: [
    (Story) => (
      <div className="max-w-md">
        <Story />
      </div>
    ),
  ],
  args: {
    canSave: false,
    draft: '',
    draftDiscarded: false,
    invalid: false,
    isSaving: false,
    locale: 'en',
    onConfirmPending: fn(),
    onDiscardPending: fn(),
    onDraftChange: fn(),
    onReset: fn(),
    onRetry: fn(),
    onSave: fn(),
    workItemReplaced: false,
  },
} satisfies Meta<typeof WorkItemAgentCostLimitBlock>

export default meta

/** Story type of the Work Item AI cost limit block. */
type Story = StoryObj<typeof meta>

/** A viewer learns that agents are stopped, without any amount. */
export const ViewerLimited: Story = {
  args: { display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitViewerLimitedFixture) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('work-item-agent-cost-limit-reached')).toBeVisible()
    await expect(canvas.queryByText(/\$/)).toBeNull()
    await expect(canvas.queryByRole('textbox')).toBeNull()
  },
}

/** A manager sees the spent Team limit and can raise the Work Item's own limit. */
export const ManagerLimited: Story = {
  args: {
    canSave: true,
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitManagerLimitedFixture),
    draft: '40',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('Cost $20.48 / limit $20.00')).toBeVisible()
    await expect(canvas.getByRole('textbox', { name: 'Limit for this Work Item only (USD)' })).toHaveValue('40')
    await expect(canvas.getByRole('button', { name: 'Save limit' })).toBeEnabled()
    await expect(canvas.queryByRole('button', { name: 'Use the Team limit' })).toBeNull()
  },
}

/** The server read only part of the usage, so a manager sees the cost as a lower bound. */
export const ManagerSpentLowerBound: Story = {
  args: { display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitLowerBoundFixture) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText('Cost at least $18.75 / limit $20.00')).toBeVisible()
    await expect(canvas.queryByTestId('work-item-agent-cost-limit-reached')).toBeNull()
  },
}

/** A manager gave the Work Item its own limit, which it is still under. */
export const ManagerOwnLimit: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '50',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.queryByTestId('work-item-agent-cost-limit-reached')).toBeNull()
    await expect(canvas.getByText('This limit is for this Work Item only (the Team’s limit is $20.00).')).toBeVisible()
    await expect(canvas.getByRole('button', { name: 'Save limit' })).toBeDisabled()
    await expect(canvas.getByRole('button', { name: 'Use the Team limit' })).toBeEnabled()
  },
}

/** The limit was read for a Work Item created again under the same ID, so none of it is shown or can be changed. */
export const ManagerWorkItemReplaced: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '50',
    workItemReplaced: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('work-item-agent-cost-limit-replaced')).toHaveTextContent('Reload the page.')
    await expect(canvas.queryByText(/\$/)).toBeNull()
    await expect(canvas.queryByRole('textbox')).toBeNull()
    await expect(canvas.queryByRole('button')).toBeNull()
  },
}

/** A viewer is not told that agents are stopped when that was read for another Work Item under the same ID. */
export const ViewerWorkItemReplaced: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitViewerLimitedFixture),
    workItemReplaced: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('work-item-agent-cost-limit-replaced')).toHaveTextContent('Reload the page.')
    await expect(canvas.queryByTestId('work-item-agent-cost-limit-reached')).toBeNull()
  },
}

/** The Work Item was created again while a manager typed, so the amount was dropped and the editor starts over. */
export const ManagerDraftDiscarded: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '50',
    draftDiscarded: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('status')).toHaveTextContent('the amount you typed was discarded')
    await expect(canvas.getByRole('textbox')).toHaveValue('50')
    await expect(canvas.getByRole('button', { name: 'Save limit' })).toBeDisabled()
  },
}

/** The Team removed its limit as well, so the dropped amount is reported without an editor to type it again. */
export const ManagerDraftDiscardedWithoutTeamLimit: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitNoTeamLimitFixture),
    draftDiscarded: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('status')).toHaveTextContent('the amount you typed was discarded')
    await expect(canvas.queryByRole('textbox')).toBeNull()
  },
}

/** The answer to a save was lost, so only confirming or discarding that save is offered. */
export const ManagerConfirmsSave: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '60',
    feedback: { kind: 'error' },
    pending: {
      expectedRevision: 1,
      expectedWorkItemGeneration: workItemAgentCostLimitOwnLimitFixture.workItemGeneration,
      limitMicroUsd: 60_000_000,
    },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent('The result of setting this Work Item’s limit to $60.00 was not received.')
    await expect(canvas.queryByRole('textbox')).toBeNull()
    await expect(canvas.queryByRole('button', { name: 'Use the Team limit' })).toBeNull()
    await userEvent.click(canvas.getByRole('button', { name: 'Confirm save' }))
    await expect(args.onConfirmPending).toHaveBeenCalledOnce()
    await userEvent.click(canvas.getByRole('button', { name: 'Discard and edit again' }))
    await expect(args.onDiscardPending).toHaveBeenCalledOnce()
  },
}

/** The answer to a removal was lost and the Team removed its limit since; the save can still be confirmed. */
export const ManagerConfirmsRemovalWithoutTeamLimit: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitNoTeamLimitFixture),
    feedback: { kind: 'error' },
    pending: {
      expectedRevision: 1,
      expectedWorkItemGeneration: workItemAgentCostLimitNoTeamLimitFixture.workItemGeneration,
      limitMicroUsd: null,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/The Team sets no AI cost limit per Work Item/)).toBeVisible()
    await expect(canvas.getByRole('alert')).toHaveTextContent('The result of returning to the Team limit was not received.')
    await expect(canvas.getByRole('button', { name: 'Confirm save' })).toBeEnabled()
    await expect(canvas.getByRole('button', { name: 'Discard and edit again' })).toBeEnabled()
  },
}

/** The archive refused the resend, which does not tell whether the first send committed, so it stays pending. */
export const ManagerConfirmsSaveWhileArchived: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '60',
    feedback: { kind: 'scope-archived' },
    loadFailure: 'scope-archived',
    pending: {
      expectedRevision: 1,
      expectedWorkItemGeneration: workItemAgentCostLimitOwnLimitFixture.workItemGeneration,
      limitMicroUsd: 60_000_000,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent('The result of setting this Work Item’s limit to $60.00 was not received.')
    await expect(canvas.getByRole('alert')).toHaveTextContent('Press “Confirm save” after the Project or Team is restored.')
    await expect(canvas.queryByRole('textbox')).toBeNull()
    await expect(canvas.getByRole('button', { name: 'Confirm save' })).toBeEnabled()
    await expect(canvas.getByRole('button', { name: 'Discard and edit again' })).toBeEnabled()
  },
}

/** A read found the archive while a save waits to be confirmed, so the manager is not told to reload. */
export const ManagerConfirmsSaveAfterArchivedRead: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '60',
    feedback: { kind: 'error' },
    loadFailure: 'scope-archived',
    pending: {
      expectedRevision: 1,
      expectedWorkItemGeneration: workItemAgentCostLimitOwnLimitFixture.workItemGeneration,
      limitMicroUsd: 60_000_000,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/Do not reload the page until the result of the save is known/)).toBeVisible()
    await expect(canvas.queryByRole('button', { name: 'Load the AI cost limit again' })).toBeNull()
    await expect(canvas.getByRole('button', { name: 'Confirm save' })).toBeEnabled()
    await expect(canvas.getByRole('button', { name: 'Discard and edit again' })).toBeEnabled()
  },
}

/** The server refused the resend as invalid, which does not tell whether the first send committed either. */
export const ManagerConfirmsSaveRefusedAsInvalid: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '60',
    feedback: { kind: 'invalid', message: 'expectedWorkItemGeneration is not supported.' },
    pending: {
      expectedRevision: 1,
      expectedWorkItemGeneration: workItemAgentCostLimitOwnLimitFixture.workItemGeneration,
      limitMicroUsd: 60_000_000,
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent('The result of setting this Work Item’s limit to $60.00 was not received.')
    await expect(canvas.getByRole('alert')).toHaveTextContent('The server refused this save as invalid, so the result is still unknown.')
    await expect(canvas.queryByRole('textbox')).toBeNull()
    await expect(canvas.getByRole('button', { name: 'Confirm save' })).toBeEnabled()
    await expect(canvas.getByRole('button', { name: 'Discard and edit again' })).toBeEnabled()
  },
}

/** A retried save had been applied before the Work Item was deleted. */
export const SavedToReplacedWorkItem: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitManagerLimitedFixture),
    feedback: { kind: 'saved-to-replaced' },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('This save was applied to the earlier Work Item')
  },
}

/** A retried save had been applied, but the limit was changed again since. */
export const SavedThenChanged: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '50',
    feedback: { kind: 'saved-then-changed' },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status')).toHaveTextContent('the limit has been changed since')
  },
}

/** The Team sets no limit, so a manager is told where to set one. */
export const NoTeamLimit: Story = {
  args: { display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitNoTeamLimitFixture) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/The Team sets no AI cost limit per Work Item/)).toBeVisible()
    await expect(canvas.queryByRole('textbox')).toBeNull()
  },
}

/** No limit applies and the viewer cannot set one, so nothing is shown. */
export const NoLimitViewer: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay({ ...workItemAgentCostLimitNoTeamLimitFixture, canManage: false, amounts: undefined }),
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).queryByTestId('work-item-agent-cost-limit')).toBeNull()
  },
}

/** The limit could not be read. */
export const LoadError: Story = {
  args: { loadFailure: 'failed' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Load the AI cost limit again' })).toBeVisible()
  },
}

/** Reading the limit again failed, so the values read earlier stay shown with a retry. */
export const LoadErrorOverEarlierValues: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitManagerLimitedFixture),
    loadFailure: 'failed',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent('The AI cost limit could not be loaded.')
    await expect(canvas.getByRole('button', { name: 'Load the AI cost limit again' })).toBeVisible()
    await expect(canvas.getByText('Cost $20.48 / limit $20.00')).toBeVisible()
  },
}

/**
 * Reading the limit again fails because the Work Item's Team or Project was archived meanwhile. A retry
 * cannot help, so the manager is told to save the typed amount after the restore.
 */
export const LoadErrorWhileArchived: Story = {
  args: {
    canSave: true,
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '60',
    loadFailure: 'scope-archived',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent(/save the limit after the Project or Team is restored/)
    await expect(canvas.queryByRole('button', { name: 'Load the AI cost limit again' })).toBeNull()
    await expect(canvas.getByRole('textbox', { name: 'Limit for this Work Item only (USD)' })).toHaveValue('60')
    await expect(canvas.getByRole('button', { name: 'Save limit' })).toBeEnabled()
  },
}

/** Someone without the editor reads the limit of an archived Team or Project again after the restore. */
export const ViewerLoadErrorWhileArchived: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitViewerLimitedFixture),
    loadFailure: 'scope-archived',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent(/Load it again after the Project or Team is restored/)
    await expect(canvas.getByRole('button', { name: 'Load the AI cost limit again' })).toBeVisible()
  },
}

/** A save was refused and reading the latest values failed, so the block asks for them first. */
export const ConflictNotReloaded: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    feedback: { kind: 'conflict', setsLimit: true },
    loadFailure: 'failed',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/Load the latest values, check them, and save again/)).toBeVisible()
    await expect(canvas.queryByText(/The latest values are loaded/)).toBeNull()
    await expect(canvas.getByRole('button', { name: 'Load the AI cost limit again' })).toBeVisible()
  },
}

/** A pending save was sent again and refused, while the first send may still be applied. */
export const ResendConflict: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    feedback: { kind: 'resend-conflict' },
  },
  play: async ({ canvasElement }) => {
    const alert = within(canvasElement).getByRole('alert')
    await expect(alert).toHaveTextContent(/The first one may still be applied/)
    await expect(alert).not.toHaveTextContent(/not saved/)
  },
}

/**
 * A pending save was sent again and refused, and its Team or Project is archived. The limit has to be read
 * again after the restore, so a retry is offered beside the editor.
 */
export const ResendConflictWhileArchived: Story = {
  args: {
    canSave: true,
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '60',
    feedback: { kind: 'scope-archived', afterResendConflict: true },
    loadFailure: 'scope-archived',
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByText(/The first one may already be applied/)).toBeVisible()
    await expect(canvas.queryByText(/its limit cannot be saved/)).toBeNull()
    await expect(canvas.getByRole('button', { name: 'Load the AI cost limit again' })).toBeEnabled()
    await expect(canvas.getByRole('textbox', { name: 'Limit for this Work Item only (USD)' })).toHaveValue('60')
  },
}

/** A save is pending, so the typed amount is held until it completes. */
export const Saving: Story = {
  args: {
    canSave: true,
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitManagerLimitedFixture),
    draft: '40',
    isSaving: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('textbox', { name: 'Limit for this Work Item only (USD)' })).toHaveAttribute('readonly')
    await expect(canvas.getByRole('button', { name: 'Saving…' })).toBeDisabled()
  },
}

/** A save was refused because the Team removed its limit in the meantime. */
export const TeamLimitRemovedWhileEditing: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitNoTeamLimitFixture),
    feedback: { kind: 'conflict', setsLimit: true },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('alert')).toHaveTextContent(/a limit for this Work Item cannot be saved/)
  },
}

/**
 * A save was refused because the Work Item's Team or Project is archived. The editor stays, since the
 * same amount saves once that Team or Project is restored, and nothing asks for a reload, which never helps.
 */
export const SaveRefusedWhileArchived: Story = {
  args: {
    canSave: true,
    display: readWorkItemAgentCostLimitDisplay(workItemAgentCostLimitOwnLimitFixture),
    draft: '60',
    feedback: { kind: 'scope-archived' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent(/Project or Team was archived/)
    await expect(canvas.queryByText(/Reload the page/)).toBeNull()
    await expect(canvas.getByRole('textbox', { name: 'Limit for this Work Item only (USD)' })).toHaveValue('60')
    await expect(canvas.getByRole('button', { name: 'Save limit' })).toBeEnabled()
  },
}

/**
 * A return to the Team limit was refused because someone else saved first. A removal is never
 * refused for a missing Team limit, so the generic conflict is shown even without one.
 */
export const RemovalConflictWithoutTeamLimit: Story = {
  args: {
    display: readWorkItemAgentCostLimitDisplay({ ...workItemAgentCostLimitNoTeamLimitFixture, amounts: { workItemLimitMicroUsd: 30_000_000 } }),
    feedback: { kind: 'conflict', setsLimit: false },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('alert')).toHaveTextContent(/The limit, the Work Item, or your access changed after it was loaded/)
  },
}
