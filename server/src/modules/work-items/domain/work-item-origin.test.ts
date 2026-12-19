import { describe, expect, test } from 'bun:test'
import { deriveApiTextChangeWorkItemOrigin, deriveConnectorSyncWorkItemOrigin, deriveTriageWorkItemOrigin, isWorkItemOriginUnreviewed } from '@mukuroji/contracts'
import { isStoredWorkItemOrigin } from './work-item-origin'

describe('Work Item origin', () => {
  test('treats signed-in forms and handoffs as member text and everything else as external', () => {
    expect(deriveTriageWorkItemOrigin('form', false)).toEqual({ kind: 'member' })
    expect(deriveTriageWorkItemOrigin('manual-handoff', true)).toEqual({ kind: 'member' })
    expect(deriveTriageWorkItemOrigin('form', true)).toEqual({ kind: 'external-request', channel: 'form' })
    expect(deriveTriageWorkItemOrigin('email', false)).toEqual({ kind: 'external-request', channel: 'email' })
    for (const channel of ['chat', 'webhook', 'agent-run'] as const) {
      expect(deriveTriageWorkItemOrigin(channel, false)).toEqual({ kind: 'imported', channel })
    }
  })

  test('makes text a connector sync rewrote external and unchecked', () => {
    expect(deriveConnectorSyncWorkItemOrigin(undefined)).toEqual({ kind: 'imported', channel: 'connector' })
    expect(deriveConnectorSyncWorkItemOrigin({ kind: 'member' })).toEqual({ kind: 'imported', channel: 'connector' })
    expect(deriveConnectorSyncWorkItemOrigin({
      kind: 'external-request', channel: 'form', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T00:00:00.000Z' },
    })).toEqual({ kind: 'external-request', channel: 'form' })
  })

  test('drops a check of external text a Public API caller rewrote and keeps member text', () => {
    expect(deriveApiTextChangeWorkItemOrigin(undefined)).toBeUndefined()
    expect(deriveApiTextChangeWorkItemOrigin({ kind: 'member' })).toEqual({ kind: 'member' })
    expect(deriveApiTextChangeWorkItemOrigin({
      kind: 'imported', channel: 'webhook', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T00:00:00.000Z' },
    })).toEqual({ kind: 'imported', channel: 'webhook' })
  })

  test('holds external text until a person checks it', () => {
    expect(isWorkItemOriginUnreviewed(undefined)).toBe(false)
    expect(isWorkItemOriginUnreviewed({ kind: 'member' })).toBe(false)
    expect(isWorkItemOriginUnreviewed({ kind: 'imported', channel: 'chat' })).toBe(true)
    expect(isWorkItemOriginUnreviewed({
      kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T00:00:00.000Z' },
    })).toBe(false)
  })

  test('stores only external origins with a known channel and a complete review', () => {
    expect(isStoredWorkItemOrigin({ kind: 'external-request', channel: 'form' })).toBe(true)
    expect(isStoredWorkItemOrigin({ kind: 'imported', channel: 'connector' })).toBe(true)
    expect(isStoredWorkItemOrigin({
      kind: 'imported', channel: 'webhook', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T00:00:00.000Z' },
    })).toBe(true)
    expect(isStoredWorkItemOrigin({
      kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: '2028-02-29T23:59:59.123456Z' },
    })).toBe(true)
    for (const corrupt of [
      { kind: 'member' },
      { kind: 'imported' },
      { kind: 'imported', channel: 'fax' },
      { kind: 'imported', channel: 'chat', extra: true },
      { kind: 'imported', channel: 'chat', review: { reviewedBy: '' , reviewedAt: '2026-06-01T00:00:00.000Z' } },
      { kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: 'yesterday' } },
      { kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01' } },
      { kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T09:00:00+09:00' } },
      { kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: '2026-02-30T00:00:00.000Z' } },
      { kind: 'imported', channel: 'chat', review: { reviewedBy: 'lead', reviewedAt: '2026-06-01T24:00:00Z' } },
      null,
      'external',
    ]) {
      expect(isStoredWorkItemOrigin(corrupt)).toBe(false)
    }
  })
})
