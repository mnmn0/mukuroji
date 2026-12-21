import { describe, expect, test } from 'bun:test'
import { AUTOMATION_SCHEMA_VERSION, type BulkOperation, type BulkOperationPreview, type BulkOperationRequest } from '@mukuroji/contracts'
import { agentSettingsConfigurationFixture } from '../src/features/agent-settings/fixtures'
import { planRowFixtures } from '../src/features/plan/fixtures'
import { createPlanBulkHandlers, createPlanBulkRequestViews } from '../src/features/plan/mutations/usePlanBulkEdit'
import { BulkOperationNotSentError } from '../src/bulk-operations/api/errors'
import { createMutationRequestRunner } from '../src/shared/api/mutationHeaders'
import { createTranslator } from '../src/shared/i18n/i18n'

const translate = createTranslator('en')
/** What a request that passed the plan's own check fails with, as the tests have no session. */
const missingSession = translate('bulk.error')

/**
 * Tells whether a request was held back by the plan's own check rather than by the missing session.
 *
 * @param error - What the request failed with.
 * @returns Whether the plan refused it before sending.
 */
function heldByPlan(error: unknown): boolean {
  return error instanceof BulkOperationNotSentError && error.message !== missingSession
}

/**
 * Tells whether a request passed the plan's own check and failed only on the missing session.
 *
 * @param error - What the request failed with.
 * @returns Whether only the session stopped it.
 */
function passedPlan(error: unknown): boolean {
  return error instanceof Error && error.message === missingSession
}

/**
 * Returns what a pending request failed with.
 *
 * @param pending - Request in flight.
 * @returns The rejection reason, or `undefined` when it succeeded.
 */
function failure(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(() => undefined, (reason: unknown) => reason)
}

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
    scopeKey: 'team:core-team',
    t: createTranslator('en'),
  }, createMutationRequestRunner(), views)
}

describe('createPlanBulkHandlers', () => {
  test('holds a new preview or apply to the lines on the plan', async () => {
    const handlers = createHandlers()
    expect(heldByPlan(await failure(handlers.preview(request)))).toBe(true)
    expect(heldByPlan(await failure(handlers.apply(request, preview)))).toBe(true)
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
    expect(heldByPlan(await failure(handlers.apply(request, preview, operation)))).toBe(true)
    views.operations.set(`${preview.operationToken}\u0000${JSON.stringify(request)}`, operation.id)
    // Each fails only on the missing session, past the plan's own check.
    for (const pending of [
      handlers.apply(request, preview, operation),
      handlers.retry('bulk-operation-1', operation),
      handlers.undo('bulk-operation-1', operation),
    ]) {
      expect(passedPlan(await failure(pending))).toBe(true)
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
    // Each send leaves and its answer is lost, so the plan counts it as sent.
    const lostAnswer = 'The answer was lost.'
    const options = {
      accessToken: 'access-token',
      guardEnterpriseSession: <Result>(pending: Promise<Result>): Promise<Result> => {
        pending.catch(() => undefined)
        return Promise.reject(new Error(lostAnswer))
      },
      refresh: async () => undefined,
      viewKey: 'team:core-team\u0000open',
      scopeKey: 'team:core-team',
      t: createTranslator('en'),
    }
    const runner = createMutationRequestRunner()
    /**
     * Tells whether a request passed the plan's own check and left, losing only its answer.
     *
     * @param error - What the request failed with.
     * @returns Whether it was sent.
     */
    const sentOut = (error: unknown) => error instanceof Error && !(error instanceof BulkOperationNotSentError) && error.message === lostAnswer
    /**
     * Sends the request and returns what it failed with.
     *
     * @param handlers - Handlers of the plan as shown.
     * @returns The rejection reason.
     */
    const send = (handlers: ReturnType<typeof createPlanBulkHandlers>) =>
      failure(handlers.apply(sentRequest, preview))

    // A request never previewed in the view shown is not sent, even for lines shown there.
    expect(heldByPlan(await send(createPlanBulkHandlers({ ...options, rows: [shownRow] }, runner, views)))).toBe(true)
    // Once previewed there, the first send passes the plan's check and fails later, as a lost answer would.
    views.previewed.set(requestKey, 'team:core-team\u0000open')
    const first = await send(createPlanBulkHandlers({ ...options, rows: [shownRow] }, runner, views))
    expect(sentOut(first)).toBe(true)

    // The plan is read again without the line, yet the same request may still be sent from that view.
    const reloaded = createPlanBulkHandlers({ ...options, rows: [] }, runner, views)
    const again = await send(reloaded)
    expect(sentOut(again)).toBe(true)
    // Another request for a line off the plan is still held back.
    expect(heldByPlan(await failure(reloaded.apply({ ...sentRequest, action: { type: 'archive', archived: false } }, preview)))).toBe(true)
    // From another view of the same scope, such as one whose filters a shared view's update
    // changed, it may be sent again too, as it was already sent in that scope.
    expect(sentOut(await send(createPlanBulkHandlers({ ...options, rows: [], viewKey: 'team:core-team\u0000all' }, runner, views)))).toBe(true)
    // From another scope it is refused, even where its lines are shown, as its first send may never
    // have arrived and would then write from a scope it was never reviewed in.
    const otherScope = { ...options, rows: [shownRow], viewKey: 'project:core-team:refero\u0000open', scopeKey: 'project:core-team:refero' }
    expect(heldByPlan(await send(createPlanBulkHandlers(otherScope, runner, views)))).toBe(true)
    // A request not yet sent is still held to the view it was previewed in, even in the same scope.
    const unsent: BulkOperationRequest = { ...sentRequest, action: { type: 'archive', archived: false } }
    const unsentKey = `${preview.operationToken}\u0000${JSON.stringify(unsent)}`
    views.previewed.set(unsentKey, 'team:core-team\u0000open')
    expect(heldByPlan(await failure(createPlanBulkHandlers({ ...options, rows: [shownRow], viewKey: 'team:core-team\u0000all' }, runner, views).apply(unsent, preview)))).toBe(true)
    expect(views.sent.get(requestKey)).toEqual(new Set(['team:core-team']))

    // Previewed again in another scope that shows its lines, the same request may be sent there
    // too, and from the first scope still.
    views.previewed.set(requestKey, 'project:core-team:refero\u0000open')
    const reviewed = await send(createPlanBulkHandlers(otherScope, runner, views))
    expect(sentOut(reviewed)).toBe(true)
    expect(views.sent.get(requestKey)).toEqual(new Set(['team:core-team', 'project:core-team:refero']))
    expect(sentOut(await send(reloaded))).toBe(true)
  })

  test('asks, as the Team list does, before a status change completes parents with open children', async () => {
    const shownRow = planRowFixtures.find((row) => row.workItem.statusCategory !== 'completed')
    if (!shownRow) throw new Error('The plan fixtures have no open line.')
    /**
     * Builds a status change to the given status for the shown line, previewed in the view shown.
     *
     * @param workflowStatusId - Status to move to.
     * @returns The request and the views it was previewed in.
     */
    const statusChange = (workflowStatusId: string) => {
      const changeRequest: BulkOperationRequest = {
        action: { type: 'edit', patch: { workflowStatusId } },
        items: [{ teamId: shownRow.workItem.teamId, workItemId: shownRow.workItem.id, expectedRevision: shownRow.workItem.revision }],
        workspaceId: 'workspace-demo',
      }
      const views = createPlanBulkRequestViews()
      views.previewed.set(`${preview.operationToken}\u0000${JSON.stringify(changeRequest)}`, 'team:core-team')
      return { changeRequest, views }
    }
    const asked: Array<number | null> = []
    const loaded: string[] = []
    /**
     * Creates handlers that ask through the test instead of a browser dialog.
     *
     * @param views - Views the request was previewed in.
     * @param viewKey - View the handlers are created in.
     * @returns The plan's bulk handlers.
     */
    const createAsking = (views: ReturnType<typeof createPlanBulkRequestViews>, viewKey = 'team:core-team') => createPlanBulkHandlers({
      accessToken: 'access-token',
      guardEnterpriseSession: (pending) => pending,
      parentCompletion: {
        confirm: (openChildCount) => {
          asked.push(openChildCount)
          return false
        },
        countOpenChildren: async () => 2,
        loadConfiguration: async (teamId) => {
          loaded.push(teamId)
          return { ...agentSettingsConfigurationFixture, parentCompletionPolicy: 'warn' }
        },
      },
      refresh: async () => undefined,
      rows: [shownRow],
      t: translate,
      viewKey,
      scopeKey: 'team:core-team',
    }, createMutationRequestRunner(), views)

    const completing = statusChange('done')
    const declined = await failure(createAsking(completing.views).apply(completing.changeRequest, preview))
    expect(declined).toBeInstanceOf(BulkOperationNotSentError)
    expect(declined).toHaveProperty('message', translate('bulk.apply.cancelled'))
    expect(asked).toEqual([2])
    expect(loaded).toEqual([shownRow.workItem.teamId])
    // The declined request never left, so it is not counted as sent: from another view of the same
    // scope it is still held to the view it was previewed in.
    expect(completing.views.sent.size).toBe(0)
    const otherView = await failure(createAsking(completing.views, 'team:core-team\u0000all').apply(completing.changeRequest, preview))
    expect(otherView).toHaveProperty('message', translate('plan.bulk.otherView'))
    expect(asked).toEqual([2])

    // Sent again once a filter hides the parent, its open children are still counted and asked about.
    /**
     * Creates handlers whose plan hides the request's line, for a request already sent in the scope.
     *
     * @param workflowStatusId - Status the request moves to.
     * @param countOpenChildren - Counts the hidden parent's open children.
     * @param accepted - Open children accepted when the request was let through before, if it was.
     * @returns The handlers and the request.
     */
    const createHidden = (workflowStatusId: string, countOpenChildren: () => Promise<number>, accepted?: number | null) => {
      const resent = statusChange(workflowStatusId)
      const resentKey = `${preview.operationToken}\u0000${JSON.stringify(resent.changeRequest)}`
      resent.views.sent.set(resentKey, new Set(['team:core-team']))
      if (accepted !== undefined) {
        resent.views.accepted.set(resentKey, new Map([[`${shownRow.workItem.teamId}\u0000${shownRow.workItem.id}`, accepted]]))
      }
      const handlers = createPlanBulkHandlers({
        accessToken: 'access-token',
        // The request is not really sent: the answer is treated as lost.
        guardEnterpriseSession: <Result>(pending: Promise<Result>): Promise<Result> => {
          pending.catch(() => undefined)
          return Promise.reject(new Error('The answer was lost.'))
        },
        parentCompletion: {
          confirm: (openChildCount) => {
            asked.push(openChildCount)
            return false
          },
          countOpenChildren,
          loadConfiguration: async () => ({ ...agentSettingsConfigurationFixture, parentCompletionPolicy: 'warn' }),
        },
        refresh: async () => undefined,
        rows: [],
        t: translate,
        viewKey: 'team:core-team\u0000all',
        scopeKey: 'team:core-team',
      }, createMutationRequestRunner(), resent.views)
      return { handlers, request: resent.changeRequest }
    }
    const completingHidden = createHidden('done', async () => 3)
    const hiddenDeclined = await failure(completingHidden.handlers.apply(completingHidden.request, preview))
    expect(hiddenDeclined).toHaveProperty('message', translate('bulk.apply.cancelled'))
    expect(asked).toEqual([2, 3])
    // A count that cannot be read still asks, without a count.
    const uncounted = createHidden('done', async () => {
      throw new Error('Unavailable')
    })
    expect(await failure(uncounted.handlers.apply(uncounted.request, preview))).toHaveProperty('message', translate('bulk.apply.cancelled'))
    expect(asked).toEqual([2, 3, null])
    // A status that completes in no workflow sends without asking.
    const started = createHidden('active', async () => 3)
    expect(await failure(started.handlers.apply(started.request, preview))).toHaveProperty('message', 'The answer was lost.')
    expect(asked).toEqual([2, 3, null])

    // Sent again after the person accepted its open children, it does not ask again for the same
    // children: the first send may be saved, and only the stored result is left to read.
    const acceptedBefore = createHidden('done', async () => 3, 3)
    expect(await failure(acceptedBefore.handlers.apply(acceptedBefore.request, preview))).toHaveProperty('message', 'The answer was lost.')
    expect(asked).toEqual([2, 3, null])
    // A count accepted as unknown does not ask again either.
    const acceptedUnknown = createHidden('done', async () => 5, null)
    expect(await failure(acceptedUnknown.handlers.apply(acceptedUnknown.request, preview))).toHaveProperty('message', 'The answer was lost.')
    expect(asked).toEqual([2, 3, null])
    // Children reopened since it was accepted ask again, and so does a count that cannot be read now.
    const reopened = createHidden('done', async () => 4, 3)
    expect(await failure(reopened.handlers.apply(reopened.request, preview))).toHaveProperty('message', translate('bulk.apply.cancelled'))
    expect(asked).toEqual([2, 3, null, 4])
    const unreadable = createHidden('done', async () => {
      throw new Error('Unavailable')
    }, 3)
    expect(await failure(unreadable.handlers.apply(unreadable.request, preview))).toHaveProperty('message', translate('bulk.apply.cancelled'))
    expect(asked).toEqual([2, 3, null, 4, null])
  })

  test('keeps the open children the person accepted, so the same request sent again does not ask again', async () => {
    const shownRow = planRowFixtures.find((row) => row.workItem.statusCategory !== 'completed')
    if (!shownRow) throw new Error('The plan fixtures have no open line.')
    const changeRequest: BulkOperationRequest = {
      action: { type: 'edit', patch: { workflowStatusId: 'done' } },
      items: [{ teamId: shownRow.workItem.teamId, workItemId: shownRow.workItem.id, expectedRevision: shownRow.workItem.revision }],
      workspaceId: 'workspace-demo',
    }
    const views = createPlanBulkRequestViews()
    views.previewed.set(`${preview.operationToken}\u0000${JSON.stringify(changeRequest)}`, 'team:core-team')
    const asked: Array<number | null> = []
    const handlers = createPlanBulkHandlers({
      accessToken: 'access-token',
      guardEnterpriseSession: <Result>(pending: Promise<Result>): Promise<Result> => {
        pending.catch(() => undefined)
        return Promise.reject(new Error('The answer was lost.'))
      },
      parentCompletion: {
        confirm: (openChildCount) => {
          asked.push(openChildCount)
          return true
        },
        countOpenChildren: async () => 2,
        loadConfiguration: async () => ({ ...agentSettingsConfigurationFixture, parentCompletionPolicy: 'warn' }),
      },
      refresh: async () => undefined,
      rows: [shownRow],
      t: translate,
      viewKey: 'team:core-team',
      scopeKey: 'team:core-team',
    }, createMutationRequestRunner(), views)

    expect(await failure(handlers.apply(changeRequest, preview))).toHaveProperty('message', 'The answer was lost.')
    expect(asked).toEqual([2])
    expect(await failure(handlers.apply(changeRequest, preview))).toHaveProperty('message', 'The answer was lost.')
    expect(asked).toEqual([2])

    // An unknown count the person accepted stays unknown, so a count still unreadable or now known
    // does not ask again.
    const unknownViews = createPlanBulkRequestViews()
    unknownViews.previewed.set(`${preview.operationToken}\u0000${JSON.stringify(changeRequest)}`, 'team:core-team')
    const counts: Array<() => Promise<number>> = [
      async () => {
        throw new Error('Unavailable')
      },
      async () => {
        throw new Error('Unavailable')
      },
      async () => 4,
    ]
    const unknownAsked: Array<number | null> = []
    const unknownHandlers = createPlanBulkHandlers({
      accessToken: 'access-token',
      guardEnterpriseSession: <Result>(pending: Promise<Result>): Promise<Result> => {
        pending.catch(() => undefined)
        return Promise.reject(new Error('The answer was lost.'))
      },
      parentCompletion: {
        confirm: (openChildCount) => {
          unknownAsked.push(openChildCount)
          return true
        },
        countOpenChildren: () => (counts.shift() ?? (async () => 0))(),
        loadConfiguration: async () => ({ ...agentSettingsConfigurationFixture, parentCompletionPolicy: 'warn' }),
      },
      refresh: async () => undefined,
      rows: [shownRow],
      t: translate,
      viewKey: 'team:core-team',
      scopeKey: 'team:core-team',
    }, createMutationRequestRunner(), unknownViews)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await failure(unknownHandlers.apply(changeRequest, preview))).toHaveProperty('message', 'The answer was lost.')
    }
    expect(unknownAsked).toEqual([null])

    // A resend that did not ask keeps the accepted counts: fewer open children, or a count that
    // cannot be read after one was accepted as unknown, does not lower them.
    const keptViews = createPlanBulkRequestViews()
    keptViews.previewed.set(`${preview.operationToken}\u0000${JSON.stringify(changeRequest)}`, 'team:core-team')
    const keptCounts: Array<() => Promise<number>> = [
      async () => 3,
      async () => 1,
      async () => 3,
    ]
    const keptAsked: Array<number | null> = []
    const keptHandlers = createPlanBulkHandlers({
      accessToken: 'access-token',
      guardEnterpriseSession: <Result>(pending: Promise<Result>): Promise<Result> => {
        pending.catch(() => undefined)
        return Promise.reject(new Error('The answer was lost.'))
      },
      parentCompletion: {
        confirm: (openChildCount) => {
          keptAsked.push(openChildCount)
          return true
        },
        countOpenChildren: () => (keptCounts.shift() ?? (async () => 0))(),
        loadConfiguration: async () => ({ ...agentSettingsConfigurationFixture, parentCompletionPolicy: 'warn' }),
      },
      refresh: async () => undefined,
      rows: [shownRow],
      t: translate,
      viewKey: 'team:core-team',
      scopeKey: 'team:core-team',
    }, createMutationRequestRunner(), keptViews)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await failure(keptHandlers.apply(changeRequest, preview))).toHaveProperty('message', 'The answer was lost.')
    }
    expect(keptAsked).toEqual([3])
    // After an unknown count was accepted, a known count and then another unreadable one do not ask.
    const unknownKeptKey = `${preview.operationToken}\u0000${JSON.stringify(changeRequest)}`
    expect(unknownViews.accepted.get(unknownKeptKey)?.get(`${shownRow.workItem.teamId}\u0000${shownRow.workItem.id}`)).toBeNull()
  })
})
