import { describe, expect, test } from 'bun:test'
import type { WorkItemSchedule } from '@mukuroji/contracts'
import { createEditedTeamIssueSchedule, readTeamIssueScheduleMode } from '../src/issues/model/teamIssueScheduleEdit'

const current: WorkItemSchedule = {
  calendarPolicy: { timeZone: 'Asia/Tokyo', workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], holidays: ['2026-06-10'] },
  dueDate: '2026-06-05',
  mode: 'due-date',
  plannedEffortMinutes: 120,
}

describe('createEditedTeamIssueSchedule', () => {
  test('keeps the planned effort and counts a range with the Work Item calendar', () => {
    expect(createEditedTeamIssueSchedule({ mode: 'date-range', startDate: '2026-06-08', endDate: '2026-06-12' }, current)).toEqual({
      calendarPolicy: current.calendarPolicy,
      durationDays: 4,
      endDate: '2026-06-12',
      mode: 'date-range',
      plannedEffortMinutes: 120,
      startDate: '2026-06-08',
    })
  })

  test('takes the dates off, or makes a deadline or a milestone', () => {
    expect(createEditedTeamIssueSchedule({ mode: 'unscheduled', startDate: '', endDate: '' }, current)).toEqual({
      calendarPolicy: current.calendarPolicy, mode: 'unscheduled', plannedEffortMinutes: 120,
    })
    expect(createEditedTeamIssueSchedule({ mode: 'due-date', startDate: '', endDate: '2026-06-19' }, current)).toMatchObject({ mode: 'due-date', dueDate: '2026-06-19' })
    expect(createEditedTeamIssueSchedule({ mode: 'milestone', startDate: '2026-06-19', endDate: '' }, current)).toMatchObject({ mode: 'milestone', startDate: '2026-06-19', endDate: '2026-06-19', durationDays: 0 })
  })

  test('refuses a missing date, a reversed range, and a range without a working day', () => {
    expect(createEditedTeamIssueSchedule({ mode: 'due-date', startDate: '', endDate: '' }, current)).toBeUndefined()
    expect(createEditedTeamIssueSchedule({ mode: 'date-range', startDate: '2026-06-12', endDate: '2026-06-08' }, current)).toBeUndefined()
    expect(createEditedTeamIssueSchedule({ mode: 'date-range', startDate: '2026-06-10', endDate: '2026-06-10' }, current)).toBeUndefined()
  })

  test('does not share the calendar lists with the current schedule', () => {
    const edited = createEditedTeamIssueSchedule({ mode: 'unscheduled', startDate: '', endDate: '' }, current)
    expect(edited?.calendarPolicy.holidays).not.toBe(current.calendarPolicy.holidays)
  })
})

describe('readTeamIssueScheduleMode', () => {
  test('reads the four modes and falls back to unscheduled', () => {
    expect(['due-date', 'date-range', 'milestone', 'unscheduled', 'other'].map(readTeamIssueScheduleMode))
      .toEqual(['due-date', 'date-range', 'milestone', 'unscheduled', 'unscheduled'])
  })
})
