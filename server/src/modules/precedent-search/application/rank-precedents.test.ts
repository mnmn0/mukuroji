import { PRECEDENT_MATCH_TEXT_MAX_LENGTH } from '@mukuroji/contracts'
import { expect, test } from 'bun:test'
import { rankPrecedents, type PrecedentCandidate } from './rank-precedents'

/**
 * Builds a closed Project with the given fields.
 *
 * @param overrides - Fields to set.
 * @returns The candidate.
 */
function candidate(overrides: Partial<PrecedentCandidate> & Pick<PrecedentCandidate, 'projectId' | 'name'>): PrecedentCandidate {
  return { teamId: 'core', tags: [], ...overrides }
}

test('ranks a name or tag match above a Work Item title match, and ties by the latest planned end', () => {
  const ranked = rankPrecedents([
    candidate({
      projectId: 'by-work-item',
      name: 'Billing',
      plannedEndDate: '2026-01-01',
      workItems: [
        { id: 'w1', title: 'Migrate invoices', statusCategory: 'completed' },
        { id: 'w2', title: 'Migrate receipts', statusCategory: 'started' },
      ],
    }),
    candidate({ projectId: 'by-tag-old', name: 'Payments', tags: ['migrate'], plannedEndDate: '2024-01-01' }),
    candidate({ projectId: 'by-tag-new', name: 'Ledger', tags: ['Migrate'], plannedEndDate: '2025-01-01' }),
    candidate({ projectId: 'unrelated', name: 'Hiring' }),
  ], ['migrate'])

  expect(ranked.map((precedent) => precedent.projectId)).toEqual(['by-tag-new', 'by-tag-old', 'by-work-item'])
  const byWorkItem = ranked[2]
  expect(byWorkItem?.matchedWorkItems).toEqual([
    { workItemId: 'w1', title: 'Migrate invoices', href: '/projects/by-work-item/plan?teamId=core&issueId=w1' },
  ])
  expect(byWorkItem?.matches).toEqual([{ field: 'work-item', term: 'migrate', text: 'Migrate invoices' }])
  expect(byWorkItem?.records).toEqual({
    retrospective: 'unconfirmed',
    lessonCount: 0,
    workItemCount: 2,
    completedWorkItemCount: 1,
    actualDatesCount: 0,
  })
})

test('adds up distinct terms, reads the retrospective, and omits Work Item counts that were not read', () => {
  const [precedent] = rankPrecedents([
    candidate({
      projectId: 'p',
      name: 'Design system',
      retrospective: {
        teamId: 'core',
        projectId: 'p',
        status: 'draft',
        summary: 'Rolled out new tokens.',
        lessons: [{ kind: 'change', text: 'Freeze tokens early', evidence: [] }],
        unfinishedWorkItems: [],
        revision: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }),
  ], ['design', 'tokens'])

  expect(precedent?.matches.map((match) => [match.field, match.term])).toEqual([['name', 'design'], ['summary', 'tokens']])
  expect(precedent?.records).toEqual({ retrospective: 'unconfirmed', lessonCount: 1 })
})

test('cuts long text around the term', () => {
  const long = `${'a'.repeat(300)} target ${'b'.repeat(300)}`
  const [precedent] = rankPrecedents([candidate({ projectId: 'p', name: 'P', description: long })], ['target'])
  const text = precedent?.matches[0]?.text ?? ''
  expect(text).toContain('target')
  expect(text.length).toBeLessThanOrEqual(PRECEDENT_MATCH_TEXT_MAX_LENGTH)
  expect(text.startsWith('…')).toBe(true)
  expect(text.endsWith('…')).toBe(true)
})

test('keeps the term in the excerpt when whitespace or full-width letters shift its position', () => {
  const spaced = `${'a'.repeat(300)}${' '.repeat(500)}target${'b'.repeat(400)}`
  const [bySpaces] = rankPrecedents([candidate({ projectId: 'p', name: 'P', description: spaced })], ['target'])
  expect(bySpaces?.matches[0]?.text).toContain('target')
  const wide = `${'ａ'.repeat(300)} ｔａｒｇｅｔ ${'b'.repeat(300)}`
  const [byWidth] = rankPrecedents([candidate({ projectId: 'p', name: 'P', description: wide })], ['target'])
  expect(byWidth?.matches[0]?.text).toContain('target')
})

test('returns nothing without terms', () => {
  expect(rankPrecedents([candidate({ projectId: 'p', name: 'P' })], [])).toEqual([])
})

test('finds a Project by its name in another language and shows the name of the results', () => {
  const ranked = rankPrecedents([
    candidate({ projectId: 'billing', name: '請求基盤', otherNames: ['Billing migration'] }),
  ], ['billing'])
  expect(ranked.map((precedent) => [precedent.projectId, precedent.name])).toEqual([['billing', '請求基盤']])
  expect(ranked[0]?.matches.map((match) => [match.field, match.text])).toEqual([['name', 'Billing migration']])
})
