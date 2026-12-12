import { describe, expect, test } from 'bun:test'
import { readGoogleCalendarMemberCondition } from './google-calendar-member-condition'
import type { WorkspaceMember } from '../../modules/workspace-access'

const condition = { ConditionCheck: { TableName: 'access', Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#m' }, ConditionExpression: '#version = :version' } }
const until = Date.parse('2026-08-01T00:01:00.000Z')

/**
 * Builds a member store answering with one member.
 *
 * @param member - Fields of the member the store returns, or `undefined` for none.
 * @param withCondition - Whether the store builds transaction conditions.
 * @returns The store.
 */
function store(member: Pick<WorkspaceMember, 'status' | 'accessExpiresAt'> | undefined, withCondition = true) {
  const read = async (): Promise<WorkspaceMember | undefined> => member === undefined ? undefined : {
    id: 'm', memberKey: 'm', email: 'm@example.com', role: 'member', version: 1,
    createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z', ...member,
  }
  return {
    getMember: read,
    ...(withCondition ? { createActiveMemberConditionCheck: async () => member?.status === 'active' ? condition : undefined } : {}),
  }
}

describe('readGoogleCalendarMemberCondition', () => {
  test('returns the condition of an active member whose access outlasts the write', async () => {
    expect(await readGoogleCalendarMemberCondition(store({ status: 'active' }), 'workspace-1', 'm', until)).toEqual({ condition: { check: condition } })
    expect(await readGoogleCalendarMemberCondition(store({ status: 'active', accessExpiresAt: '2026-08-01T00:02:00.000Z' }), 'workspace-1', 'm', until)).toEqual({ condition: { check: condition } })
  })

  test('refuses a member whose access expires before the write could commit, though the condition alone would pass', async () => {
    expect(await readGoogleCalendarMemberCondition(store({ status: 'active', accessExpiresAt: '2026-08-01T00:00:30.000Z' }), 'workspace-1', 'm', until)).toBeUndefined()
    expect(await readGoogleCalendarMemberCondition(store({ status: 'active', accessExpiresAt: 'not-a-date' }), 'workspace-1', 'm', until)).toBeUndefined()
  })

  test('refuses an inactive or missing member, and checks by a read where the store builds no condition', async () => {
    expect(await readGoogleCalendarMemberCondition(store({ status: 'deactivated' }), 'workspace-1', 'm', until)).toBeUndefined()
    expect(await readGoogleCalendarMemberCondition(store(undefined), 'workspace-1', 'm', until)).toBeUndefined()
    expect(await readGoogleCalendarMemberCondition(store({ status: 'active' }, false), 'workspace-1', 'm', until)).toEqual({})
  })
})
