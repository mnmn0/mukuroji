import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem } from '@mukuroji/contracts'
import { isPlanRowEditable, type PlanRow } from '../src/features/plan/model/planRows'
import { teamIssueFixtures } from '../src/issues/fixtures'

const [baseWorkItem] = teamIssueFixtures
if (!baseWorkItem) throw new Error('Team Work Item fixtures must not be empty.')
const base: CanonicalWorkItem = baseWorkItem

/**
 * Builds a plan line around a Work Item.
 *
 * @param workItem - Work Item of the line.
 * @returns The plan line.
 */
function line(workItem: CanonicalWorkItem): PlanRow {
  return { workItem, depth: 0, pendingChanges: [] }
}

describe('plan line access', () => {
  test('follows the edit right the Workspace list gives each Work Item', () => {
    expect(isPlanRowEditable(line(Object.assign({}, base, { viewerCanEdit: true })))).toBe(true)
    expect(isPlanRowEditable(line(Object.assign({}, base, { viewerCanEdit: false })))).toBe(false)
  })

  test('leaves a Work Item read without an edit right to its endpoint', () => {
    expect(isPlanRowEditable(line(base))).toBe(true)
    expect(isPlanRowEditable(line(Object.assign({}, base, { viewerCanEdit: 'no' })))).toBe(true)
  })
})
