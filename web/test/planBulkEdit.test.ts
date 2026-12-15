import { describe, expect, test } from 'bun:test'
import { AUTOMATION_SCHEMA_VERSION, type BulkOperation, type BulkOperationPreview, type BulkOperationRequest } from '@mukuroji/contracts'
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
})
