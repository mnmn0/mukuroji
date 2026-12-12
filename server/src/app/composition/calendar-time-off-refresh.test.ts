import { describe, expect, spyOn, test } from 'bun:test'
import { createCalendarTimeOffRefreshRun } from './calendar-time-off-refresh'

const config = {
  tenantId: '11111111-2222-3333-4444-555555555555',
  clientId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  clientSecret: 'secret-value',
  workspaceId: 'workspace-1',
}

describe('createCalendarTimeOffRefreshRun', () => {
  test('reads the active members of the registered Workspace', async () => {
    const calls: unknown[] = []
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => undefined },
      listMembers: async (workspaceId) => {
        calls.push(workspaceId)
        return [
          { memberKey: 'one@example.com', email: 'one@example.com', status: 'active' },
          { memberKey: 'two@example.com', email: 'two@example.com', status: 'deactivated' },
          { memberKey: 'three@example.com', email: 'three@example.com', status: 'active', accessExpiresAt: '2026-08-01T00:00:00.000Z' },
        ]
      },
      refresher: {
        refreshMembers: async (workspaceId, members, options) => {
          calls.push([workspaceId, members, options?.deadline])
          return { read: members.length, failed: 0, deferred: 0 }
        },
      },
      isWorkspaceActive: async () => true,
      isMemberActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date('2026-08-02T00:00:00.000Z'),
    })

    expect(await run()).toEqual({ read: 1, failed: 0 })
    expect(calls).toEqual(['workspace-1', ['workspace-1', [{ memberId: 'one@example.com', email: 'one@example.com' }], Date.parse('2026-08-02T00:00:01.000Z')]])
  })

  test('fails the run when every read failed so the DLQ alarm sees a broken registration', async () => {
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => undefined },
      listMembers: async () => [{ memberKey: 'one@example.com', email: 'one@example.com', status: 'active' }],
      refresher: { refreshMembers: async () => ({ read: 0, failed: 1, deferred: 0 }) },
      isWorkspaceActive: async () => true,
      isMemberActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })

    await expect(run()).rejects.toThrow('Every calendar time-off read failed (1).')
  })

  test('reads the other provider when one registration cannot be read, then fails the run', async () => {
    const refreshed: string[] = []
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => { throw new Error('AccessDeniedException') } },
      listMembers: async () => [{ memberKey: 'one@example.com', email: 'one@example.com', status: 'active' }],
      refresher: {
        refreshMembers: async (workspaceId, members) => {
          refreshed.push(workspaceId)
          return { read: members.length, failed: 0, deferred: 0 }
        },
      },
      isWorkspaceActive: async () => true,
      isMemberActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })

    // Outlook is still read and stored; the run then fails so the DLQ alarm sees the broken secret.
    await expect(run()).rejects.toThrow('1 calendar registration(s) could not be read.')
    expect(refreshed).toEqual(['workspace-1'])
  })

  test('reads the Workspace of the Google OAuth client once, even when Outlook names it too', async () => {
    const read: string[] = []
    const google = { clientId: 'x.apps.googleusercontent.com', clientSecret: 'secret-value', redirectUri: 'https://example.com/cb', workspaceId: 'workspace-2' }
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => undefined },
      googleConfig: { read: async () => google },
      listMembers: async () => [{ memberKey: 'one', email: 'one@example.com', status: 'active' }],
      refresher: { refreshMembers: async (workspaceId, members) => { read.push(workspaceId); return { read: members.length, failed: 0, deferred: 0 } } },
      isMemberActive: async () => true,
      isWorkspaceActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })
    expect(await run()).toEqual({ read: 1, failed: 0 })

    const both = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => ({ ...config, workspaceId: 'workspace-2' }) },
      googleConfig: { read: async () => google },
      listMembers: async () => [{ memberKey: 'one', email: 'one@example.com', status: 'active' }],
      refresher: { refreshMembers: async (workspaceId, members) => { read.push(workspaceId); return { read: members.length, failed: 0, deferred: 0 } } },
      isMemberActive: async () => true,
      isWorkspaceActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })
    expect(await both()).toEqual({ read: 1, failed: 0 })
    expect(read).toEqual(['workspace-2', 'workspace-2'])
  })

  test('gives each Workspace an equal share of the budget left, so one cannot starve another', async () => {
    const deadlines: Array<[string, number | undefined]> = []
    let clock = Date.parse('2026-08-02T00:00:00.000Z')
    const google = { clientId: 'x.apps.googleusercontent.com', clientSecret: 'secret-value', redirectUri: 'https://example.com/cb', workspaceId: 'workspace-2' }
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => google },
      listMembers: async () => [{ memberKey: 'one', email: 'one@example.com', status: 'active' }],
      refresher: {
        refreshMembers: async (workspaceId, _members, options) => {
          deadlines.push([workspaceId, options?.deadline])
          // The first Workspace finishes early; the time it leaves goes to the next one.
          clock += 100
          return { read: 1, failed: 0, deferred: 0 }
        },
      },
      isMemberActive: async () => true,
      isWorkspaceActive: async () => true,
      budgetMs: 1_001,
      now: () => new Date(clock),
    })

    await run()

    const start = Date.parse('2026-08-02T00:00:00.000Z')
    expect(deadlines).toEqual([['workspace-1', start + 500], ['workspace-2', start + 1_001]])
  })

  test('reads the other Workspace when one cannot be refreshed, then fails the run', async () => {
    const read: string[] = []
    const google = { clientId: 'x.apps.googleusercontent.com', clientSecret: 'secret-value', redirectUri: 'https://example.com/cb', workspaceId: 'workspace-2' }
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => google },
      listMembers: async () => [{ memberKey: 'one', email: 'one@example.com', status: 'active' }],
      refresher: {
        refreshMembers: async (workspaceId) => {
          read.push(workspaceId)
          if (workspaceId === 'workspace-1') throw new Error('cursor unavailable')
          return { read: 1, failed: 0, deferred: 0 }
        },
      },
      isMemberActive: async () => true,
      isWorkspaceActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })

    try {
      await expect(run()).rejects.toThrow('Calendar time off of 1 Workspace(s) could not be refreshed.')
    } finally {
      warn.mockRestore()
    }
    expect(read).toEqual(['workspace-1', 'workspace-2'])
  })

  test('reads the other Workspace when one cannot even list its members, then fails the run', async () => {
    const read: string[] = []
    const google = { clientId: 'x.apps.googleusercontent.com', clientSecret: 'secret-value', redirectUri: 'https://example.com/cb', workspaceId: 'workspace-2' }
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => google },
      listMembers: async (workspaceId) => {
        if (workspaceId === 'workspace-1') throw new Error('malformed member')
        return [{ memberKey: 'one', email: 'one@example.com', status: 'active' }]
      },
      refresher: {
        refreshMembers: async (workspaceId) => {
          read.push(workspaceId)
          return { read: 1, failed: 0, deferred: 0 }
        },
      },
      isMemberActive: async () => true,
      isWorkspaceActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })

    try {
      await expect(run()).rejects.toThrow('Calendar time off of 1 Workspace(s) could not be refreshed.')
    } finally {
      warn.mockRestore()
    }
    expect(read).toEqual(['workspace-2'])
  })

  test('reads nothing until a calendar is registered', async () => {
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => undefined },
      googleConfig: { read: async () => undefined },
      listMembers: async () => { throw new Error('not expected') },
      refresher: { refreshMembers: async () => { throw new Error('not expected') } },
      isWorkspaceActive: async () => true,
      isMemberActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })

    expect(await run()).toEqual({ read: 0, failed: 0 })
  })

  test('reads nothing for a closing Workspace', async () => {
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => undefined },
      listMembers: async () => { throw new Error('not expected') },
      refresher: { refreshMembers: async () => { throw new Error('not expected') } },
      isWorkspaceActive: async () => false,
      isMemberActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date(),
    })

    expect(await run()).toEqual({ read: 0, failed: 0 })
  })

  test('passes a per-member access check that asks again for the member being read', async () => {
    const asked: string[] = []
    let memberMayRead: ((member: { memberId: string, email: string }) => Promise<boolean>) | undefined
    const run = createCalendarTimeOffRefreshRun({
      outlookConfig: { read: async () => config },
      googleConfig: { read: async () => undefined },
      listMembers: async () => [{ memberKey: 'one@example.com', email: 'one@example.com', status: 'active' }],
      isMemberActive: async (workspaceId, memberKey) => {
        asked.push(`${workspaceId} ${memberKey}`)
        return false
      },
      refresher: {
        refreshMembers: async (_workspaceId, members, options) => {
          memberMayRead = options?.memberMayRead
          return { read: members.length, failed: 0, deferred: 0 }
        },
      },
      isWorkspaceActive: async () => true,
      budgetMs: 1_000,
      now: () => new Date('2026-08-02T00:00:00.000Z'),
    })

    await run()

    expect(await memberMayRead?.({ memberId: 'one@example.com', email: 'one@example.com' })).toBe(false)
    expect(asked).toEqual(['workspace-1 one@example.com'])
  })
})
