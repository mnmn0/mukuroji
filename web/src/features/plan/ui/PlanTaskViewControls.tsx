import type { TaskViewDefinition, WorkItemConfiguration } from '@mukuroji/contracts'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import type { TaskViewController } from '../../../task-views/mutations/useTaskViewController'
import { taskViewDefinitionToPresentationSettings } from '../../../task-views/model/taskViewSurfaceState'
import { TaskViewToolbar, type TaskViewTeamOption } from '../../../task-views/ui/TaskViewToolbar'
import { createTaskViewOption, formatTaskViewMigrationWarning } from '../../../task-views/ui/taskViewToolbarAdapter'
import type { PlanAssigneeOption } from '../model/planTaskView'
import type { WorkItemPersonOption } from '../../../work-items/ui/WorkItemFieldsEditor'
import { PlanFilters } from './PlanFilters'

/** Props of {@link PlanTaskViewControls}. */
export type PlanTaskViewControlsProps = {
  /** Saved-view controller of the scope shown now. */
  controller: TaskViewController
  /** Effective view after temporary changes. */
  definition: TaskViewDefinition
  /** Applies a changed view. */
  onDefinitionChange: (definition: TaskViewDefinition) => void
  /** Removes every filter of the view. */
  onClearFilters: () => void
  /** Teams a view may be shared with, already narrowed to the ones the viewer may write. */
  teams: readonly TaskViewTeamOption[]
  /** Team whose statuses and Work Item Types the filters offer; none in the viewer's own scope. */
  teamId?: string
  /** That Team's Work Item configuration, once read. */
  configuration?: WorkItemConfiguration
  /** Assignees of the scope's Work Items. */
  assigneeOptions: readonly PlanAssigneeOption[]
  /** Workspace members a person custom field can be filtered by. */
  personOptions?: readonly WorkItemPersonOption[]
  /** Whether the Team configuration could not be read, so saved views stay closed. */
  configurationUnavailable?: boolean
  /** Reads the Team configuration again. */
  onRetryConfiguration?: () => void
  /** Whether the Workspace members could not be read, so people cannot be filtered by name. */
  membersUnavailable?: boolean
  /** Reads the Workspace members again. */
  onRetryMembers?: () => void
  /** Display locale. */
  locale: Locale
  /** Translation function for the current locale. */
  t: (key: MessageKey) => string
  /** Whether the filters wait for the saved view to be read. */
  filtersDisabled?: boolean
}

/**
 * Renders the plan's saved views and filters: picking, saving, sharing, and making a view the
 * default, then the filters the view keeps.
 *
 * The plan draws its own columns, so the view toolbar offers only the saved-view lifecycle.
 *
 * @param props - Controller, view, and filter options.
 * @returns The view toolbar and the filter bar.
 */
export function PlanTaskViewControls({
  controller,
  definition,
  onDefinitionChange,
  onClearFilters,
  teams,
  teamId,
  configuration,
  assigneeOptions,
  personOptions,
  configurationUnavailable = false,
  onRetryConfiguration,
  membersUnavailable = false,
  onRetryMembers,
  locale,
  t,
  filtersDisabled = false,
}: PlanTaskViewControlsProps) {
  return (
    <div className="grid gap-2" data-testid="plan-views">
      {configurationUnavailable ? (
        <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-views-configuration-error" role="status">
          <span>{t('plan.views.configurationError')}</span>
          {onRetryConfiguration ? (
            <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" onClick={onRetryConfiguration} type="button">
              {t('plan.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
      {membersUnavailable ? (
        <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-views-members-error" role="status">
          <span>{t('plan.views.membersError')}</span>
          {onRetryMembers ? (
            <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" onClick={onRetryMembers} type="button">
              {t('plan.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
      {controller.loadFailed ? (
        <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-views-load-error" role="status">
          <span>{t('plan.views.loadError')}</span>
          <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" onClick={controller.retryLoad} type="button">
            {t('plan.retry')}
          </button>
        </div>
      ) : null}
      <TaskViewToolbar
        builtInName={t('plan.views.builtIn')}
        canManageShared={controller.canManageShared}
        canSetProjectDefault={controller.canSetProjectDefault}
        canSetTeamDefault={controller.canSetTeamDefault}
        canWrite={controller.canWrite}
        columnOptions={[]}
        {...(controller.errorMessage && !controller.loadFailed ? { errorMessage: controller.errorMessage } : {})}
        groupOptions={[]}
        isDirty={controller.isDirty}
        isSaving={controller.isSaving}
        migrationWarnings={controller.migrationWarnings.map(formatTaskViewMigrationWarning)}
        onCopyLink={controller.copyPermalink}
        onDelete={controller.deleteView}
        onDuplicate={controller.duplicateView}
        onPatchPreference={controller.patchPreference}
        onReset={controller.resetOverrides}
        onSaveAs={controller.saveAs}
        onSelectView={controller.selectView}
        onSettingsChange={() => undefined}
        onUpdate={controller.updateActiveView}
        {...(controller.activeSavedView ? { selectedView: createTaskViewOption(controller.activeSavedView) } : {})}
        settings={taskViewDefinitionToPresentationSettings(definition)}
        supportsSettings={false}
        t={t}
        teams={teams}
        views={controller.views.map(createTaskViewOption)}
      />
      <PlanFilters
        assigneeOptions={assigneeOptions}
        {...(configuration ? { configuration } : {})}
        definition={definition}
        disabled={filtersDisabled}
        locale={locale}
        onChange={onDefinitionChange}
        onClear={onClearFilters}
        {...(personOptions ? { personOptions } : {})}
        {...(teamId ? { teamId } : {})}
        t={t}
      />
    </div>
  )
}
