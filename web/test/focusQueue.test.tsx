import { describe, expect, test } from 'bun:test'
import {
  createSearchWorkItemTypeKey,
  type FocusQueueResponse,
} from '@mukuroji/contracts'
import { focusQueueResponseFixture } from '../src/features/focus-queue/fixtures'
import {
  createFocusScheduleOperation,
  findDeepLinkedFocusItem,
  getFocusQueueItems,
  getFocusPolicyForEditor,
  getFocusSourcePath,
  resolveFocusQueueNavigationIndex,
  resolveSelectedFocusItem,
  resolveFocusSnoozeUntil,
} from '../src/features/focus-queue/model/focusQueue'
import {
  readFocusPolicyOverrides,
  readUnparsedNumberFieldNames,
} from '../src/features/focus-queue/model/focusPolicyForm'
import { FocusQueueApiError } from '../src/features/focus-queue/api/focusQueue'
import { resolveFocusQueueResponse } from '../src/features/focus-queue/queries/useFocusQueue'
import { resolveWorkspaceFocusOverviewState } from '../src/features/focus-queue/queries/useWorkspaceFocusOverview'

describe('Focus queue', () => {
  test('preserves server order and resolves exact Inbox event correlation', () => {
    const nowItems = getFocusQueueItems(focusQueueResponseFixture, 'now')
    const allItems = focusQueueResponseFixture.sections.flatMap((group) => group.items)

    expect(nowItems.map((item) => item.workItem.id)).toEqual(['WI-194', 'WI-202'])
    expect(allItems.map((item) => item.rank.components.reduce(
      (total, component) => total + component.contribution,
      0,
    ))).toEqual(allItems.map((item) => item.rank.score))
    expect(findDeepLinkedFocusItem(focusQueueResponseFixture, {
      sourceEventId: 'event-WI-202-mention',
      teamId: 'core-team',
      workItemId: 'WI-202',
    })?.id).toBe('focus-WI-202')
    expect(findDeepLinkedFocusItem(focusQueueResponseFixture, {
      sourceEventId: 'event-no-longer-visible',
      teamId: 'core-team',
      workItemId: 'WI-202',
    })).toBeUndefined()
  })

  test('qualifies Focus Work Item Type filters by owning Team', () => {
    const coreItem = getFocusQueueItems(focusQueueResponseFixture, 'now')[0]
    if (!coreItem) throw new Error('The Focus fixture requires one Now item.')
    const designItem = {
      ...coreItem,
      id: 'focus-design-WI-194',
      workItem: {
        ...coreItem.workItem,
        id: 'design-WI-194',
        teamId: 'design-team',
      },
    }
    const response: FocusQueueResponse = {
      ...focusQueueResponseFixture,
      sections: focusQueueResponseFixture.sections.map((group) => group.section === 'now'
        ? { ...group, items: [coreItem, designItem] }
        : group),
    }

    expect(getFocusQueueItems(
      response,
      'now',
      createSearchWorkItemTypeKey('core-team', 'default'),
    ).map((item) => item.workItem.teamId)).toEqual(['core-team'])
    expect(getFocusQueueItems(
      response,
      'now',
      createSearchWorkItemTypeKey('design-team', 'default'),
    ).map((item) => item.workItem.teamId)).toEqual(['design-team'])
  })

  test('clamps roving keyboard navigation without wrapping server order', () => {
    expect(resolveFocusQueueNavigationIndex(0, 2, 'previous')).toBe(0)
    expect(resolveFocusQueueNavigationIndex(0, 2, 'next')).toBe(1)
    expect(resolveFocusQueueNavigationIndex(1, 2, 'next')).toBe(1)
    expect(resolveFocusQueueNavigationIndex(1, 2, 'first')).toBe(0)
    expect(resolveFocusQueueNavigationIndex(0, 2, 'last')).toBe(1)
    expect(resolveFocusQueueNavigationIndex(0, 0, 'next')).toBe(-1)
  })

  test('keeps a visible URL deep link ahead of an earlier local selection', () => {
    const nowItems = getFocusQueueItems(focusQueueResponseFixture, 'now')
    expect(resolveSelectedFocusItem(
      nowItems,
      'focus-WI-202',
      'focus-WI-194',
    )?.id).toBe('focus-WI-202')
  })

  test('preserves an explicit Team policy selection when no item is selected', () => {
    const firstPolicy = focusQueueResponseFixture.effectivePolicies[0]
    if (!firstPolicy) throw new Error('The Focus fixture requires one effective policy.')
    const response: FocusQueueResponse = {
      ...focusQueueResponseFixture,
      effectivePolicies: [
        firstPolicy,
        { ...firstPolicy, id: 'effective-empty-team', teamId: 'empty-team' },
      ],
      policyCapabilities: {
        ...focusQueueResponseFixture.policyCapabilities,
        editableTeamIds: ['core-team', 'empty-team'],
      },
    }

    expect(getFocusPolicyForEditor(response, undefined, 'empty-team')?.teamId).toBe('empty-team')
  })

  test('hides cached Focus after authorization failures but retains it for transient errors', () => {
    expect(resolveFocusQueueResponse(
      focusQueueResponseFixture,
      new FocusQueueApiError(403, 'Forbidden'),
    )).toBeUndefined()
    expect(resolveFocusQueueResponse(
      focusQueueResponseFixture,
      new FocusQueueApiError(503, 'Unavailable'),
    )).toBe(focusQueueResponseFixture)
    expect(resolveWorkspaceFocusOverviewState(
      focusQueueResponseFixture,
      new FocusQueueApiError(403, 'Forbidden'),
    )).toEqual({ isUnavailable: true, response: undefined })
    expect(resolveWorkspaceFocusOverviewState(
      focusQueueResponseFixture,
      new FocusQueueApiError(503, 'Unavailable'),
    )).toEqual({ isUnavailable: false, response: focusQueueResponseFixture })
  })

  test('creates deterministic snooze times and schedule operations', () => {
    const now = new Date('2026-08-09T01:00:00.000Z')
    const item = getFocusQueueItems(focusQueueResponseFixture, 'now')[0]
    if (!item) throw new Error('The Focus fixture requires one Now item.')

    const nextWeek = new Date(resolveFocusSnoozeUntil('next-week', now))
    expect(nextWeek.getDate()).toBe(new Date(2026, 7, 16, 9).getDate())
    expect(nextWeek.getHours()).toBe(9)
    const lateToday = new Date(2026, 7, 9, 22, 30)
    const laterToday = new Date(resolveFocusSnoozeUntil('later-today', lateToday))
    expect(laterToday.getDate()).toBe(lateToday.getDate())
    expect(laterToday.getTime()).toBeGreaterThan(lateToday.getTime())
    expect(createFocusScheduleOperation(item, '2026-08-20')).toEqual({
      targetDate: '2026-08-20',
      type: 'move',
    })
  })

  test('keeps personal policy replacements sparse across different Team layers', () => {
    const formData = new FormData()
    formData.set('weight-urgent', '42')

    expect(readFocusPolicyOverrides(formData)).toEqual({
      invalidFieldNames: [],
      overrides: { weights: { urgent: 42 } },
    })
    formData.set('dueSoonDays', '366')
    expect(readFocusPolicyOverrides(formData)).toEqual({
      invalidFieldNames: ['dueSoonDays'],
      overrides: { weights: { urgent: 42 } },
    })
  })

  test('reads the slipped threshold and weight from the policy form', () => {
    const formData = new FormData()
    formData.set('slippedThresholdDays', '5')
    formData.set('weight-slipped', '70')
    expect(readFocusPolicyOverrides(formData)).toEqual({
      invalidFieldNames: [],
      overrides: { slippedThresholdDays: 5, weights: { slipped: 70 } },
    })
    formData.set('slippedThresholdDays', '0')
    expect(readFocusPolicyOverrides(formData).invalidFieldNames).toEqual(['slippedThresholdDays'])
    formData.set('slippedThresholdDays', '1.5')
    expect(readFocusPolicyOverrides(formData).invalidFieldNames).toEqual(['slippedThresholdDays'])
  })

  test('reports number inputs the browser could not parse instead of inheriting them', () => {
    expect(readUnparsedNumberFieldNames([
      { name: 'slippedThresholdDays', validity: { badInput: true } },
      { name: 'dueSoonDays', validity: { badInput: false } },
      { name: '', validity: { badInput: true } },
    ])).toEqual(['slippedThresholdDays'])
  })

  test('reads SLA scope overrides from the policy form and inherits blank SLA fields', () => {
    const formData = new FormData()
    formData.set('slaEnabled', '')
    formData.set('slaAnchor', '')
    formData.set('slaWorkItemTypeMode', '')
    formData.set('slaWorkItemTypeIds', 'ignored-while-inheriting')
    expect(readFocusPolicyOverrides(formData)).toEqual({ invalidFieldNames: [], overrides: {} })

    formData.set('slaWorkItemTypeMode', 'all')
    expect(readFocusPolicyOverrides(formData).overrides).toEqual({ slaWorkItemTypeIds: [] })

    formData.set('slaWorkItemTypeMode', 'listed')
    formData.set('slaWorkItemTypeIds', ' ')
    expect(readFocusPolicyOverrides(formData).invalidFieldNames).toEqual(['slaWorkItemTypeIds'])

    formData.set('slaEnabled', 'false')
    formData.set('slaAnchor', 'started')
    formData.set('slaWorkItemTypeIds', 'request, incident,request')
    expect(readFocusPolicyOverrides(formData)).toEqual({
      invalidFieldNames: [],
      overrides: {
        slaEnabled: false,
        slaAnchor: 'started',
        slaWorkItemTypeIds: ['incident', 'request'],
      },
    })

    formData.set('slaAnchor', 'due-date')
    expect(readFocusPolicyOverrides(formData).invalidFieldNames).toEqual(['slaAnchor'])
  })

  test('falls back from an inaccessible requested signal to another authorized source', () => {
    const item = getFocusQueueItems(focusQueueResponseFixture, 'now')[0]
    const firstSignal = item?.signals[0]
    if (!item || !firstSignal) throw new Error('The Focus fixture requires one signal.')
    const restrictedItem = {
      ...item,
      signals: item.signals.map((signal) => ({
        ...signal,
        permission: { canOpenSource: signal.id !== firstSignal.id },
      })),
    }

    expect(getFocusSourcePath(restrictedItem, firstSignal.source.eventId)).toBe(
      restrictedItem.signals[1]?.source.deepLink,
    )
    expect(getFocusSourcePath({
      ...restrictedItem,
      signals: restrictedItem.signals.map((signal) => ({
        ...signal,
        permission: { canOpenSource: false },
      })),
    })).toBeUndefined()
  })

})
