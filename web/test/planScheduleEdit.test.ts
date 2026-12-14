import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem } from '@mukuroji/contracts'
import {
  applyPlanBarDraft,
  canResizePlanBar,
  createPlanScheduleOperation,
  pixelsToPlanDays,
  widenPlanWindowForEditing,
} from '../src/features/plan/model/planScheduleEdit'
import { teamIssueFixtures } from '../src/issues/fixtures'
import { createDefaultDueDateTaskSchedule } from '../src/tasks/model/taskSchedule'

const [baseWorkItem] = teamIssueFixtures
if (!baseWorkItem) throw new Error('Team Work Item fixtures must not be empty.')

const due = createDefaultDueDateTaskSchedule('2026-12-10')
const rangeItem: CanonicalWorkItem = {
  ...baseWorkItem,
  schedule: { ...due, mode: 'date-range', startDate: '2026-12-07', endDate: '2026-12-11', durationDays: 5 },
}
const dueItem: CanonicalWorkItem = { ...baseWorkItem, schedule: due }
const rangePlanned = { startDate: '2026-12-07', endDate: '2026-12-11' }

describe('plan bar editing', () => {
  test('moves a date range by its start and a deadline by its date', () => {
    expect(createPlanScheduleOperation(rangeItem, rangePlanned, { kind: 'move', days: 3 }))
      .toEqual({ type: 'move', targetDate: '2026-12-10' })
    expect(createPlanScheduleOperation(dueItem, { startDate: '2026-12-10', endDate: '2026-12-10' }, { kind: 'move', days: -2 }))
      .toEqual({ type: 'move', targetDate: '2026-12-08' })
  })

  test('resizes only a date range, and never before its start', () => {
    expect(canResizePlanBar(rangeItem)).toBe(true)
    expect(canResizePlanBar(dueItem)).toBe(false)
    expect(createPlanScheduleOperation(rangeItem, rangePlanned, { kind: 'resize', days: 2 }))
      .toEqual({ type: 'resize', endDate: '2026-12-13' })
    expect(applyPlanBarDraft(rangeItem, rangePlanned, { kind: 'resize', days: -10 }))
      .toEqual({ startDate: '2026-12-07', endDate: '2026-12-07' })
    expect(createPlanScheduleOperation(dueItem, { startDate: '2026-12-10', endDate: '2026-12-10' }, { kind: 'resize', days: 2 }))
      .toBeUndefined()
  })

  test('sends nothing for a change that moves nothing', () => {
    expect(createPlanScheduleOperation(rangeItem, rangePlanned, { kind: 'move', days: 0 })).toBeUndefined()
  })

  test('turns pointer pixels into whole days of the timeline', () => {
    const window = { startDate: '2026-12-01', endDate: '2026-12-10' }
    expect(pixelsToPlanDays(100, 1000, window)).toBe(1)
    expect(pixelsToPlanDays(-240, 1000, window)).toBe(-2)
    expect(pixelsToPlanDays(20, 1000, window)).toBe(0)
    expect(pixelsToPlanDays(100, 0, window)).toBe(0)
  })
})

describe('plan bar draft dates', () => {
  test('keeps the working days of a moved date range, as the server does', () => {
    // 12/7 (Mon) to 12/11 (Fri) is five working days; a day later it ends on the next Monday.
    expect(applyPlanBarDraft(rangeItem, rangePlanned, { kind: 'move', days: 1 }))
      .toEqual({ startDate: '2026-12-08', endDate: '2026-12-14' })
    expect(applyPlanBarDraft(dueItem, { startDate: '2026-12-10', endDate: '2026-12-10' }, { kind: 'move', days: 3 }))
      .toEqual({ startDate: '2026-12-13', endDate: '2026-12-13' })
  })
})

describe('plan timeline while editing', () => {
  test('keeps a week of room on each side of the plan', () => {
    expect(widenPlanWindowForEditing({ startDate: '2026-12-01', endDate: '2026-12-22' }))
      .toEqual({ startDate: '2026-11-24', endDate: '2026-12-29' })
  })
})
