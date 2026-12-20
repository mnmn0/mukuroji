import {
  createSearchWorkItemTypeKey,
  type TaskViewDefinition,
  type WorkItemConfiguration,
} from '@mukuroji/contracts'
import { useId, useMemo, useState } from 'react'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import {
  projectStateToTaskViewDefinition,
  taskViewDefinitionToProjectState,
} from '../../../task-views/model/taskViewSurfaceState'
import {
  resolveDueDateFilterLabelKey,
  taskDueDateFilters,
  taskPriorities,
  type DueDateFilter,
  type PriorityFilter,
  type TaskScreenViewState,
} from '../../../tasks/model/taskView'
import {
  createWorkItemTypeWorkflowStatusKey,
  resolveWorkItemTypes,
  resolveWorkItemTypeWorkflowStatuses,
} from '../../../work-items/model/workItemDisplay'
import { WorkItemDefinitionFilters } from '../../../work-items/ui/WorkItemDefinitionFilters'
import type { WorkItemPersonOption } from '../../../work-items/ui/WorkItemFieldsEditor'
import { hasPlanTaskViewFilters, type PlanAssigneeOption } from '../model/planTaskView'

/** Props of {@link PlanFilters}. */
export type PlanFiltersProps = {
  /** Effective view whose filters are shown. */
  definition: TaskViewDefinition
  /** Applies a changed view. */
  onChange: (definition: TaskViewDefinition) => void
  /** Removes every filter, including ones this bar does not show. */
  onClear: () => void
  /** Team whose statuses and Work Item Types are offered; none in the viewer's own scope. */
  teamId?: string
  /** That Team's Work Item configuration, once read. */
  configuration?: WorkItemConfiguration
  /** Assignees of the scope's Work Items. */
  assigneeOptions: readonly PlanAssigneeOption[]
  /** Workspace members a person custom field can be filtered by. */
  personOptions?: readonly WorkItemPersonOption[]
  /** Display locale, for the category and custom-field filters. */
  locale: Locale
  /** Translation function for the current locale. */
  t: (key: MessageKey) => string
  /**
   * Whether the filters wait for the saved view to be read. A change made before then would replace
   * the view's own filters instead of adding to them, so the bar is disabled meanwhile.
   */
  disabled?: boolean
}

/**
 * Renders the plan's filters: keyword, status, assignee, due date, priority, Work Item Type,
 * status category, and one custom field, the same ones the Project list saves in a view.
 *
 * Each select shows the first value a view keeps; a view saved elsewhere with more values or
 * other filters still applies them, and the clear button removes all of them.
 *
 * @param props - View, options, and change callbacks.
 * @returns The filter bar.
 */
export function PlanFilters({
  definition,
  onChange,
  onClear,
  teamId,
  configuration,
  assigneeOptions,
  personOptions,
  locale,
  t,
  disabled = false,
}: PlanFiltersProps) {
  const id = useId()
  const state = taskViewDefinitionToProjectState(definition)
  // The view keeps the keyword trimmed and reaches the URL a moment later, so while the box has
  // focus it shows what was typed (a space between words included), and the view's keyword after.
  const [keywordDraft, setKeywordDraft] = useState<string | undefined>(undefined)
  const keyword = keywordDraft ?? state.searchQuery
  const statusOptions = useMemo(
    () => teamId && configuration
      ? resolveWorkItemTypeWorkflowStatuses(configuration).map(({ status, workItemTypeId }) => ({
          value: createWorkItemTypeWorkflowStatusKey(teamId, workItemTypeId, status.id),
          label: status.name,
          workItemTypeId,
        }))
      : [],
    [configuration, teamId],
  )
  const workItemTypes = useMemo(
    () => teamId && configuration
      ? resolveWorkItemTypes(configuration).map((type) => ({ value: createSearchWorkItemTypeKey(teamId, type.id), label: type.name }))
      : [],
    [configuration, teamId],
  )
  // A status name can repeat across Work Item Types, so the type is added when there are several.
  const typeNames = new Map(workItemTypes.map((type) => [type.value, type.label]))
  /**
   * Labels a status choice, prefixed with its Work Item Type's name when the Team has several types,
   * so two statuses of the same name can be told apart.
   *
   * @param option - Status choice of the Team configuration.
   * @returns The text shown for the choice.
   */
  const labelStatus = (option: (typeof statusOptions)[number]) => workItemTypes.length > 1 && teamId
    ? `${typeNames.get(createSearchWorkItemTypeKey(teamId, option.workItemTypeId)) ?? option.workItemTypeId} · ${option.label}`
    : option.label

  /** Applies one changed field of the filter state. */
  const change = (patch: Partial<TaskScreenViewState>) => {
    onChange(projectStateToTaskViewDefinition(definition, { ...state, ...patch }))
  }

  const selectClass = 'workbench-input h-9 min-w-0 px-3 text-sm text-[var(--workbench-text)]'
  const labelClass = 'grid min-w-[150px] gap-1 text-xs font-semibold text-[var(--workbench-muted)] max-[980px]:min-w-0 max-[980px]:flex-1'

  return (
    <fieldset
      aria-label={t('plan.filters.label')}
      className="workbench-toolbar m-0 flex min-w-0 flex-wrap items-end gap-2 border-0 px-3 py-2"
      data-testid="plan-filters"
      disabled={disabled}
    >
      <label className={labelClass} htmlFor={`${id}-keyword`}>
        {t('plan.filters.keyword')}
        <input
          className={selectClass}
          data-testid="plan-filter-keyword"
          id={`${id}-keyword`}
          onBlur={() => setKeywordDraft(undefined)}
          onChange={(event) => {
            setKeywordDraft(event.target.value)
            change({ searchQuery: event.target.value })
          }}
          onFocus={() => setKeywordDraft(state.searchQuery)}
          placeholder={t('tasks.search')}
          type="search"
          value={keyword}
        />
      </label>
      {statusOptions.length > 0 ? (
        <label className={labelClass}>
          {t('tasks.filter.status')}
          <select
            className={selectClass}
            data-testid="plan-filter-status"
            onChange={(event) => change({ statusFilter: event.target.value })}
            value={state.statusFilter}
          >
            <option value="all">{t('tasks.filter.statusAll')}</option>
            {statusOptions.map((option) => (
              <option key={option.value} value={option.value}>{labelStatus(option)}</option>
            ))}
            {state.statusFilter !== 'all' && !statusOptions.some((option) => option.value === state.statusFilter)
              ? <option value={state.statusFilter}>{t('plan.filters.other')}</option>
              : null}
          </select>
        </label>
      ) : null}
      <label className={labelClass}>
        {t('tasks.filter.assignee')}
        <select
          className={selectClass}
          data-testid="plan-filter-assignee"
          onChange={(event) => change({ assigneeFilter: event.target.value })}
          value={state.assigneeFilter}
        >
          <option value="all">{t('tasks.filter.assigneeAll')}</option>
          {assigneeOptions.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
          {state.assigneeFilter !== 'all' && !assigneeOptions.some((option) => option.value === state.assigneeFilter)
            ? <option value={state.assigneeFilter}>{state.assigneeFilter}</option>
            : null}
        </select>
      </label>
      <label className={labelClass}>
        {t('tasks.filter.dueDate')}
        <select
          className={selectClass}
          data-testid="plan-filter-due-date"
          onChange={(event) => {
            const next = taskDueDateFilters.find((filter) => filter === event.target.value)
            if (next) change({ dueDateFilter: next satisfies DueDateFilter })
          }}
          value={state.dueDateFilter}
        >
          {taskDueDateFilters.map((filter) => (
            <option key={filter} value={filter}>{t(resolveDueDateFilterLabelKey(filter))}</option>
          ))}
        </select>
      </label>
      <label className={labelClass}>
        {t('tasks.filter.priority')}
        <select
          className={selectClass}
          data-testid="plan-filter-priority"
          onChange={(event) => {
            const value = event.target.value
            const next: PriorityFilter | undefined = value === 'all' ? 'all' : taskPriorities.find((priority) => priority === value)
            if (next) change({ priorityFilter: next })
          }}
          value={state.priorityFilter}
        >
          <option value="all">{t('tasks.filter.priorityAll')}</option>
          {taskPriorities.map((priority) => (
            <option key={priority} value={priority}>{t(`tasks.priority.${priority}`)}</option>
          ))}
        </select>
      </label>
      {workItemTypes.length > 1 ? (
        <label className={labelClass}>
          {t('tasks.filter.workItemType')}
          <select
            className={selectClass}
            data-testid="plan-filter-work-item-type"
            onChange={(event) => change({ workItemTypeFilter: event.target.value })}
            value={state.workItemTypeFilter}
          >
            <option value="all">{t('tasks.filter.workItemTypeAll')}</option>
            {workItemTypes.map((type) => (
              <option key={type.value} value={type.value}>{type.label}</option>
            ))}
            {state.workItemTypeFilter !== 'all' && !workItemTypes.some((type) => type.value === state.workItemTypeFilter)
              ? <option value={state.workItemTypeFilter}>{t('plan.filters.other')}</option>
              : null}
          </select>
        </label>
      ) : null}
      <WorkItemDefinitionFilters
        {...(configuration ? { configuration } : {})}
        idPrefix="plan"
        locale={locale}
        onChange={(definitionFilter) => change({ definitionFilter })}
        {...(personOptions ? { personOptions } : {})}
        value={state.definitionFilter}
      />
      {hasPlanTaskViewFilters(definition) ? (
        <button
          className="min-h-[44px] px-3 text-sm font-semibold text-[var(--workbench-text)]"
          data-testid="plan-filter-clear"
          onClick={onClear}
          type="button"
        >
          {t('plan.filters.clear')}
        </button>
      ) : null}
    </fieldset>
  )
}
