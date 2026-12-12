import { describe, expect, test } from 'bun:test'
import type { TriageEntry } from '@mukuroji/contracts'
import { triageEntryFixtures } from '../src/triage/fixtures'
import {
  isTriageDecisionAvailable,
  resolveTriageDeadline,
  resolveTriageRequesterOutcome,
  resolveTriageWorkItemType,
} from '../src/triage/model/decisions'
import { resolveTriageActionShortcut } from '../src/triage/model/keyboard'

/** Returns the first fixture as a mutable base entry. */
function baseEntry(): TriageEntry {
  const entry = triageEntryFixtures[0]
  if (!entry) throw new Error('Expected a triage fixture.')
  return structuredClone(entry)
}

describe('triage decisions', () => {
  test('offers each decision only when the server allows it', () => {
    const capabilities = {
      ...baseEntry().capabilities,
      canAcceptCreate: true,
      canAcceptLink: false,
      canDecline: true,
      canReply: false,
      canRequestInformation: true,
    }

    expect(isTriageDecisionAvailable('create', capabilities)).toBe(true)
    expect(isTriageDecisionAvailable('link', capabilities)).toBe(false)
    expect(isTriageDecisionAvailable('request-information', capabilities)).toBe(false)
    expect(isTriageDecisionAvailable('decline', capabilities)).toBe(true)
    expect(resolveTriageActionShortcut('a', null, capabilities)).toBe('create')
    expect(resolveTriageActionShortcut('e', null, capabilities)).toBeUndefined()
    expect(resolveTriageActionShortcut('X', null, capabilities)).toBe('decline')
  })

  test('tells what a form requester sees and keeps the decline reason private', () => {
    expect(resolveTriageRequesterOutcome('form', 'create')).toEqual({
      messageKey: 'triage.outcome.form.accepted',
    })
    expect(resolveTriageRequesterOutcome('form', 'request-information')).toEqual({
      messageKey: 'triage.outcome.form.requestInformation',
    })
    expect(resolveTriageRequesterOutcome('form', 'decline')).toEqual({
      messageKey: 'triage.outcome.form.decline',
      noteKey: 'triage.outcome.reasonPrivate',
    })
    expect(resolveTriageRequesterOutcome('webhook', 'create')).toEqual({
      messageKey: 'triage.outcome.noRequesterStatus',
    })
  })

  test('derives the promised deadline shown on each row', () => {
    const now = new Date('2026-08-09T00:00:00.000Z')
    const pending = { ...baseEntry(), state: 'pending' as const }

    expect(resolveTriageDeadline({ ...pending, sla: undefined }, now)).toEqual({ tone: 'none' })
    expect(resolveTriageDeadline({ ...pending, state: 'declined' }, now)).toEqual({ tone: 'decided' })
    expect(resolveTriageDeadline({
      ...pending,
      sla: { dueAt: '2026-08-09T05:30:00.000Z', policyId: 'p' },
    }, now)).toEqual({ dueAt: '2026-08-09T05:30:00.000Z', remainingHours: 5, tone: 'soon' })
    expect(resolveTriageDeadline({
      ...pending,
      sla: { dueAt: '2026-08-12T00:00:00.000Z', policyId: 'p' },
    }, now)).toMatchObject({ remainingHours: 72, tone: 'later' })
    expect(resolveTriageDeadline({
      ...pending,
      sla: { dueAt: '2026-08-08T21:30:00.000Z', policyId: 'p' },
    }, now)).toMatchObject({ remainingHours: -3, tone: 'overdue' })
    expect(resolveTriageDeadline({
      ...pending,
      sla: { dueAt: '2026-08-08T21:30:00.000Z', policyId: 'p' },
      snoozedUntil: '2026-08-10T00:00:00.000Z',
      state: 'snoozed',
    }, now)).toEqual({ dueAt: '2026-08-10T00:00:00.000Z', tone: 'snoozed' })
    expect(resolveTriageDeadline({
      ...pending,
      sla: {
        breachedAt: '2026-08-08T21:30:00.000Z',
        dueAt: '2026-08-08T21:30:00.000Z',
        policyId: 'p',
      },
      snoozedUntil: '2026-08-10T00:00:00.000Z',
      state: 'snoozed',
    }, now)).toMatchObject({ tone: 'overdue' })
  })
})

describe('resolveTriageWorkItemType', () => {
  const types = [{ id: 'task' }, { id: 'bug' }, { id: 'story' }]

  test('preselects the type the form routed the request to', () => {
    expect(resolveTriageWorkItemType(types, undefined, 'bug')?.id).toBe('bug')
  })

  test('keeps the operator choice over the routed type', () => {
    expect(resolveTriageWorkItemType(types, 'story', 'bug')?.id).toBe('story')
  })

  test('falls back to the first active type when the routed type is inactive', () => {
    expect(resolveTriageWorkItemType(types, undefined, 'retired')?.id).toBe('task')
    expect(resolveTriageWorkItemType([], undefined, 'bug')).toBeUndefined()
  })
})
