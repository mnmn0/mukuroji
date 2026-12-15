import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, fn, userEvent, within } from 'storybook/test'
import { collaborationWorkspaceMemberFixtures } from '../../issues/fixtures'
import {
  blockedVideoFileFixture,
  fileArtifactsControllerFixture,
  imageFileFixture,
  scanningPdfFileFixture,
} from '../fixtures'
import { IssueArtifactsPanel } from './IssueArtifactsPanel'

const meta = {
  title: 'Application/Files/Issue Artifacts Panel',
  component: IssueArtifactsPanel,
  parameters: { layout: 'centered' },
  decorators: [
    (Story) => (
      <div className="workbench-shell w-[440px] max-w-[calc(100vw-32px)] overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-surface">
        <Story />
      </div>
    ),
  ],
  args: {
    controller: fileArtifactsControllerFixture,
    currentMemberKey: 'demo@example.com',
    locale: 'ja',
    members: collaborationWorkspaceMemberFixtures,
  },
} satisfies Meta<typeof IssueArtifactsPanel>

/**
 * IssueArtifactsPanel の Storybook metadata です。
 */
export default meta

/**
 * IssueArtifactsPanel Story の型です。
 */
type Story = StoryObj<typeof meta>

/**
 * Version、scan、approval が混在する標準状態です。
 */
export const Default: Story = {}

/**
 * Requester が pending approval を取り消せる状態です。
 */
export const CancelableApproval: Story = {
  args: { currentMemberKey: 'sato@example.com' },
}

/**
 * File がまだ添付されていない空状態です。
 */
export const Empty: Story = {
  args: {
    controller: {
      ...fileArtifactsControllerFixture,
      approvals: [],
      files: [],
    },
  },
}

/**
 * Upload と mutation が許可されていない参照専用状態です。
 */
export const ReadOnly: Story = {
  args: {
    controller: {
      ...fileArtifactsControllerFixture,
      capabilities: { canRequestApproval: false, canUpload: false },
      files: [imageFileFixture].map((file) => ({
        ...file,
        capabilities: {
          canAnnotate: false,
          canDelete: false,
          canDownload: true,
          canRequestApproval: false,
          canUploadVersion: false,
        },
      })),
    },
  },
}

/**
 * Scan 中と block 済みの file だけを表示する状態です。
 */
export const ScanAttention: Story = {
  args: {
    controller: {
      ...fileArtifactsControllerFixture,
      approvals: [],
      files: [scanningPdfFileFixture, blockedVideoFileFixture],
    },
  },
}

/**
 * Project File tab と同じ広幅 table layout です。
 */
export const Expanded: Story = {
  args: {
    expanded: true,
  },
  decorators: [
    (Story) => (
      <div className="workbench-shell w-[980px] max-w-[calc(100vw-32px)] bg-[var(--workbench-canvas)] p-5">
        <Story />
      </div>
    ),
  ],
}

/**
 * Opens the approval request form of a story, where the reviewer candidates are shown.
 *
 * @param canvasElement - Root element of the story.
 * @returns Queries scoped to the opened form.
 */
async function openApprovalRequestForm(canvasElement: HTMLElement) {
  const canvas = within(canvasElement)
  await userEvent.click(canvas.getByRole('button', { name: '承認を依頼' }))
  return within(canvas.getByTestId('approval-request-form'))
}

/**
 * 承認者候補を読み込み中の状態です。候補が届くまで誰も選べません。
 */
export const ReviewerCandidatesLoading: Story = {
  args: {
    controller: { ...fileArtifactsControllerFixture, reviewerCandidates: { status: 'loading' } },
  },
  play: async ({ canvasElement }) => {
    const canvas = await openApprovalRequestForm(canvasElement)
    await expect(canvas.getByTestId('approval-reviewers-loading')).toBeInTheDocument()
    await expect(canvas.queryByRole('checkbox')).not.toBeInTheDocument()
  },
}

/**
 * 承認者候補を読めなかった状態です。再読み込みで候補を読み直します。
 */
export const ReviewerCandidatesError: Story = {
  args: {
    controller: { ...fileArtifactsControllerFixture, reviewerCandidates: { status: 'error', retry: fn() } },
  },
  play: async ({ args, canvasElement }) => {
    const canvas = await openApprovalRequestForm(canvasElement)
    await expect(canvas.getByRole('alert')).toHaveTextContent('承認者の候補を読み込めませんでした。')
    await userEvent.click(canvas.getByRole('button', { name: '再読み込み' }))
    const candidates = args.controller.reviewerCandidates
    if (candidates?.status !== 'error') throw new Error('Expected the failed candidate state.')
    await expect(candidates.retry).toHaveBeenCalledTimes(1)
  },
}

/**
 * 承認者候補を読み込んだ状態です。候補だけを選べます。
 */
export const ReviewerCandidatesReady: Story = {
  args: {
    controller: {
      ...fileArtifactsControllerFixture,
      reviewerCandidates: { status: 'ready', reviewers: collaborationWorkspaceMemberFixtures.slice(0, 2) },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = await openApprovalRequestForm(canvasElement)
    await expect(canvas.getAllByRole('checkbox')).toHaveLength(2)
  },
}
