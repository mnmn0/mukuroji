import { describe, expect, test } from 'bun:test'
import {
  createTeamWorkItemHierarchiesKey,
  isTeamWorkItemHierarchiesKeyFor,
} from '../src/work-items/queries/useTeamWorkItemHierarchies'

describe('isTeamWorkItemHierarchiesKeyFor', () => {
  test('matches every hierarchy read with the token that includes the Team', () => {
    expect(isTeamWorkItemHierarchiesKeyFor(createTeamWorkItemHierarchiesKey('token', ['core-team']), 'token', 'core-team')).toBe(true)
    expect(isTeamWorkItemHierarchiesKeyFor(createTeamWorkItemHierarchiesKey('token', ['design-team', 'core-team']), 'token', 'core-team')).toBe(true)
  })

  test('leaves out other Teams, other tokens, and other entries', () => {
    expect(isTeamWorkItemHierarchiesKeyFor(createTeamWorkItemHierarchiesKey('token', ['design-team']), 'token', 'core-team')).toBe(false)
    expect(isTeamWorkItemHierarchiesKeyFor(createTeamWorkItemHierarchiesKey('other', ['core-team']), 'token', 'core-team')).toBe(false)
    expect(isTeamWorkItemHierarchiesKeyFor(['team-issues', 'token', 'core-team'], 'token', 'core-team')).toBe(false)
    expect(isTeamWorkItemHierarchiesKeyFor('team-work-item-hierarchies', 'token', 'core-team')).toBe(false)
  })
})
