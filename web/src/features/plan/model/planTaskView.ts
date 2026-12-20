import type {
  CanonicalWorkItem,
  TaskViewDefinition,
  TaskViewLayoutMode,
  TaskViewScope,
  TaskViewSurface,
  TaskViewWorkflowStatusFilter,
  WorkItemConfiguration,
} from '@mukuroji/contracts'
import { createBuiltInTaskViewDefinition } from '../../../task-views/model/taskViewSurfaceState'
import {
  TASK_VIEW_ID_PARAMETER,
  TASK_VIEW_OVERRIDE_PARAMETER,
  TASK_VIEW_URL_VERSION_PARAMETER,
} from '../../../task-views/model/taskViewUrlState'
import { WORK_ITEM_EFFORT_COLUMN_FIELDS } from '../../../work-items/model/workItemEffort'
import { resolveWorkItemTypeWorkflowStatuses } from '../../../work-items/model/workItemDisplay'
import type { PlanScope } from './planRows'

/** Saved-view surface and scope that a plan scope reads its views from. */
export type PlanTaskViewTarget = {
  /** Product surface whose saved views the plan offers. */
  surface: TaskViewSurface
  /** Resource scope the saved views are bound to. */
  scope: TaskViewScope
}

/** Fields, layouts, and statuses a plan view may refer to, in the saved-view controller's shape. */
export type PlanTaskViewCapabilities = {
  /** Fields available as columns. */
  columns: readonly string[]
  /** Fields available to filter and group by. */
  fields: readonly string[]
  /** Fields available to sort by. */
  sortFields: readonly string[]
  /** Layouts a view may keep. */
  layoutModes: readonly TaskViewLayoutMode[]
  /** Columns that always stay. */
  requiredColumns: readonly string[]
  /** Team and Work Item Type-qualified statuses a status filter may name. */
  workflowStatuses: readonly TaskViewWorkflowStatusFilter[]
}

/**
 * Fields the Team and Project lists filter, sort, and group by, kept so their views load and save
 * back unchanged. The Project list also shows the recorded actual dates and their delays.
 */
const planTaskViewBuiltInFields = [
  'title',
  'status',
  'assignee',
  'dueDate',
  'actualStartDate',
  'actualEndDate',
  'startDelayDays',
  'completionDelayDays',
  'priority',
  'workItemType',
  'project',
  'team',
]

/**
 * Every layout the Team and Project lists save. The plan draws a timeline or a calendar, but a
 * view saved there as a table or a board still opens with its filters instead of a reset warning.
 */
const planTaskViewLayoutModes: readonly TaskViewLayoutMode[] = ['table', 'board', 'gantt', 'calendar']

/**
 * Picks the saved views a plan scope uses: the Team list's for the Team, the Project list's for a
 * Project, and the viewer's own for "mine", so a view saved on the old lists opens on the plan.
 *
 * @param scope - Plan scope shown now.
 * @returns The surface and scope of the saved views.
 */
export function resolvePlanTaskViewTarget(scope: PlanScope): PlanTaskViewTarget {
  switch (scope.kind) {
    case 'mine':
      return { surface: 'my-tasks', scope: { kind: 'viewer' } }
    case 'team':
      return { surface: 'team', scope: { kind: 'team', teamId: scope.teamId } }
    case 'project':
      return { surface: 'project', scope: { kind: 'project', projectId: scope.projectId, teamId: scope.teamId } }
  }
}

/**
 * Creates the plan's own view: no filters, on the timeline, without completed Work Items, as the
 * plan opened before saved views.
 *
 * @param target - Surface and scope of the view.
 * @returns The built-in definition.
 */
export function createPlanBuiltInTaskViewDefinition(target: PlanTaskViewTarget): TaskViewDefinition {
  const definition = createBuiltInTaskViewDefinition(target.surface, target.scope, 'gantt')
  return {
    ...definition,
    layout: {
      ...definition.layout,
      displayOptions: { ...definition.layout.displayOptions, showCompleted: false },
    },
  }
}

/**
 * Lists what a plan view may refer to, matching the Team and Project lists, so a view saved there
 * keeps its status, type, and custom-field filters on the plan.
 *
 * @param teamId - Team whose configuration defines the statuses and custom fields, if any.
 * @param configuration - That Team's Work Item configuration, once read.
 * @returns The capabilities passed to the saved-view controller.
 */
export function createPlanTaskViewCapabilities(
  teamId: string | undefined,
  configuration: WorkItemConfiguration | undefined,
): PlanTaskViewCapabilities {
  const customFields = configuration?.customFields ?? []
  const customFieldIds = customFields.map((field) => `custom:${field.id}`)
  const fields = [...planTaskViewBuiltInFields, ...customFieldIds]
  const workflowStatuses: TaskViewWorkflowStatusFilter[] = teamId && configuration
    ? resolveWorkItemTypeWorkflowStatuses(configuration).map(({ status, workItemTypeId }) => ({
        statusId: status.id,
        teamId,
        workItemTypeId,
      }))
    : []
  return {
    columns: [
      ...planTaskViewBuiltInFields,
      'baselineEndDelayDays',
      ...WORK_ITEM_EFFORT_COLUMN_FIELDS,
      ...(customFields.length > 0 ? ['customFields'] : []),
      ...customFieldIds,
    ],
    fields,
    sortFields: [...fields, ...WORK_ITEM_EFFORT_COLUMN_FIELDS],
    layoutModes: planTaskViewLayoutModes,
    requiredColumns: ['title'],
    workflowStatuses,
  }
}

/**
 * Reads whether a view keeps completed Work Items in the plan.
 *
 * @param definition - Effective view.
 * @returns Whether completed Work Items are shown.
 */
export function readPlanIncludeCompleted(definition: TaskViewDefinition): boolean {
  return definition.layout.displayOptions.showCompleted ?? true
}

/**
 * Decides whether the plan reads closed (completed and canceled) Work Items for a view. The plan's
 * own switch covers both, but a view saved on a list that hides completed Work Items can still ask
 * for canceled ones by category or by status, so those views read them too and the view's filters
 * pick what shows.
 *
 * @param definition - Effective view.
 * @returns Whether closed Work Items are read.
 */
export function readPlanIncludeClosed(definition: TaskViewDefinition): boolean {
  return readPlanIncludeCompleted(definition) ||
    Boolean(definition.filters.workflowCategories?.includes('canceled')) ||
    (definition.filters.workflowStatuses?.length ?? 0) > 0
}

/**
 * Sets whether a view keeps completed Work Items in the plan.
 *
 * @param definition - Effective view.
 * @param includeCompleted - Whether completed Work Items are shown.
 * @returns The changed view.
 */
export function writePlanIncludeCompleted(definition: TaskViewDefinition, includeCompleted: boolean): TaskViewDefinition {
  return {
    ...definition,
    layout: {
      ...definition.layout,
      displayOptions: { ...definition.layout.displayOptions, showCompleted: includeCompleted },
    },
  }
}

/**
 * Describes the part of a view that decides which Work Items the plan shows: its filters and the
 * completed, sub-item, and archived display switches. Columns, sorting, and the layout are left out,
 * so another member updating those on a shared view does not change what the plan shows.
 *
 * @param definition - Effective view.
 * @returns A stable key of the view's row selection.
 */
export function createPlanTaskViewRowsKey(definition: TaskViewDefinition): string {
  const { showArchived, showCompleted, showSubItems } = definition.layout.displayOptions
  return JSON.stringify({
    filters: definition.filters,
    showArchived: showArchived ?? false,
    showCompleted: showCompleted ?? true,
    showSubItems: showSubItems ?? true,
  })
}

/**
 * Checks whether a view narrows the plan with any filter, including ones the plan's filter bar
 * does not show, such as a date range saved on another screen.
 *
 * @param definition - Effective view.
 * @returns Whether some filter is set.
 */
export function hasPlanTaskViewFilters(definition: TaskViewDefinition): boolean {
  return Object.values(definition.filters).some((value) =>
    value !== undefined && value !== false && value !== '' && !(Array.isArray(value) && value.length === 0)
  )
}

/**
 * Removes every filter of a view and keeps its layout.
 *
 * @param definition - Effective view.
 * @returns The view without filters.
 */
export function clearPlanTaskViewFilters(definition: TaskViewDefinition): TaskViewDefinition {
  return { ...definition, filters: {} }
}

/**
 * Drops the saved-view selection and its temporary changes from the URL. A view belongs to one
 * scope, so switching the scope starts from that scope's default view.
 *
 * @param searchParams - Current URL query.
 * @returns A copy without the view parameters.
 */
export function removePlanTaskViewParams(searchParams: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(searchParams)
  next.delete(TASK_VIEW_ID_PARAMETER)
  next.delete(TASK_VIEW_OVERRIDE_PARAMETER)
  next.delete(TASK_VIEW_URL_VERSION_PARAMETER)
  return next
}

/** Person a plan filter can keep the Work Items of. */
export type PlanAssigneeOption = {
  /** Assignee user ID the filter matches. */
  value: string
  /** Name shown in the filter. */
  label: string
}

/**
 * Lists the assignees of the scope's Work Items, so the filter offers only people with work in it.
 *
 * @param workItems - Work Items of the scope, before filters.
 * @returns One option per assignee, sorted by name.
 */
export function createPlanAssigneeOptions(workItems: readonly CanonicalWorkItem[]): PlanAssigneeOption[] {
  const byValue = new Map<string, PlanAssigneeOption>()
  for (const workItem of workItems) {
    const value = workItem.assigneeUserId
    if (!value || byValue.has(value)) continue
    byValue.set(value, { value, label: workItem.assigneeName || workItem.assigneeEmail || value })
  }
  return [...byValue.values()].sort((first, second) => first.label.localeCompare(second.label))
}
