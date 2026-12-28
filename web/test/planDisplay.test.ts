import { describe, expect, test } from 'bun:test'
import {
  countPlanProgressStandings,
  createPlanTimelineScale,
  describePlanProgressStanding,
  listPlanNonWorkingDates,
  placePlanProgressPoint,
  resolvePlanRowProgress,
} from '../src/features/plan/model/planDisplay'
import { referoTaskFixtures } from '../src/tasks/fixtures'
import { teamWorkItemConfigurationFixture } from '../src/work-items/fixtures'
import type { TaskCalendarPeriods } from '../src/tasks/model/taskGanttTimeline'

/** Monday weeks and calendar-year quarters. */
const periods: TaskCalendarPeriods = { weekStartDay: 1, fiscalYearStartMonth: 1 }

describe('createPlanTimelineScale', () => {
  test('fits the timeline to the width on the auto scale', () => {
    expect(createPlanTimelineScale({ startDate: '2026-06-03', endDate: '2026-06-20' }, 'auto', periods)).toBeUndefined()
  })

  test('widens the timeline to whole weeks and gives each column a fixed width', () => {
    const scaled = createPlanTimelineScale({ startDate: '2026-06-03', endDate: '2026-06-20' }, 'week', periods)
    expect(scaled?.scale).toBe('week')
    expect(scaled?.range).toEqual({ startDate: '2026-06-01', endDate: '2026-06-21' })
    expect(scaled?.columns).toHaveLength(3)
    expect(scaled?.width).toBe(3 * 42)
  })

  test('keeps one width per day, so a month is as wide in any range', () => {
    const short = createPlanTimelineScale({ startDate: '2027-01-10', endDate: '2027-02-10' }, 'month', periods)
    const long = createPlanTimelineScale({ startDate: '2027-01-10', endDate: '2027-06-10' }, 'month', periods)
    const perDay = 56 / (365.25 / 12)
    expect(short?.width).toBeCloseTo((31 + 28) * perDay)
    expect(long?.width).toBeCloseTo((31 + 28 + 31 + 30 + 31 + 30) * perDay)
  })

  test('ends at 9999-12-31 on every scale', () => {
    for (const scale of ['day', 'week', 'month', 'quarter'] as const) {
      const scaled = createPlanTimelineScale({ startDate: '9999-12-20', endDate: '9999-12-31' }, scale, periods)
      expect(scaled?.range.endDate).toBe('9999-12-31')
      expect(scaled?.columns.at(-1)?.endDate).toBe('9999-12-31')
    }
  })

  test('falls back to a coarser scale without building every day of a very long range', () => {
    const scaled = createPlanTimelineScale({ startDate: '2026-01-01', endDate: '9999-12-31' }, 'day', periods)
    expect(scaled?.scale).toBe('quarter')
    expect(scaled?.range.endDate).toBe('9999-12-31')
  })
})

describe('placePlanProgressPoint', () => {
  const timeline = { startDate: '2026-06-01', endDate: '2026-06-10' }

  test('puts a line without a rate on today', () => {
    expect(placePlanProgressPoint({ startDate: '2026-06-01', endDate: '2026-06-10' }, '2026-06-05', timeline)).toBe(40)
  })

  test('puts a line behind left of today and one ahead right of it', () => {
    const behind = placePlanProgressPoint({ startDate: '2026-06-01', endDate: '2026-06-10', progressPercent: 20 }, '2026-06-06', timeline)
    const ahead = placePlanProgressPoint({ startDate: '2026-06-01', endDate: '2026-06-10', progressPercent: 90 }, '2026-06-06', timeline)
    expect(behind).toBe(20)
    expect(ahead).toBe(90)
  })

  test('keeps a point outside the timeline at its edge', () => {
    expect(placePlanProgressPoint({ startDate: '2026-05-01', endDate: '2026-05-10', progressPercent: 50 }, '2026-06-05', timeline)).toBe(0)
  })
})

describe('progress standings', () => {
  test('counts lines behind, ahead, and on schedule, and leaves out a line without a rate', () => {
    const standings = [
      describePlanProgressStanding('Behind', { startDate: '2026-06-01', endDate: '2026-06-10', progressPercent: 20 }, '2026-06-06'),
      describePlanProgressStanding('Ahead', { startDate: '2026-06-01', endDate: '2026-06-10', progressPercent: 90 }, '2026-06-06'),
      describePlanProgressStanding('No rate', { startDate: '2026-06-01', endDate: '2026-06-10' }, '2026-06-06'),
      describePlanProgressStanding('On time', { startDate: '2026-06-01', endDate: '2026-06-10', progressPercent: 50 }, '2026-06-06'),
    ]
    expect(standings[0]?.varianceDays).toBe(-3)
    expect(standings[1]?.varianceDays).toBe(4)
    expect(standings[2]?.varianceDays).toBeUndefined()
    expect(standings[3]?.varianceDays).toBe(0)
    expect(countPlanProgressStandings(standings)).toEqual({ behind: 1, ahead: 1, onSchedule: 1 })
    expect(countPlanProgressStandings(standings.slice(0, 3))).toEqual({ behind: 1, ahead: 1, onSchedule: 0 })
  })
})

describe('listPlanNonWorkingDates', () => {
  test('lists the days off on the day scale only', () => {
    const range = { startDate: '2026-06-01', endDate: '2026-06-07' }
    /** Treats Saturday and Sunday as days off. */
    const isWorkingDate = (date: string) => ![0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay())
    const day = createPlanTimelineScale(range, 'day', periods)
    const week = createPlanTimelineScale(range, 'week', periods)
    expect(day ? listPlanNonWorkingDates(day, isWorkingDate) : undefined).toEqual(['2026-06-06', '2026-06-07'])
    expect(week ? listPlanNonWorkingDates(week, isWorkingDate) : undefined).toEqual([])
  })

  test('stops at 9999-12-31', () => {
    const scaled = createPlanTimelineScale({ startDate: '9999-12-25', endDate: '9999-12-31' }, 'day', periods)
    /** Treats every day but the last as a working day, and refuses dates past it. */
    const isWorkingDate = (date: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new RangeError(date)
      return date !== '9999-12-31'
    }
    expect(scaled ? listPlanNonWorkingDates(scaled, isWorkingDate) : undefined).toEqual(['9999-12-31'])
  })
})

describe('resolvePlanRowProgress', () => {
  test('leaves the rate out while the Team settings are not read', () => {
    const workItem = referoTaskFixtures.find((item) => item.schedule)
    expect(workItem).toBeDefined()
    if (!workItem) return
    expect(resolvePlanRowProgress(workItem, null).progressPercent).toBeUndefined()
    const counted = resolvePlanRowProgress(workItem, teamWorkItemConfigurationFixture)
    expect(counted.startDate).toBeDefined()
  })
})
