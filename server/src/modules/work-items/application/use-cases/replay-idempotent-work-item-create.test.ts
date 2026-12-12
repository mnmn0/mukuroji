import { describe, expect, test } from 'bun:test'
import {
  deriveWebWorkItemCreateIdentity,
  replayIdempotentWorkItemCreate,
  type ReplayableWorkItemCreate,
} from './replay-idempotent-work-item-create'

/** Identity facts shared by the derivation tests. */
const command = {
  workspaceId: 'workspace-1',
  actorUserId: 'user-1',
  idempotencyKey: 'key-1',
  teamId: 'team-1',
  input: { title: 'Follow up', labels: ['a'] },
}

describe('deriveWebWorkItemCreateIdentity', () => {
  test('returns no identity without an Idempotency-Key', () => {
    expect(deriveWebWorkItemCreateIdentity({ ...command, idempotencyKey: undefined })).toBeUndefined()
  })

  test('keeps the Work Item ID for the same key and changes only the digest for another body', () => {
    const first = deriveWebWorkItemCreateIdentity(command)
    const reordered = deriveWebWorkItemCreateIdentity({ ...command, input: { labels: ['a'], title: 'Follow up' } })
    const changed = deriveWebWorkItemCreateIdentity({ ...command, input: { title: 'Other' } })
    expect(first?.issueId).toMatch(/^web-[0-9a-f]{48}$/)
    expect(reordered).toEqual(first)
    expect(changed?.issueId).toBe(first?.issueId)
    expect(changed?.requestDigest).not.toBe(first?.requestDigest)
  })

  test('gives another actor or Team another Work Item ID', () => {
    const first = deriveWebWorkItemCreateIdentity(command)
    expect(deriveWebWorkItemCreateIdentity({ ...command, actorUserId: 'user-2' })?.issueId).not.toBe(first?.issueId)
    expect(deriveWebWorkItemCreateIdentity({ ...command, teamId: 'team-2' })?.issueId).not.toBe(first?.issueId)
  })
})

describe('replayIdempotentWorkItemCreate', () => {
  /** A stored create in Project p-1. */
  const stored: ReplayableWorkItemCreate = { issue: { id: 'web-1', assignedProjectId: 'p-1' } }
  const identity = { issueId: 'web-1', requestDigest: 'digest' }

  test('authorizes, presents and repairs the stored create in that order', async () => {
    const calls: string[] = []
    const response = await replayIdempotentWorkItemCreate(identity, {
      findStoredCreate: async (found) => {
        calls.push(`find:${found.issueId}`)
        return stored
      },
      requireReadable: async (projectId) => {
        calls.push(`read:${projectId}`)
      },
      present: async (value) => {
        calls.push('present')
        return { id: value.issue.id }
      },
      repairSearchProjection: async (workItemId) => {
        calls.push(`repair:${workItemId}`)
      },
    })
    expect(response).toEqual({ id: 'web-1' })
    expect(calls).toEqual(['find:web-1', 'read:p-1', 'present', 'repair:web-1'])
  })

  test('creates anew when there is no identity or nothing stored', async () => {
    const ports = {
      findStoredCreate: async () => undefined,
      requireReadable: async () => {
        throw new Error('not reached')
      },
      present: async () => 'response',
      repairSearchProjection: async () => {
        throw new Error('not reached')
      },
    }
    expect(await replayIdempotentWorkItemCreate(undefined, ports)).toBeUndefined()
    expect(await replayIdempotentWorkItemCreate(identity, ports)).toBeUndefined()
  })

  test('does not return a stored create the creator can no longer read', async () => {
    let repaired = false
    const replay = replayIdempotentWorkItemCreate(identity, {
      findStoredCreate: async () => stored,
      requireReadable: async () => {
        throw new Error('denied')
      },
      present: async () => 'response',
      repairSearchProjection: async () => {
        repaired = true
      },
    })
    await expect(replay).rejects.toThrow('denied')
    expect(repaired).toBe(false)
  })
})
