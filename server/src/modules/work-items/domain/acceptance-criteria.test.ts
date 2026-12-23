import { describe, expect, test } from 'bun:test'
import { hasWorkItemAcceptanceCriteria } from '@mukuroji/contracts'
import {
  WorkItemAcceptanceCriteriaError,
  applyAcceptanceCriteriaMarks,
  changesOnlyCriterionSatisfaction,
  normalizeAcceptanceCriteria,
} from './acceptance-criteria'

const existing = [
  { id: 'a'.repeat(32), text: 'Tests pass', satisfied: false },
  { id: 'b'.repeat(32), text: 'Docs updated', satisfied: true },
]

describe('acceptance criteria', () => {
  test('keeps existing IDs, assigns new ones, and trims text', () => {
    let next = 0
    const normalized = normalizeAcceptanceCriteria(
      [{ id: existing[1]?.id, text: 'Docs updated', satisfied: false }, { text: '  Deployed  ', satisfied: true }],
      { existing, createCriterionId: () => `${next++}`.padStart(32, 'f'), marker: 'person' },
    )
    expect(normalized).toEqual([
      { id: 'b'.repeat(32), text: 'Docs updated', satisfied: false },
      { id: `${'f'.repeat(31)}0`, text: 'Deployed', satisfied: true, satisfiedBy: 'person' },
    ])
    expect(() => normalizeAcceptanceCriteria([{ id: 'c'.repeat(32), text: 'Invented' }], { existing, createCriterionId: () => 'x', marker: 'person' }))
      .toThrow(WorkItemAcceptanceCriteriaError)
  })

  test('applies marks to the stored list and rejects marks that name no single criterion', () => {
    expect(applyAcceptanceCriteriaMarks([{ id: 'a'.repeat(32), satisfied: true }], existing, 'agent')).toEqual([
      { ...existing[0], satisfied: true, satisfiedBy: 'agent' }, existing[1],
    ])
    for (const marks of [
      [],
      [{ id: 'c'.repeat(32), satisfied: true }],
      [{ id: 'a'.repeat(32), satisfied: true }, { id: 'a'.repeat(32), satisfied: false }],
      [{ id: 'a'.repeat(32), satisfied: 'yes' }],
      [{ id: 'a'.repeat(32), satisfied: true, text: 'Reworded' }],
      'a',
    ]) {
      expect(() => applyAcceptanceCriteriaMarks(marks, existing, 'agent')).toThrow(WorkItemAcceptanceCriteriaError)
    }
  })

  test('records who marked a criterion met, keeps it while the criterion stays met, and drops it when unmet', () => {
    const byAgent = [
      { id: 'a'.repeat(32), text: 'Tests pass', satisfied: true, satisfiedBy: 'agent' as const },
      { id: 'b'.repeat(32), text: 'Docs updated', satisfied: true, satisfiedBy: 'agent' as const },
    ]
    const context = { existing: byAgent, createCriterionId: () => 'f'.repeat(32), marker: 'person' as const }
    // A person saving the list again does not take over the agent's marks.
    expect(normalizeAcceptanceCriteria(byAgent.map(({ id, text }) => ({ id, text, satisfied: true })), context))
      .toEqual(byAgent)
    // A changed text is a new requirement, so an agent rewriting a person's confirmed criterion marks it itself.
    const byPerson = byAgent.map((criterion) => ({ ...criterion, satisfiedBy: 'person' as const }))
    expect(normalizeAcceptanceCriteria(
      [{ id: 'a'.repeat(32), text: 'Tests pass on CI', satisfied: true }, { id: 'b'.repeat(32), text: '  Docs updated ', satisfied: true }],
      { ...context, existing: byPerson, marker: 'agent' },
    )).toEqual([
      { id: 'a'.repeat(32), text: 'Tests pass on CI', satisfied: true, satisfiedBy: 'agent' },
      { id: 'b'.repeat(32), text: 'Docs updated', satisfied: true, satisfiedBy: 'person' },
    ])
    // `reconfirm` and an unmark record the person or drop the marker.
    expect(normalizeAcceptanceCriteria([
      { id: 'a'.repeat(32), text: 'Tests pass', satisfied: true, reconfirm: true },
      { id: 'b'.repeat(32), text: 'Docs updated', satisfied: false },
    ], context)).toEqual([
      { id: 'a'.repeat(32), text: 'Tests pass', satisfied: true, satisfiedBy: 'person' },
      { id: 'b'.repeat(32), text: 'Docs updated', satisfied: false },
    ])
    expect(() => normalizeAcceptanceCriteria([{ id: 'a'.repeat(32), text: 'Tests pass', satisfied: false, reconfirm: true }], context))
      .toThrow(WorkItemAcceptanceCriteriaError)
    expect(() => normalizeAcceptanceCriteria([{ id: 'a'.repeat(32), text: 'Tests pass', satisfied: true, satisfiedBy: 'person' }], context))
      .toThrow(WorkItemAcceptanceCriteriaError)
    // A mark that sets a met criterion met again records the caller.
    expect(applyAcceptanceCriteriaMarks([{ id: 'a'.repeat(32), satisfied: true }], byAgent, 'person')[0])
      .toEqual({ id: 'a'.repeat(32), text: 'Tests pass', satisfied: true, satisfiedBy: 'person' })
  })

  test('tells a satisfaction-only change from an edit of the list', () => {
    const marked = existing.map((criterion) => ({ ...criterion, satisfied: !criterion.satisfied }))
    expect(changesOnlyCriterionSatisfaction(marked, existing)).toBe(true)
    expect(changesOnlyCriterionSatisfaction([...existing].reverse(), existing)).toBe(false)
    expect(changesOnlyCriterionSatisfaction([existing[0] ?? existing[1]], existing)).toBe(false)
    expect(changesOnlyCriterionSatisfaction(existing.map((criterion) => ({ ...criterion, text: `${criterion.text}!` })), existing)).toBe(false)
  })

  test('counts canonical criteria first and otherwise a non-empty custom field value', () => {
    expect(hasWorkItemAcceptanceCriteria({ acceptanceCriteria: existing })).toBe(true)
    expect(hasWorkItemAcceptanceCriteria({ customFieldValues: { acceptance: 'Ship it' } })).toBe(false)
    expect(hasWorkItemAcceptanceCriteria({ customFieldValues: { acceptance: 'Ship it' } }, 'acceptance')).toBe(true)
    expect(hasWorkItemAcceptanceCriteria({ customFieldValues: { acceptance: ['', 'Ship it'] } }, 'acceptance')).toBe(true)
    expect(hasWorkItemAcceptanceCriteria({ customFieldValues: { acceptance: '  ' } }, 'acceptance')).toBe(false)
    expect(hasWorkItemAcceptanceCriteria({ customFieldValues: { acceptance: 3 } }, 'acceptance')).toBe(false)
    expect(hasWorkItemAcceptanceCriteria({ customFieldValues: {} }, 'toString')).toBe(false)
  })
})
