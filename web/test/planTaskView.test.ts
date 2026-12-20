import { describe, expect, test } from 'bun:test'
import type { CanonicalWorkItem, TaskViewDefinition } from '@mukuroji/contracts'
import {
  clearPlanTaskViewFilters,
  createPlanAssigneeOptions,
  createPlanBuiltInTaskViewDefinition,
  createPlanTaskViewCapabilities,
  createPlanTaskViewRowsKey,
  hasPlanTaskViewFilters,
  readPlanIncludeClosed,
  readPlanIncludeCompleted,
  removePlanTaskViewParams,
  resolvePlanTaskViewTarget,
  writePlanIncludeCompleted,
} from '../src/features/plan/model/planTaskView'
import { teamIssueFixtures } from '../src/issues/fixtures'
import { teamWorkItemConfigurationFixture } from '../src/work-items/fixtures'

const [baseWorkItem] = teamIssueFixtures
if (!baseWorkItem) throw new Error('Team Work Item fixtures must not be empty.')
const base: CanonicalWorkItem = baseWorkItem

describe('plan task views (#866)', () => {
  test('keys a view by what picks its rows, not by its columns or sorting', () => {
    const view = createPlanBuiltInTaskViewDefinition(resolvePlanTaskViewTarget({ kind: 'team', teamId: 'core' }))
    const key = createPlanTaskViewRowsKey(view)
    const resorted: TaskViewDefinition = { ...view, layout: { ...view.layout, sort: [{ field: 'title', direction: 'desc' }], columns: [{ field: 'title' }] } }
    expect(createPlanTaskViewRowsKey(resorted)).toBe(key)
    expect(createPlanTaskViewRowsKey({ ...view, filters: { keyword: 'plan' } })).not.toBe(key)
    expect(createPlanTaskViewRowsKey(writePlanIncludeCompleted(view, true))).not.toBe(key)
    expect(createPlanTaskViewRowsKey({ ...view, layout: { ...view.layout, displayOptions: { ...view.layout.displayOptions, showSubItems: false } } })).not.toBe(key)
  })

  test('reads the old Team and Project lists views and the viewer own ones', () => {
    expect(resolvePlanTaskViewTarget({ kind: 'team', teamId: 'core' })).toEqual({ surface: 'team', scope: { kind: 'team', teamId: 'core' } })
    expect(resolvePlanTaskViewTarget({ kind: 'project', teamId: 'core', projectId: 'p1' }))
      .toEqual({ surface: 'project', scope: { kind: 'project', projectId: 'p1', teamId: 'core' } })
    expect(resolvePlanTaskViewTarget({ kind: 'mine' })).toEqual({ surface: 'my-tasks', scope: { kind: 'viewer' } })
  })

  test('opens without filters or completed Work Items, and toggles completed in the view', () => {
    const definition = createPlanBuiltInTaskViewDefinition(resolvePlanTaskViewTarget({ kind: 'team', teamId: 'core' }))
    expect(definition.layout.mode).toBe('gantt')
    expect(readPlanIncludeCompleted(definition)).toBe(false)
    expect(hasPlanTaskViewFilters(definition)).toBe(false)
    expect(readPlanIncludeCompleted(writePlanIncludeCompleted(definition, true))).toBe(true)
    const filtered = { ...definition, filters: { keyword: 'x', priorities: [] } }
    expect(hasPlanTaskViewFilters(filtered)).toBe(true)
    expect(hasPlanTaskViewFilters({ ...definition, filters: { priorities: [] } })).toBe(false)
    expect(clearPlanTaskViewFilters(filtered).filters).toEqual({})
  })

  test('keeps every layout and the Team statuses, so an old list view opens unchanged', () => {
    const configuration = teamWorkItemConfigurationFixture
    const capabilities = createPlanTaskViewCapabilities('core', configuration)
    expect(capabilities.layoutModes).toEqual(['table', 'board', 'gantt', 'calendar'])
    expect(capabilities.workflowStatuses.length).toBeGreaterThan(0)
    expect(capabilities.workflowStatuses.every((status) => status.teamId === 'core')).toBe(true)
    expect(createPlanTaskViewCapabilities(undefined, undefined).workflowStatuses).toEqual([])
  })

  test('drops only the view parameters from the URL', () => {
    const next = removePlanTaskViewParams(new URLSearchParams('scope=team&view=v1&view.v=1&view.override=abc&layout=calendar'))
    expect(next.toString()).toBe('scope=team&layout=calendar')
  })

  test('lists each assignee once by name', () => {
    const options = createPlanAssigneeOptions([
      { ...base, id: 'a', assigneeUserId: 'u2', assigneeName: 'Sato' },
      { ...base, id: 'b', assigneeUserId: 'u1', assigneeName: 'Abe' },
      { ...base, id: 'c', assigneeUserId: 'u2', assigneeName: 'Sato' },
      { ...base, id: 'd', assigneeUserId: undefined },
    ])
    expect(options).toEqual([{ value: 'u1', label: 'Abe' }, { value: 'u2', label: 'Sato' }])
  })
})

describe('plan reads of closed Work Items (#866)', () => {
  test('reads canceled Work Items for a view that asks for them while hiding completed ones', () => {
    const hidden = createPlanBuiltInTaskViewDefinition(resolvePlanTaskViewTarget({ kind: 'team', teamId: 'core' }))
    expect(readPlanIncludeClosed(hidden)).toBe(false)
    expect(readPlanIncludeClosed(writePlanIncludeCompleted(hidden, true))).toBe(true)
    expect(readPlanIncludeClosed({ ...hidden, filters: { workflowCategories: ['canceled'] } })).toBe(true)
    expect(readPlanIncludeClosed({ ...hidden, filters: { workflowStatuses: [{ teamId: 'core', workItemTypeId: 'task', statusId: 'dropped' }] } })).toBe(true)
    expect(readPlanIncludeClosed({ ...hidden, filters: { workflowCategories: ['started'] } })).toBe(false)
  })
})
