import { describe, expect, test } from 'bun:test'
import { AUTOMATION_SCHEMA_VERSION, type BulkOperation, type BulkOperationPreview, type BulkOperationRequest } from '@mukuroji/contracts'
import { planRowFixtures } from '../src/features/plan/fixtures'
import { createPlanBulkHandlers, createPlanBulkRequestViews } from '../src/features/plan/mutations/usePlanBulkEdit'
import { BulkOperationNotSentError } from '../src/bulk-operations/api/errors'
import { createMutationRequestRunner } from '../src/shared/api/mutationHeaders'
import { createTranslator } from '../src/shared/i18n/i18n'

const request: BulkOperationRequest = {
  action: { type: 'archive', archived: true },
  items: [{ teamId: 'core-team', workItemId: 'gone', expectedRevision: 1 }],
  workspaceId: 'workspace-demo',
}
const preview: BulkOperationPreview = {
  action: request.action,
  canApply: true,
  items: [],
  operationToken: 'preview-1',
}

/**
 * Creates handlers for a plan that no longer shows the request's Work Item, with no session, so
 * any request that passes the plan's own check fails on the missing token instead.
 *
 * @returns The plan's bulk handlers.
 */
function createHandlers(views = createPlanBulkRequestViews()) {
  return createPlanBulkHandlers({
    accessToken: undefined,
    guardEnterpriseSession: (pending) => pending,
    refresh: async () => undefined,
    rows: [],
    viewKey: 'team:core-team',
    t: createTranslator('en'),
  }, createMutationRequestRunner(), views)
}

describe('createPlanBulkHandlers', () => {
  test('holds a new preview or apply to the lines on the plan', async () => {
    const handlers = createHandlers()
    await expect(handlers.preview(request)).rejects.toBeInstanceOf(BulkOperationNotSentError)
    await expect(handlers.apply(request, preview)).rejects.toBeInstanceOf(BulkOperationNotSentError)
  })

  test('lets resume, retry, and undo reach the server after their Work Items left the plan', async () => {
    const views = createPlanBulkRequestViews()
    const handlers = createHandlers(views)
    const operation: BulkOperation = {
      action: request.action,
      actorMemberKey: 'demo@example.com',
      createdAt: '2026-12-03T01:00:00.000Z',
      id: 'bulk-operation-1',
      items: [{ teamId: 'core-team', workItemId: 'gone', expectedRevision: 1, retryable: true, status: 'failed', undoable: false }],
      revision: 1,
      schemaVersion: AUTOMATION_SCHEMA_VERSION,
      status: 'running',
      updatedAt: '2026-12-03T01:00:01.000Z',
      workspaceId: 'workspace-demo',
    }
    // A resume for an operation that did not answer this request is held to the checks of a first send.
    await expect(handlers.apply(request, preview, operation)).rejects.toBeInstanceOf(BulkOperationNotSentError)
    views.operations.set(`${preview.operationToken}\u0000${JSON.stringify(request)}`, operation.id)
    // Each fails only on the missing session, past the plan's own check.
    for (const pending of [
      handlers.apply(request, preview, operation),
      handlers.retry('bulk-operation-1', operation),
      handlers.undo('bulk-operation-1', operation),
    ]) {
      const error = await pending.then(() => undefined, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(BulkOperationNotSentError)
    }
  })

  test('sends an apply again after its lines left the plan, when the first answer never came', async () => {
    const shownRow = planRowFixtures[0]
    if (!shownRow) throw new Error('The plan fixtures have no line.')
    const sentRequest: BulkOperationRequest = {
      ...request,
      items: [{ teamId: shownRow.workItem.teamId, workItemId: shownRow.workItem.id, expectedRevision: shownRow.workItem.revision }],
    }
    const requestKey = `${preview.operationToken}\u0000${JSON.stringify(sentRequest)}`
    const views = createPlanBulkRequestViews()
    const options = {
      accessToken: undefined,
      guardEnterpriseSession: <Result>(pending: Promise<Result>) => pending,
      refresh: async () => undefined,
      viewKey: 'team:core-team',
      t: createTranslator('en'),
    }
    const runner = createMutationRequestRunner()
    /**
     * Sends the request and returns what it failed with.
     *
     * @param handlers - Handlers of the plan as shown.
     * @returns The rejection reason.
     */
    const send = (handlers: ReturnType<typeof createPlanBulkHandlers>) =>
      handlers.apply(sentRequest, preview).then(() => undefined, (reason: unknown) => reason)

    // A request never previewed in the view shown is not sent, even for lines shown there.
    expect(await send(createPlanBulkHandlers({ ...options, rows: [shownRow] }, runner, views))).toBeInstanceOf(BulkOperationNotSentError)
    // Once previewed there, the first send passes the plan's check and fails later, as a lost answer would.
    views.previewed.set(requestKey, 'team:core-team')
    const first = await send(createPlanBulkHandlers({ ...options, rows: [shownRow] }, runner, views))
    expect(first).not.toBeInstanceOf(BulkOperationNotSentError)

    // The plan is read again without the line, yet the same request may still be sent from that view.
    const reloaded = createPlanBulkHandlers({ ...options, rows: [] }, runner, views)
    const again = await send(reloaded)
    expect(again).toBeInstanceOf(Error)
    expect(again).not.toBeInstanceOf(BulkOperationNotSentError)
    // Another request for a line off the plan is still held back.
    await expect(reloaded.apply({ ...sentRequest, action: { type: 'archive', archived: false } }, preview)).rejects.toBeInstanceOf(BulkOperationNotSentError)
    // From another view, such as the same scope without completed lines, it is refused, even where
    // its lines are shown, as its first send may never have arrived.
    expect(await send(createPlanBulkHandlers({ ...options, rows: [], viewKey: 'team:core-team:open' }, runner, views))).toBeInstanceOf(BulkOperationNotSentError)
    expect(await send(createPlanBulkHandlers({ ...options, rows: [shownRow], viewKey: 'project:core-team:refero' }, runner, views))).toBeInstanceOf(BulkOperationNotSentError)
    expect(views.sent.get(requestKey)).toEqual(new Set(['team:core-team']))

    // Previewed again in a view that shows its lines, the same request may be sent there too,
    // and from the first view still.
    views.previewed.set(requestKey, 'project:core-team:refero')
    const reviewed = await send(createPlanBulkHandlers({ ...options, rows: [shownRow], viewKey: 'project:core-team:refero' }, runner, views))
    expect(reviewed).not.toBeInstanceOf(BulkOperationNotSentError)
    expect(views.sent.get(requestKey)).toEqual(new Set(['team:core-team', 'project:core-team:refero']))
    expect(await send(reloaded)).not.toBeInstanceOf(BulkOperationNotSentError)
  })
})
