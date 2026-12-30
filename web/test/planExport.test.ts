import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem } from '@mukuroji/contracts'
import { createPlanExportTable, createPlanGanttImage, fillPlanText, type PlanExportLabels } from '../src/features/plan/model/planExport'
import type { PlanRow } from '../src/features/plan/model/planRows'
import { teamIssueFixtures } from '../src/issues/fixtures'
import { createDefaultDueDateTaskSchedule } from '../src/tasks/model/taskSchedule'
import { createTaskViewExportFile } from '../src/task-views/model/taskViewExport'

const [baseWorkItem] = teamIssueFixtures
if (!baseWorkItem) throw new Error('Team Work Item fixtures must not be empty.')
const base: CanonicalWorkItem = baseWorkItem

const due = { ...createDefaultDueDateTaskSchedule('2026-12-10'), plannedEffortMinutes: 120 }

const labels: PlanExportLabels = {
  wbs: 'WBS',
  key: 'Key',
  title: 'Task',
  assignee: 'Assignee',
  start: 'Start',
  end: 'End',
  baselineStart: 'Baseline start',
  baselineEnd: 'Baseline end',
  baselineDelay: 'Days behind',
  actualStart: 'Actual start',
  actualEnd: 'Actual end',
  completionDelay: 'Days late',
  pending: 'Awaiting approval',
  pendingMove: 'move to {date}',
  pendingResize: 'end on {date}',
  view: 'View',
}

const parent: PlanRow = {
  workItem: {
    ...base,
    id: 'parent',
    key: 'MUK-1',
    title: 'Release',
    assigneeName: 'Aki',
    schedule: { ...due, mode: 'date-range', startDate: '2026-12-01', endDate: '2026-12-11', durationDays: 9 },
  },
  depth: 0,
  wbsNumber: '1',
  planned: { startDate: '2026-12-01', endDate: '2026-12-11' },
  baseline: { startDate: '2026-12-01', endDate: '2026-12-09' },
  baselineEndDelayDays: 2,
  actual: { startDate: '2026-12-02', endDate: '2026-12-05', ongoing: false },
  completionDelayDays: 3,
  pendingChanges: [{ id: 'change-1', title: 'Slip', type: 'move', date: '2026-12-15' }],
}
const child: PlanRow = {
  workItem: { ...base, id: 'child', key: 'MUK-2', title: 'Ship', assigneeUserId: '', schedule: due },
  depth: 1,
  wbsNumber: '1.1',
  planned: { startDate: '2026-12-10', endDate: '2026-12-10' },
  pendingChanges: [],
}

describe('plan export', () => {
  test('lays each line out as a table row with its dates, baseline, and pending changes', () => {
    const table = createPlanExportTable([parent, child], labels, 'Open work')
    expect(table.columns).toEqual([
      'WBS', 'Key', 'Task', 'Assignee', 'Start', 'End', 'Baseline start', 'Baseline end', 'Days behind', 'Actual start', 'Actual end', 'Days late', 'Awaiting approval', 'View',
    ])
    expect(table.rows).toEqual([
      ['1', 'MUK-1', 'Release', 'Aki', '2026-12-01', '2026-12-11', '2026-12-01', '2026-12-09', 2, '2026-12-02', '2026-12-05', 3, 'Slip: move to 2026-12-15', 'Open work'],
      ['1.1', 'MUK-2', 'Ship', '', '2026-12-10', '2026-12-10', '', '', '', '', '', '', '', 'Open work'],
    ])
  })

  test('writes days ahead of the baseline as a negative number in CSV', async () => {
    const ahead: PlanRow = { ...parent, baselineEndDelayDays: -3, workItem: { ...parent.workItem, title: '-0012' } }
    const file = createTaskViewExportFile(createPlanExportTable([ahead], labels, 'Open work'), 'csv', 'plan', new Date(2026, 11, 3))
    const csv = new TextDecoder().decode(new Uint8Array(await file.blob.arrayBuffer()).slice(3))
    expect(csv.split('\r\n')[1]).toBe("1,MUK-1,'-0012,Aki,2026-12-01,2026-12-11,2026-12-01,2026-12-09,-3,2026-12-02,2026-12-05,3,Slip: move to 2026-12-15,Open work")
  })

  test('draws a short plan with a column per day, the baseline under the bar, and today marked', () => {
    const image = createPlanGanttImage([parent, child], { startDate: '2026-12-01', endDate: '2026-12-14' }, '2026-12-03', {
      title: 'Plan (as of 2026-12-03)',
      labelHeader: 'Task',
    })
    expect(image.svg).toContain('Plan (as of 2026-12-03)')
    expect(image.svg).toContain('1 Release')
    expect(image.svg).toContain('1.1 Ship')
    // Day columns name the month on the first column and on each month's first day.
    expect(image.svg).toContain('>12/1<')
    expect(image.svg).toContain('>2<')
    const crossing = createPlanGanttImage([parent], { startDate: '2026-12-30', endDate: '2027-01-02' }, '2026-12-03', {
      title: 'Plan',
      labelHeader: 'Task',
    })
    expect(crossing.svg).toContain('>12/30<')
    expect(crossing.svg).toContain('>31<')
    expect(crossing.svg).toContain('>1/1<')
    // 14 day columns of 34px after the 360px label column.
    expect(image.width).toBeGreaterThanOrEqual(360 + 14 * 34)
  })

  test('switches to week columns once the plan is longer than about three months', () => {
    const short = createPlanGanttImage([parent], { startDate: '2026-12-01', endDate: '2027-02-28' }, '2026-12-03', {
      title: 'Plan',
      labelHeader: 'Task',
    })
    const long = createPlanGanttImage([parent], { startDate: '2026-12-01', endDate: '2027-12-31' }, '2026-12-03', {
      title: 'Plan',
      labelHeader: 'Task',
    })
    // 90 days by day is 3,060px; 396 days by week is 57 columns of 56px.
    expect(short.width).toBeGreaterThanOrEqual(360 + 90 * 34)
    expect(long.width).toBeLessThan(360 + 60 * 56 + 200)
    expect(long.svg).toContain('12/1')
  })
})

describe('fillPlanText', () => {
  test('fills each placeholder once and keeps the values as written', () => {
    expect(fillPlanText('計画（{view}・{date} 時点）', { view: 'R$&D {date}', date: '2026-12-03' }))
      .toBe('計画（R$&D {date}・2026-12-03 時点）')
    expect(fillPlanText('{view} {missing}', { view: 'A' })).toBe('A {missing}')
    expect(fillPlanText('{toString}', {})).toBe('{toString}')
  })
})
