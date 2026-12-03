import { expect, test } from 'bun:test'
import {
  parseProjectRetrospective,
  parseProjectRetrospectiveInput,
  PROJECT_RETROSPECTIVE_LABEL_MAX_LENGTH,
  toProjectRetrospectiveLabel,
} from '../src/project-retrospective'

/** Valid input every test changes one field of. */
const input = {
  summary: ' Closed on time. ',
  lessons: [{ kind: 'change', text: ' Split earlier ', evidence: [{ kind: 'raid', id: 'r1' }] }],
  unfinishedWorkItems: [{ workItemId: 'w1', disposition: 'moved', destinationProjectId: 'p2' }],
  confirmed: true,
}

test('normalizes valid input', () => {
  expect(parseProjectRetrospectiveInput(input)).toEqual({
    ok: true,
    value: { ...input, summary: 'Closed on time.', lessons: [{ ...input.lessons[0], text: 'Split earlier' }] },
  })
})

test('refuses invalid input', () => {
  const invalid = [
    { ...input, confirmed: 'yes' },
    { ...input, lessons: [{ kind: 'maybe', text: 'x', evidence: [] }] },
    { ...input, lessons: [{ kind: 'keep', text: ' ', evidence: [] }] },
    { ...input, lessons: [{ kind: 'keep', text: 'x', evidence: [{ kind: 'raid', id: 'r1' }, { kind: 'raid', id: 'r1' }] }] },
    { ...input, lessons: [{ kind: 'keep', text: 'x', evidence: [{ kind: 'document', id: 'd1' }] }] },
    { ...input, unfinishedWorkItems: [{ workItemId: 'w1', disposition: 'moved' }] },
    { ...input, unfinishedWorkItems: [{ workItemId: 'w1', disposition: 'cancelled', destinationProjectId: 'p2' }] },
    { ...input, unfinishedWorkItems: [{ workItemId: 'w1', disposition: 'cancelled' }, { workItemId: 'w1', disposition: 'left-open' }] },
    { ...input, summary: 'x'.repeat(2_001) },
  ]
  for (const value of invalid) expect(parseProjectRetrospectiveInput(value).ok).toBe(false)
})

test('reads a stored retrospective and refuses a confirmed one without its confirmer', () => {
  const stored = {
    teamId: 't',
    projectId: 'p',
    status: 'confirmed',
    summary: 'Closed on time.',
    lessons: [{ kind: 'change', text: 'Split earlier', evidence: [{ kind: 'raid', id: 'r1', label: 'Late scope' }] }],
    unfinishedWorkItems: [{ workItemId: 'w1', disposition: 'left-open', title: 'Docs' }],
    confirmedAt: '2026-12-03T00:00:00.000Z',
    confirmedBy: { userId: 'u', displayName: 'U' },
    revision: 1,
    updatedAt: '2026-12-03T00:00:00.000Z',
  }
  expect(parseProjectRetrospective(stored)).toEqual(stored)
  expect(parseProjectRetrospective({ ...stored, confirmedBy: undefined })).toBeNull()
  expect(parseProjectRetrospective({ ...stored, status: 'draft' })).toBeNull()
})

test('turns any record title into a label that a stored row accepts', () => {
  const emoji = '😀'.repeat(200)
  const label = toProjectRetrospectiveLabel(emoji)
  expect(label.length).toBeLessThanOrEqual(PROJECT_RETROSPECTIVE_LABEL_MAX_LENGTH)
  expect(label).toBe('😀'.repeat(PROJECT_RETROSPECTIVE_LABEL_MAX_LENGTH / 2))
  expect(toProjectRetrospectiveLabel(' a\u0007b ')).toBe('a b')
  expect(toProjectRetrospectiveLabel('\u0007')).toBe('')
})
