import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem } from '@mukuroji/contracts'
import {
  applyPlanBarDraft,
  canResizePlanBar,
  checkPlanPlaceDate,
  createPlanPlaceBarOperation,
  createPlanScheduleOperation,
  pixelsToPlanDays,
  widenPlanWindowForEditing,
} from '../src/features/plan/model/planScheduleEdit'
import { teamIssueFixtures } from '../src/issues/fixtures'
import { createDefaultDueDateTaskSchedule, createDefaultUnscheduledTaskSchedule } from '../src/tasks/model/taskSchedule'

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
  test('gives a line with no dates a one-day bar that keeps its calendar and effort', () => {
    const unscheduled: CanonicalWorkItem = { ...baseWorkItem, schedule: { ...createDefaultUnscheduledTaskSchedule(), plannedEffortMinutes: 120 } }
    expect(createPlanPlaceBarOperation(unscheduled, '2026-12-08')).toEqual({
      type: 'replace',
      schedule: {
        calendarPolicy: unscheduled.schedule.calendarPolicy,
        durationDays: 1,
        endDate: '2026-12-08',
        mode: 'date-range',
        startDate: '2026-12-08',
        plannedEffortMinutes: 120,
      },
    })
    expect(createPlanPlaceBarOperation(dueItem, '2026-12-08')).toBeUndefined()
  })

  test('waits for a whole date and names a day off before a first bar is placed', () => {
    const unscheduled: CanonicalWorkItem = { ...baseWorkItem, schedule: createDefaultUnscheduledTaskSchedule() }
    // Typing the year digit by digit passes through dates the server does not accept.
    expect(checkPlanPlaceDate(unscheduled, '0002-12-08')).toEqual({ kind: 'incomplete' })
    expect(checkPlanPlaceDate(unscheduled, '2026-02-30')).toEqual({ kind: 'incomplete' })
    expect(checkPlanPlaceDate(unscheduled, '')).toEqual({ kind: 'incomplete' })
    expect(checkPlanPlaceDate(unscheduled, '2026-12-05')).toEqual({ kind: 'non-working' })
    expect(checkPlanPlaceDate(unscheduled, '2026-12-08')).toEqual({ kind: 'ready', date: '2026-12-08' })
  })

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

  test('shows the saved range while the bar has not moved', () => {
    // A saved range whose end does not match its working days is drawn as saved, not recounted.
    const saved = { startDate: '2026-12-07', endDate: '2026-12-20' }
    expect(applyPlanBarDraft(rangeItem, saved, { kind: 'move', days: 0 })).toEqual(saved)
    expect(applyPlanBarDraft(rangeItem, saved, { kind: 'resize', days: 0 })).toEqual(saved)
  })

  test('counts the working days of a long range as far as the server does', () => {
    // 3,000 working days run past ten calendar years.
    const longItem: CanonicalWorkItem = {
      ...rangeItem,
      schedule: { ...due, mode: 'date-range', startDate: '2026-12-07', endDate: '2038-06-04', durationDays: 3000 },
    }
    const moved = applyPlanBarDraft(longItem, { startDate: '2026-12-07', endDate: '2038-06-04' }, { kind: 'move', days: 7 })
    expect(moved.startDate).toBe('2026-12-14')
    expect(moved.endDate).toBe('2038-06-11')
  })

  test('keeps a working day in a range when its end is dragged back', () => {
    // A range that starts on Saturday 12/5 keeps its end on Monday 12/7, its first working day.
    const weekendStart: CanonicalWorkItem = {
      ...rangeItem,
      schedule: { ...due, mode: 'date-range', startDate: '2026-12-05', endDate: '2026-12-11', durationDays: 5 },
    }
    expect(applyPlanBarDraft(weekendStart, { startDate: '2026-12-05', endDate: '2026-12-11' }, { kind: 'resize', days: -10 }))
      .toEqual({ startDate: '2026-12-05', endDate: '2026-12-07' })
    // With a working day already inside, the end may still fall on a weekend.
    expect(applyPlanBarDraft(rangeItem, rangePlanned, { kind: 'resize', days: 1 }))
      .toEqual({ startDate: '2026-12-07', endDate: '2026-12-12' })
  })

  test('leaves a bar where it is when a change would pass the last date the server accepts', () => {
    const edge = { startDate: '9999-12-30', endDate: '9999-12-30' }
    expect(applyPlanBarDraft(dueItem, edge, { kind: 'move', days: 5 })).toEqual(edge)
    expect(createPlanScheduleOperation(dueItem, edge, { kind: 'move', days: 5 })).toBeUndefined()
  })
})

describe('plan timeline while editing', () => {
  test('keeps a week of room on each side of the plan', () => {
    expect(widenPlanWindowForEditing({ startDate: '2026-12-01', endDate: '2026-12-22' }))
      .toEqual({ startDate: '2026-11-24', endDate: '2026-12-29' })
  })

  test('never widens past the dates the server accepts', () => {
    expect(widenPlanWindowForEditing({ startDate: '1000-01-03', endDate: '9999-12-28' }))
      .toEqual({ startDate: '1000-01-01', endDate: '9999-12-31' })
  })
})
