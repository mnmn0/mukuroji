import { describe, expect, test } from 'bun:test'
import type { PublishPlanningUpdateInput } from '@mukuroji/contracts'
import { PlanningApiError } from '../src/planning/api/errors'
import { isPublishRejected, refreshAfterPublish, selectCurrentSessionPublishError, selectPublishPlanningUpdateInput } from '../src/planning/mutations/usePublishPlanningUpdate'

/**
 * Builds a complete publish body for the tests.
 *
 * @param id - Update ID.
 * @returns The body.
 */
function createInput(id: string): PublishPlanningUpdateInput {
  return {
    target: { type: 'project', teamId: 'core-team', projectId: 'refero' },
    id,
    health: 'on-track',
    risk: 'none',
    summary: 'Progress',
    riskSummary: '',
    decisionSummary: '',
    helpNeeded: '',
    nextAction: '',
    evidence: [],
    expectedRevision: 3,
  }
}

describe('selectPublishPlanningUpdateInput', () => {
  const previous = { scope: 'scope-a', draftJson: '{"summary":"Progress"}', input: createInput('planning-update-first') }

  test('reuses the unanswered attempt for the same draft and target, so the server can replay it', () => {
    expect(selectPublishPlanningUpdateInput(previous, 'scope-a', previous.draftJson, () => createInput('new')).id)
      .toBe('planning-update-first')
  })

  test('starts a new update when the draft or the target changed, or nothing is pending', () => {
    expect(selectPublishPlanningUpdateInput(previous, 'scope-a', '{"summary":"Edited"}', () => createInput('new')).id).toBe('new')
    expect(selectPublishPlanningUpdateInput(previous, 'scope-b', previous.draftJson, () => createInput('new')).id).toBe('new')
    expect(selectPublishPlanningUpdateInput(undefined, 'scope-a', previous.draftJson, () => createInput('new')).id).toBe('new')
  })
})

describe('selectCurrentSessionPublishError', () => {
  /**
   * Tells whether two tokens are both set and equal.
   *
   * @param left - One access token.
   * @param right - The other access token.
   * @returns Whether both are set and equal.
   */
  const sameToken = (left: string | undefined, right: string | undefined) => left !== undefined && left === right

  test('passes a failure of the signed-in session on, so an expired session can redirect', () => {
    const error = new Error('unauthorized')
    expect(selectCurrentSessionPublishError(error, 'token-a', 'token-a', sameToken)).toBe(error)
  })

  test('drops a late failure sent with a replaced session, so the new session stays signed in', () => {
    expect(selectCurrentSessionPublishError(new Error('unauthorized'), 'token-a', 'token-b', sameToken)).toBeUndefined()
    expect(selectCurrentSessionPublishError(new Error('unauthorized'), 'token-a', undefined, sameToken)).toBeUndefined()
    expect(selectCurrentSessionPublishError(undefined, 'token-a', 'token-a', sameToken)).toBeUndefined()
  })
})

describe('refreshAfterPublish', () => {
  test('resolves when the read after a saved publish fails, so the saved update is not reported as failed', async () => {
    let reads = 0
    await refreshAfterPublish(async () => {
      reads += 1
      throw new Error('snapshot unavailable')
    })
    expect(reads).toBe(1)
  })
})

describe('isPublishRejected', () => {
  test('forgets the request only when the server said it did not save the update', () => {
    expect(isPublishRejected(new PlanningApiError(409, 'conflict', 'PlanningRevisionConflict'))).toBe(true)
    expect(isPublishRejected(new PlanningApiError(403, 'forbidden'))).toBe(true)
  })

  test('keeps the request while the outcome is unknown, so a retry replays the first result', () => {
    expect(isPublishRejected(new PlanningApiError(409, 'in progress', 'PlanningUpdatePublishIdempotencyInProgress'))).toBe(false)
    expect(isPublishRejected(new PlanningApiError(503, 'unavailable'))).toBe(false)
    expect(isPublishRejected(new PlanningApiError(409, 'unreadable conflict'))).toBe(false)
    expect(isPublishRejected(new PlanningApiError(201, 'unreadable', 'InvalidPlanningUpdateResponse'))).toBe(false)
    expect(isPublishRejected(new TypeError('Failed to fetch'))).toBe(false)
  })

  test('keeps a retried request on an access answer, which the server gives before it replays', () => {
    expect(isPublishRejected(new PlanningApiError(403, 'forbidden'), true)).toBe(false)
    expect(isPublishRejected(new PlanningApiError(401, 'unauthorized'), true)).toBe(false)
    expect(isPublishRejected(new PlanningApiError(404, 'not found'), true)).toBe(false)
    expect(isPublishRejected(new PlanningApiError(409, 'conflict', 'PlanningRevisionConflict'), true)).toBe(true)
  })
})
