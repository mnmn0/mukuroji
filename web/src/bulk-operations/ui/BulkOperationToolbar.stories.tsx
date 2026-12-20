import { AUTOMATION_SCHEMA_VERSION, BULK_OPERATION_MAX_ITEMS } from '@mukuroji/contracts'
import type { BulkOperation } from '@mukuroji/contracts'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { createTranslator } from '../../shared/i18n/i18n'
import { BulkOperationNotSentError, BulkOperationsApiError } from '../api/errors'
import { BulkOperationToolbar, type BulkOperationSelection } from './BulkOperationToolbar'
import { expect, fn, userEvent, waitFor, within } from 'storybook/test'

const selectedItems: BulkOperationSelection[] = [
  {
    expectedRevision: 3,
    label: 'Release checklist',
    selectionKey: 'refero:core-team:release-checklist',
    teamId: 'core-team',
    workItemId: 'release-checklist',
  },
  {
    expectedRevision: 5,
    label: 'Brand review',
    selectionKey: 'refero:design-team:brand-review',
    teamId: 'design-team',
    workItemId: 'brand-review',
  },
  {
    expectedRevision: 2,
    label: 'Publish notes',
    selectionKey: 'refero:core-team:publish-notes',
    teamId: 'core-team',
    workItemId: 'publish-notes',
  },
]

const operationTargets = selectedItems.map(({ expectedRevision, teamId, workItemId }) => ({
  expectedRevision,
  teamId,
  workItemId,
}))

const partialOperation: BulkOperation = {
  action: { archived: true, type: 'archive' as const },
  actorMemberKey: 'member-owner',
  createdAt: '2026-07-16T02:00:00.000Z',
  id: 'bulk-partial-1',
  revision: 4,
  items: [
    {
      ...operationTargets[0],
      retryable: false,
      status: 'succeeded' as const,
      undoable: true,
    },
    {
      ...operationTargets[1],
      errorCode: 'WorkItemRevisionConflict',
      errorMessage: 'The Work Item changed after preview.',
      retryable: false,
      status: 'failed' as const,
      undoable: false,
    },
    {
      ...operationTargets[2],
      errorCode: 'DynamoDbThrottled',
      errorMessage: 'The item can be retried safely.',
      retryable: true,
      status: 'failed' as const,
      undoable: false,
    },
  ],
  schemaVersion: AUTOMATION_SCHEMA_VERSION,
  status: 'partial' as const,
  updatedAt: '2026-07-16T02:00:02.000Z',
  workspaceId: 'workspace-1',
}

const succeededOperation = {
  ...partialOperation,
  id: 'bulk-succeeded-1',
  items: partialOperation.items.map((item) => ({
    ...item,
    errorCode: undefined,
    errorMessage: undefined,
    retryable: false,
    status: 'succeeded' as const,
    undoable: true,
  })),
  status: 'succeeded' as const,
}

const runningOperation = {
  ...partialOperation,
  id: 'bulk-running-1',
  status: 'running' as const,
}

const meta = {
  title: 'Application/Projects/Bulk Operation Toolbar',
  component: BulkOperationToolbar,
  parameters: { layout: 'padded' },
  args: {
    projectOptions: [
      { id: 'refero', label: 'Refero' },
      { id: 'product-roadmap', label: 'Product Roadmap' },
    ],
    selectedItems,
    t: createTranslator('en'),
    visibleItems: selectedItems,
    workspaceId: 'workspace-1',
    onApply: async () => partialOperation,
    onPreview: async (request) => ({
      action: request.action,
      canApply: true,
      items: request.items.map((item) => ({
        ...item,
        retryable: false,
        status: 'ready' as const,
        undoable: false,
      })),
      operationToken: 'preview-token',
    }),
    onRetry: async () => partialOperation,
    onUndo: async () => ({ ...succeededOperation, status: 'undone' as const }),
    onVisibleSelectionChange: () => undefined,
  },
} satisfies Meta<typeof BulkOperationToolbar>

/** Bulk operation toolbar Storybook metadata です。 */
export default meta

/** Bulk operation toolbar Story の型です。 */
type Story = StoryObj<typeof meta>

/** More Work Items than the server takes in one change are selected, so the review waits for fewer. */
const tooManySelected: BulkOperationSelection[] = Array.from({ length: BULK_OPERATION_MAX_ITEMS + 1 }, (_, index) => ({
  expectedRevision: 1,
  label: `Plan line ${index + 1}`,
  selectionKey: `refero:core-team:line-${index + 1}`,
  teamId: 'core-team',
  workItemId: `line-${index + 1}`,
}))

/** A selection over the server's limit explains the limit and does not offer a review. */
export const TooManySelected: Story = {
  args: {
    selectedItems: tooManySelected,
    taskActionRequest: { actionId: 'archive', projectId: 'refero', requestId: 1 },
    visibleItems: tooManySelected,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(canvas.getByTestId('bulk-too-many')).toBeInTheDocument()
    await expect(canvas.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  },
}

/** Success、conflict、retryable failure が混在する結果です。 */
export const PartialFailure: Story = {
  args: { initialOperation: partialOperation },
}

/** 成功 item を undo できる結果です。 */
export const UndoAvailable: Story = {
  args: { initialOperation: succeededOperation },
}

/** Guest/read-only user に一括操作を許可しない状態です。 */
export const ReadOnly: Story = {
  args: {
    initialOperation: undefined,
    onApply: undefined,
    onPreview: undefined,
    onRetry: undefined,
    onUndo: undefined,
    readOnly: true,
  },
}

/** Keeps the preview open when the owning detail editor declines a destructive mutation. */
export const BeforeMutationCanCancel: Story = {
  args: {
    onApply: fn(async () => partialOperation),
    onBeforeMutation: fn(() => false),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const editValue = canvas.getByRole('textbox')
    await userEvent.type(editValue, 'review')
    await userEvent.click(canvas.getByRole('button', { name: 'Review changes' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Apply' }))

    expect(args.onBeforeMutation).toHaveBeenCalledTimes(1)
    expect(args.onApply).not.toHaveBeenCalled()
    expect(canvas.getByRole('region', { name: 'Bulk operation preview' })).toBeInTheDocument()
  },
}

/** Keeps retry and undo from dispatching while the owning detail declines the mutation. */
export const DurableActionsRespectDraftGuard: Story = {
  args: {
    initialOperation: partialOperation,
    onBeforeMutation: fn(() => false),
    onRetry: fn(async () => partialOperation),
    onUndo: fn(async () => ({ ...succeededOperation, status: 'undone' as const })),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(canvas.getByTestId('bulk-retry-failed'))
    await userEvent.click(canvas.getByTestId('bulk-undo'))

    expect(args.onBeforeMutation).toHaveBeenCalledTimes(2)
    expect(args.onRetry).not.toHaveBeenCalled()
    expect(args.onUndo).not.toHaveBeenCalled()
    expect(canvas.getByTestId('bulk-operation-review')).toBeInTheDocument()
  },
}

/** Keeps resume from dispatching while a running operation targets a dirty detail. */
export const ResumeRespectsDraftGuard: Story = {
  args: {
    onBeforeMutation: fn(({ kind }) => kind !== 'resume'),
    onApply: fn(async () => runningOperation),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(canvas.getByRole('textbox'), 'review')
    await userEvent.click(canvas.getByRole('button', { name: 'Review changes' }))
    await userEvent.click(canvas.getByRole('button', { name: 'Apply' }))
    await expect(canvas.getByTestId('bulk-resume')).toBeInTheDocument()
    await userEvent.click(canvas.getByTestId('bulk-resume'))

    expect(args.onBeforeMutation).toHaveBeenCalledWith(expect.objectContaining({ kind: 'resume' }))
    expect(args.onApply).toHaveBeenCalledTimes(1)
    expect(canvas.getByTestId('bulk-operation-review')).toBeInTheDocument()
  },
}

/**
 * Reviews a change and presses Apply.
 *
 * @param canvas - Canvas of the story.
 */
async function reviewAndApply(canvas: ReturnType<typeof within>) {
  await userEvent.type(canvas.getByRole('textbox'), 'review')
  await userEvent.click(canvas.getByRole('button', { name: 'Review changes' }))
  await userEvent.click(canvas.getByRole('button', { name: 'Apply' }))
}

/** While a kept apply waits for its answer, the review cannot be closed. */
export const KeptApplyOnItsWay: Story = {
  args: {
    keepUnconfirmedApply: true,
    onApply: () => new Promise<BulkOperation>(() => undefined),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(canvas.getByRole('button', { name: 'Applying...' })).toBeDisabled()
    await expect(canvas.getByRole('button', { name: 'Close' })).toBeDisabled()
  },
}

/** While a new preview is on its way, the shown preview cannot be applied, so only one request is sent at a time. */
export const ApplyHeldWhilePreviewing: Story = {
  args: {
    keepUnconfirmedApply: true,
    onPreview: fn(meta.args.onPreview)
      .mockImplementationOnce(meta.args.onPreview)
      .mockImplementation(() => new Promise<Awaited<ReturnType<typeof meta.args.onPreview>>>(() => undefined)),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.type(canvas.getByRole('textbox'), 'review')
    await userEvent.click(canvas.getByRole('button', { name: 'Review changes' }))
    await expect(await canvas.findByRole('button', { name: 'Apply' })).toBeEnabled()
    await userEvent.click(canvas.getByRole('button', { name: 'Review changes' }))
    await waitFor(() => expect(args.onPreview).toHaveBeenCalledTimes(2))
    await expect(canvas.getByRole('button', { name: 'Apply' })).toBeDisabled()
  },
}

/** While a kept retry is on its way, the result cannot be closed, as the retry may change Work Items. */
export const KeptRetryOnItsWay: Story = {
  args: {
    keepUnconfirmedApply: true,
    onRetry: () => new Promise<BulkOperation>(() => undefined),
    onUnconfirmedApplyChange: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await userEvent.click(await canvas.findByRole('button', { name: /^Retry/ }))
    await expect(canvas.getByRole('button', { name: 'Close' })).toBeDisabled()
    // The page is told as the retry leaves, so leaving asks first while it is on its way.
    await expect(args.onUnconfirmedApplyChange).toHaveBeenLastCalledWith(true)
  },
}

/** An apply whose answer never came stays, and the same request can be sent again. */
export const UnconfirmedApplySentAgain: Story = {
  args: {
    keepUnconfirmedApply: true,
    onApply: fn<(...args: unknown[]) => Promise<BulkOperation>>()
      .mockRejectedValueOnce(new Error('The connection was lost.'))
      .mockResolvedValue(partialOperation),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(await canvas.findByTestId('bulk-unconfirmed-apply')).toBeInTheDocument()
    await expect(canvas.getByRole('button', { name: 'Review changes' })).toBeDisabled()
    await userEvent.click(canvas.getByRole('button', { name: 'Apply' }))
    await expect(await canvas.findByRole('region', { name: 'Bulk operation result' })).toBeInTheDocument()
    await expect(canvas.queryByTestId('bulk-unconfirmed-apply')).not.toBeInTheDocument()
    expect(args.onApply).toHaveBeenCalledTimes(2)
  },
}

/**
 * A running answer with every item done, such as one read from a concurrent send of the same request,
 * stays unconfirmed until the same request, sent again, comes back settled.
 */
export const RunningAnswerStaysUnconfirmed: Story = {
  args: {
    keepUnconfirmedApply: true,
    onApply: fn<(...args: unknown[]) => Promise<BulkOperation>>()
      .mockResolvedValueOnce({ ...succeededOperation, status: 'running' })
      .mockImplementation(() => new Promise<BulkOperation>((resolve) => {
        setTimeout(() => resolve(succeededOperation), 100)
      })),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(await canvas.findByTestId('bulk-unconfirmed-apply')).toHaveTextContent('still running')
    await expect(canvas.queryByRole('button', { name: /Undo/ })).not.toBeInTheDocument()
    await userEvent.click(canvas.getByRole('button', { name: 'Check the result again' }))
    await expect(canvas.getByRole('button', { name: 'Close' })).toBeDisabled()
    await waitFor(() => expect(canvas.queryByTestId('bulk-unconfirmed-apply')).not.toBeInTheDocument())
    await expect(canvas.queryByTestId('bulk-confirm-running')).not.toBeInTheDocument()
    expect(args.onApply).toHaveBeenCalledTimes(2)
  },
}

/** A first send the server refused, such as for a changed Work Item, was not saved, so nothing waits for it. */
export const FirstApplyRefused: Story = {
  args: {
    keepUnconfirmedApply: true,
    onApply: fn(async () => {
      throw new BulkOperationsApiError(409, 'A Work Item changed after the review.', 'BulkPreviewRejected')
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(await canvas.findByText('A Work Item changed after the review.')).toBeInTheDocument()
    await expect(canvas.queryByTestId('bulk-unconfirmed-apply')).not.toBeInTheDocument()
    await expect(canvas.getByRole('button', { name: 'Review changes' })).toBeEnabled()
  },
}

/** A refused re-send keeps the earlier unconfirmed apply, as the first send may have been saved. */
export const ResendRefusedStaysUnconfirmed: Story = {
  args: {
    keepUnconfirmedApply: true,
    onApply: fn<(...args: unknown[]) => Promise<BulkOperation>>()
      .mockRejectedValueOnce(new Error('The connection was lost.'))
      .mockRejectedValue(new BulkOperationsApiError(403, 'You cannot change these Work Items.')),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(await canvas.findByTestId('bulk-unconfirmed-apply')).toBeInTheDocument()
    await userEvent.click(canvas.getByRole('button', { name: 'Apply' }))
    await expect(await canvas.findByText('You cannot change these Work Items.')).toBeInTheDocument()
    await expect(canvas.getByTestId('bulk-unconfirmed-apply')).toBeInTheDocument()
    await expect(canvas.getByRole('button', { name: 'Review changes' })).toBeDisabled()
    expect(args.onApply).toHaveBeenCalledTimes(2)
  },
}

/** A revision conflict may come after the operation was saved, so even a first send stays unconfirmed. */
export const FirstApplyConflictStaysUnconfirmed: Story = {
  args: {
    keepUnconfirmedApply: true,
    onApply: fn(async () => {
      throw new BulkOperationsApiError(409, 'A Work Item changed while it was applied.', 'BulkOperationRevisionConflict')
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(await canvas.findByText('A Work Item changed while it was applied.')).toBeInTheDocument()
    await expect(canvas.getByTestId('bulk-unconfirmed-apply')).toBeInTheDocument()
  },
}

/** Closing asks before it drops an unconfirmed apply; declining keeps it. */
export const CloseAsksBeforeDroppingUnconfirmedApply: Story = {
  args: {
    confirmDiscardUnconfirmedApply: fn(() => false),
    keepUnconfirmedApply: true,
    onApply: fn(async () => {
      throw new Error('The connection was lost.')
    }),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(await canvas.findByTestId('bulk-unconfirmed-apply')).toBeInTheDocument()
    await userEvent.click(canvas.getByRole('button', { name: 'Close' }))
    expect(args.confirmDiscardUnconfirmedApply).toHaveBeenCalledTimes(1)
    await expect(canvas.getByTestId('bulk-unconfirmed-apply')).toBeInTheDocument()
  },
}

/** An apply the page refused before sending it leaves nothing to wait for. */
export const ApplyRefusedBeforeSending: Story = {
  args: {
    keepUnconfirmedApply: true,
    onApply: fn(async () => {
      throw new BulkOperationNotSentError('Review the change again here.')
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await reviewAndApply(canvas)
    await expect(await canvas.findByText('Review the change again here.')).toBeInTheDocument()
    await expect(canvas.queryByTestId('bulk-unconfirmed-apply')).not.toBeInTheDocument()
    await expect(canvas.getByRole('button', { name: 'Close' })).toBeEnabled()
  },
}
