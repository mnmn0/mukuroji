import { AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS, type WorkItemArtifactStatusesResponse } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'
import type { Locale } from '../../shared/i18n/i18n'
import { COMPLETION_GATE_OVERRIDE_REASON_FORM_FIELD } from '../model/completionGateOverride'
import {
  WorkItemCompletionGateChecklist,
  WorkItemCompletionGateStatus,
  type WorkItemCompletionGateStatusProps,
} from './WorkItemCompletionGateStatus'

/** Form ID the story editor uses, as the Work Item editor passes its own form ID. */
const storyFormId = 'completion-gate-story-editor'

/** Props of the story harness: the checklist props and the editor's submit callback. */
type CompletionGateStoryProps = WorkItemCompletionGateStatusProps & {
  /** Receives the status and override reason the editor form submits. */
  onSubmit: (values: { status: string; reason: string }) => void
}

/**
 * Renders the checklist next to a minimal Work Item editor form, so the override reason is
 * submitted with the chosen status the way the detail pane saves it.
 *
 * @param props - Checklist props and the submit callback.
 * @returns The checklist and the editor form.
 */
function CompletionGateStoryHarness({ onSubmit, ...props }: CompletionGateStoryProps) {
  return (
    <div className="grid max-w-xl gap-3">
      <WorkItemCompletionGateStatus {...props} />
      <form
        className="flex flex-wrap items-center gap-2"
        id={storyFormId}
        onSubmit={(event) => {
          event.preventDefault()
          const values = new FormData(event.currentTarget)
          onSubmit({
            status: String(values.get('status') ?? ''),
            reason: String(values.get(COMPLETION_GATE_OVERRIDE_REASON_FORM_FIELD) ?? ''),
          })
        }}
      >
        <label className="text-sm" htmlFor={`${storyFormId}-status`}>Status</label>
        <select className="workbench-input px-2 py-1" defaultValue="doing" id={`${storyFormId}-status`} name="status">
          <option value="doing">Doing</option>
          <option value="done">Done</option>
        </select>
        <button className="workbench-button px-3 py-1" type="submit">Save</button>
      </form>
    </div>
  )
}

/** Metadata of the completion Gate checklist stories. */
const meta = {
  title: 'Application/Work Items/Completion Gate Status',
  component: CompletionGateStoryHarness,
  args: {
    policy: { acceptanceCriteria: 'required', humanApproval: 'warn' },
    acceptanceCriteria: [
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', text: 'Tests pass', satisfied: true },
      { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2', text: 'Docs updated', satisfied: false },
    ],
    approvalSummary: { pendingCount: 0, approvedCount: 0, changesRequestedCount: 0, rejectedCount: 0, overdueCount: 0 },
    locale: 'ja',
    onSubmit: fn(),
  },
} satisfies Meta<typeof CompletionGateStoryHarness>

export default meta
/** Typed completion Gate checklist story. */
type Story = StoryObj<typeof meta>

/** A manager enters an override reason and saves the Work Item as completed with the unmet Gate. */
export const ManagerOverride: Story = {
  args: { overrideFormId: storyFormId },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const reason = canvas.getByLabelText('Gate を override して完了にする理由（マネージャー）')
    await userEvent.type(reason, 'Docs ship in the follow-up release.')
    await userEvent.selectOptions(canvas.getByLabelText('Status'), 'done')
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }))
    await expect(args.onSubmit).toHaveBeenCalledWith({ status: 'done', reason: 'Docs ship in the follow-up release.' })
  },
}

/** A viewer who does not manage the Work Item sees the checklist but no override field. */
export const NonManager: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('work-item-completion-gate')).toBeVisible()
    await expect(canvas.queryByLabelText('Gate を override して完了にする理由（マネージャー）')).toBeNull()
  },
}

/** A fulfilled Gate never asks for an override reason, even from a manager. */
export const FulfilledGate: Story = {
  args: {
    overrideFormId: storyFormId,
    acceptanceCriteria: [{ id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', text: 'Tests pass', satisfied: true }],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('work-item-completion-gate')).toBeVisible()
    await expect(canvas.queryByLabelText('Gate を override して完了にする理由（マネージャー）')).toBeNull()
  },
}

/** Props of the pull request story harness. */
type PullRequestStoryProps = {
  /** Display locale. */
  locale: Locale
  /** Milliseconds before the shown status goes stale when the story opens. */
  expiresInMs: number
  /** Whether the first read fails. */
  failFirstRead?: boolean
}

/**
 * Renders the checklist with a Gate that requires passing checks and one open pull request whose
 * checks passed, read once when the story opens. Retrying a failed read returns that status.
 *
 * @param props - Locale, time left before the status goes stale, and whether the first read fails.
 * @returns The checklist.
 */
function PullRequestStoryHarness({ expiresInMs, failFirstRead, locale }: PullRequestStoryProps) {
  const [response] = useState<WorkItemArtifactStatusesResponse>(() => ({
    teamId: 'team',
    workItemId: 'work-item',
    items: [{
      url: 'https://github.com/org/repo/pull/7',
      provider: 'github',
      repository: 'org/repo',
      number: 7,
      verification: 'verified',
      checkedAt: new Date(Date.now() - AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS + expiresInMs).toISOString(),
      pullRequest: { state: 'open', draft: false, headSha: 'a'.repeat(40), checks: 'success', review: 'none' },
    }],
  }))
  const [failed, setFailed] = useState(failFirstRead === true)
  return (
    <div className="max-w-xl">
      <WorkItemCompletionGateChecklist
        acceptanceCriteria={[]}
        approvalSummary={undefined}
        locale={locale}
        policy={{ pullRequestChecks: 'required' }}
        pullRequestRead={failed ? { failed: true, onRetry: () => setFailed(false) } : { response, failed: false }}
      />
    </div>
  )
}

/**
 * The same response stays on screen through a provider outage; once its status goes stale, the
 * condition shows as unavailable without a new response.
 */
export const PullRequestStatusGoesStale: StoryObj<typeof PullRequestStoryHarness> = {
  render: (args) => <PullRequestStoryHarness {...args} />,
  args: { locale: 'ja', expiresInMs: 1_500 },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const condition = () => canvas.getByText('報告された PR の check がすべて成功').closest('li')
    await expect(condition()).toHaveAttribute('data-state', 'met')
    await waitFor(() => expect(condition()).toHaveAttribute('data-state', 'unavailable'), { timeout: 5_000 })
  },
}

/** A failed read of the pull requests offers a retry, which shows the status read again. */
export const PullRequestReadRetry: StoryObj<typeof PullRequestStoryHarness> = {
  render: (args) => <PullRequestStoryHarness {...args} />,
  args: { locale: 'ja', expiresInMs: 60_000, failFirstRead: true },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const condition = () => canvas.getByText('報告された PR の check がすべて成功').closest('li')
    await expect(condition()).toHaveAttribute('data-state', 'unavailable')
    await userEvent.click(canvas.getByRole('button', { name: 'PR の状態を確かめ直す' }))
    await expect(condition()).toHaveAttribute('data-state', 'met')
    await expect(canvas.queryByRole('button', { name: 'PR の状態を確かめ直す' })).toBeNull()
  },
}
