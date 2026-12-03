import { expect, test } from 'bun:test'
import { PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX } from '../../application/project-decision-candidates'
import { addProjectDecisionCandidateDismissal } from './project-decision-candidate-dismissal-store'

test('drops dismissals before the window and the oldest beyond the limit', () => {
  const old = new Map([['old', '2026-10-01T00:00:00.000Z'], ['recent', '2026-11-20T00:00:00.000Z']])
  const next = addProjectDecisionCandidateDismissal(old, 'new', '2026-12-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z')
  expect([...next.keys()]).toEqual(['new', 'recent'])

  const full = new Map(Array.from({ length: PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX }, (_, index) =>
    [`id${index}`, new Date(Date.UTC(2026, 10, 10, 0, index)).toISOString()]))
  const capped = addProjectDecisionCandidateDismissal(full, 'latest', '2026-12-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z')
  expect(capped.size).toBe(PROJECT_DECISION_CANDIDATE_DISMISSALS_MAX)
  expect(capped.has('latest')).toBe(true)
  expect(capped.has('id0')).toBe(false)
})
