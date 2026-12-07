import { describe, expect, test } from 'bun:test'
import type { PublishPlanningUpdateInput } from '@mukuroji/contracts'
import { selectPublishPlanningUpdateInput } from '../src/planning/mutations/usePublishPlanningUpdate'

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
