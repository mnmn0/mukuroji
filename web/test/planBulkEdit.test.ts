import { describe, expect, test } from 'bun:test'
import { AUTOMATION_SCHEMA_VERSION, type BulkOperation, type BulkOperationPreview, type BulkOperationRequest } from '@mukuroji/contracts'
import { planRowFixtures } from '../src/features/plan/fixtures'
import { createPlanBulkHandlers } from '../src/features/plan/mutations/usePlanBulkEdit'
import { TeamIssuesApiError } from '../src/issues/api/errors'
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
function createHandlers() {
  return createPlanBulkHandlers({
    accessToken: undefined,
    guardEnterpriseSession: (pending) => pending,
    refresh: async () => undefined,
    rows: [],
    scopeKey: 'team:core-team',
    t: createTranslator('en'),
  }, createMutationRequestRunner())
}

describe('createPlanBulkHandlers', () => {
  test('holds a new preview or apply to the lines on the plan', async () => {
    const handlers = createHandlers()
    await expect(handlers.preview(request)).rejects.toBeInstanceOf(TeamIssuesApiError)
    await expect(handlers.apply(request, preview)).rejects.toBeInstanceOf(TeamIssuesApiError)
  })

  test('lets resume, retry, and undo reach the server after their Work Items left the plan', async () => {
    const handlers = createHandlers()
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
    // Each fails only on the missing session, past the plan's own check.
    for (const pending of [
      handlers.apply(request, preview, operation),
      handlers.retry('bulk-operation-1', operation),
      handlers.undo('bulk-operation-1', operation),
    ]) {
      const error = await pending.then(() => undefined, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(TeamIssuesApiError)
    }
  })

  test('sends an apply again after its lines left the plan, when the first answer never came', async () => {
    const shownRow = planRowFixtures[0]
    if (!shownRow) throw new Error('The plan fixtures have no line.')
    const sentRequest: BulkOperationRequest = {
      ...request,
      items: [{ teamId: shownRow.workItem.teamId, workItemId: shownRow.workItem.id, expectedRevision: shownRow.workItem.revision }],
    }
    const sentApplies = new Map<string, string>()
    const options = {
      accessToken: undefined,
      guardEnterpriseSession: <Result>(pending: Promise<Result>) => pending,
      refresh: async () => undefined,
      scopeKey: 'team:core-team',
      t: createTranslator('en'),
    }
    const runner = createMutationRequestRunner()
    // The first send passes the plan's check and fails later, as a lost answer would.
    const first = await createPlanBulkHandlers({ ...options, rows: [shownRow] }, runner, sentApplies)
      .apply(sentRequest, preview)
      .then(() => undefined, (reason: unknown) => reason)
    expect(first).not.toBeInstanceOf(TeamIssuesApiError)

    // The plan is read again without the line, yet the same request may still be sent.
    const reloaded = createPlanBulkHandlers({ ...options, rows: [] }, runner, sentApplies)
    const again = await reloaded.apply(sentRequest, preview).then(() => undefined, (reason: unknown) => reason)
    expect(again).toBeInstanceOf(Error)
    expect(again).not.toBeInstanceOf(TeamIssuesApiError)
    // Another request for a line off the plan is still held back.
    await expect(reloaded.apply({ ...sentRequest, action: { type: 'archive', archived: false } }, preview)).rejects.toBeInstanceOf(TeamIssuesApiError)
    // From any other scope the same request is refused, even where its lines are shown, as its first
    // send may never have arrived and would then make a change that scope does not offer.
    const elsewhere = createPlanBulkHandlers({ ...options, rows: [], scopeKey: 'mine' }, runner, sentApplies)
    await expect(elsewhere.apply(sentRequest, preview)).rejects.toBeInstanceOf(TeamIssuesApiError)
    const elsewhereShown = createPlanBulkHandlers({ ...options, rows: [shownRow], scopeKey: 'project:core-team:refero' }, runner, sentApplies)
    await expect(elsewhereShown.apply(sentRequest, preview)).rejects.toBeInstanceOf(TeamIssuesApiError)
    // A refused send from another scope does not make that scope the one it was sent from.
    expect(sentApplies.get(`${preview.operationToken}\u0000${JSON.stringify(sentRequest)}`)).toBe('team:core-team')
  })
})
