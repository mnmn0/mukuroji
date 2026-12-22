import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem } from '@mukuroji/contracts'
import {
  createPlanCalendarDropOperation,
  createPlanCalendarMonth,
  createPlanCalendarShiftOperation,
  createPlanCalendarUnscheduleOperation,
  readPlanLayout,
  shiftPlanMonth,
  writePlanLayout,
} from '../src/features/plan/model/planCalendar'
import type { PlanRow } from '../src/features/plan/model/planRows'
import { teamIssueFixtures } from '../src/issues/fixtures'
import { createDefaultDueDateTaskSchedule, unscheduleTaskSchedule } from '../src/tasks/model/taskSchedule'

const [baseWorkItem] = teamIssueFixtures
if (!baseWorkItem) throw new Error('Team Work Item fixtures must not be empty.')
const base: CanonicalWorkItem = baseWorkItem

const due = { ...createDefaultDueDateTaskSchedule('2026-12-10'), plannedEffortMinutes: 120 }

/**
 * Builds a plan line for a test.
 *
 * @param id - Work Item id.
 * @param schedule - Work Item schedule.
 * @param planned - Planned range, when scheduled.
 * @returns The plan line.
 */
function line(id: string, schedule: CanonicalWorkItem['schedule'], planned?: PlanRow['planned']): PlanRow {
  return { workItem: { ...base, id, schedule }, depth: 0, pendingChanges: [], ...(planned ? { planned } : {}) }
}

const rangeLine = line(
  'range',
  { ...due, mode: 'date-range', startDate: '2026-12-07', endDate: '2026-12-11', durationDays: 5 },
  { startDate: '2026-12-07', endDate: '2026-12-11' },
)
const dueLine = line('due', due, { startDate: '2026-12-10', endDate: '2026-12-10' })
const openLine = line('open', unscheduleTaskSchedule(due))

describe('plan calendar', () => {
  test('lays a month out from the week start, with each line on its start or deadline', () => {
    const month = createPlanCalendarMonth([rangeLine, dueLine, openLine], '2026-12', 1)
    // December 2026 starts on a Tuesday, so a Monday week has one blank cell first.
    expect(month.cells.slice(0, 2)).toEqual([undefined, '2026-12-01'])
    expect(month.cells.length % 7).toBe(0)
    expect(month.cells.filter(Boolean)).toHaveLength(31)
    expect(month.linesByDate.get('2026-12-07')?.map((row) => row.workItem.id)).toEqual(['range'])
    expect(month.linesByDate.get('2026-12-10')?.map((row) => row.workItem.id)).toEqual(['due'])
    expect(month.unscheduled.map((row) => row.workItem.id)).toEqual(['open'])
    expect(createPlanCalendarMonth([], '2026-12', 0).cells[0]).toBeUndefined()
    expect(createPlanCalendarMonth([], '2026-12', 2).cells[0]).toBe('2026-12-01')
  })

  test('draws a card being moved on its new date, and leaves it out when that is in another month', () => {
    const moved = createPlanCalendarMonth([rangeLine], '2026-12', 1, { rowKey: `${base.teamId}:range`, days: 2 })
    expect(moved.linesByDate.get('2026-12-09')).toHaveLength(1)
    expect(moved.linesByDate.has('2026-12-07')).toBe(false)
    const away = createPlanCalendarMonth([rangeLine], '2026-12', 1, { rowKey: `${base.teamId}:range`, days: 30 })
    expect(away.linesByDate.size).toBe(0)
  })

  test('builds the change of a drop, a keyboard move, and taking dates away', () => {
    expect(createPlanCalendarDropOperation(rangeLine, '2026-12-14')).toEqual({ type: 'move', targetDate: '2026-12-14' })
    expect(createPlanCalendarDropOperation(rangeLine, '2026-12-07')).toBeUndefined()
    expect(createPlanCalendarDropOperation(openLine, '2026-12-14')).toEqual({
      type: 'replace',
      schedule: { calendarPolicy: due.calendarPolicy, dueDate: '2026-12-14', mode: 'due-date', plannedEffortMinutes: 120 },
    })
    expect(createPlanCalendarShiftOperation(dueLine, -7)).toEqual({ type: 'move', targetDate: '2026-12-03' })
    expect(createPlanCalendarShiftOperation(dueLine, 0)).toBeUndefined()
    expect(createPlanCalendarShiftOperation(openLine, 1)).toBeUndefined()
    expect(createPlanCalendarUnscheduleOperation(dueLine)).toEqual({ type: 'replace', schedule: unscheduleTaskSchedule(due) })
    expect(createPlanCalendarUnscheduleOperation(openLine)).toBeUndefined()
  })

  test('moves months across years and keeps the layout in the URL', () => {
    expect(shiftPlanMonth('2026-12', 1)).toBe('2027-01')
    expect(shiftPlanMonth('2026-01', -1)).toBe('2025-12')
    const calendar = writePlanLayout(new URLSearchParams('scope=mine'), 'calendar')
    expect(calendar.toString()).toBe('scope=mine&layout=calendar')
    expect(readPlanLayout(calendar)).toBe('calendar')
    expect(readPlanLayout(writePlanLayout(calendar, 'timeline'))).toBe('timeline')
    expect(readPlanLayout(new URLSearchParams('layout=board'))).toBe('timeline')
  })
})
