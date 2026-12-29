import type { CanonicalWorkItem, TaskViewDefinition, WorkItemConfiguration } from '@mukuroji/contracts'
import { useCallback, useMemo } from 'react'
import { useTaskViewController, type TaskViewController } from '../../../task-views/mutations/useTaskViewController'
import { filterTasksByTaskViewDefinition, taskViewDefinitionRequiresArchivedItems } from '../../../task-views/model/taskViewSurfaceState'
import type { Locale, MessageKey } from '../../../shared/i18n/i18n'
import { matchesTeamIssueKeyword } from '../../../issues/model/teamIssueDisplay'
import type { ProjectDirectoryTeam } from '../../../projects/api'
import { matchesProjectTaskKeyword } from '../../../tasks/model/taskView'
import { useWorkItemConfiguration } from '../../../work-items/queries/useWorkItemConfigurations'
import type { PlanScope } from '../model/planRows'
import {
  clearPlanTaskViewFilters,
  createPlanBuiltInTaskViewDefinition,
  createPlanTaskViewCapabilities,
  hasPlanTaskViewFilters,
  readPlanIncludeClosed,
  readPlanIncludeCompleted,
  resolvePlanTaskViewTarget,
  writePlanIncludeCompleted,
} from '../model/planTaskView'

/** Inputs of {@link usePlanTaskView}. */
export type PlanTaskViewOptions = {
  /** Bearer token of the current session. */
  accessToken: string | undefined
  /** Plan scope shown now; it picks the saved views. */
  scope: PlanScope
  /** Whether the saved views and the Team configuration may be read. */
  enabled: boolean
  /** Current URL query, which holds the selected view and its temporary changes. */
  searchParams: URLSearchParams
  /** Writes the next URL query. */
  onSearchParamsChange: (searchParams: URLSearchParams) => void
  /** Display locale, for matching a keyword against custom-field values. */
  locale: Locale
  /** Names of people by email, for matching a keyword against person fields. */
  personLabels: Readonly<Record<string, string>>
  /** Translation function, for matching a keyword against priority names. */
  t: (key: MessageKey) => string
  /** Team of the page, for matching a Team view's keyword against Project names as the Team list does. */
  team?: ProjectDirectoryTeam
}

/** Saved view of the plan and what it does to the plan's lines. */
export type PlanTaskView = {
  /** Saved-view controller of the scope, for the view toolbar. */
  controller: TaskViewController
  /** Effective view after temporary changes. */
  definition: TaskViewDefinition
  /** Applies a changed view as a temporary change of the selected one. */
  changeDefinition: (definition: TaskViewDefinition) => void
  /** Whether completed Work Items stay in the plan. */
  includeCompleted: boolean
  /** Whether the plan reads closed Work Items, including canceled ones a view filters for. */
  includeClosed: boolean
  /** Changes whether completed Work Items stay in the plan. */
  changeIncludeCompleted: (includeCompleted: boolean) => void
  /** Whether some filter of the view is set. */
  filtered: boolean
  /** Removes every filter of the view. */
  clearFilters: () => void
  /** Keeps the Work Items the view's filters let through; stable while the view is unchanged. */
  selectWorkItems: (workItems: readonly CanonicalWorkItem[]) => readonly CanonicalWorkItem[]
  /** Team whose statuses and types the filters offer; none in the viewer's own scope. */
  teamId?: string
  /** That Team's Work Item configuration, once read. */
  configuration?: WorkItemConfiguration
  /** Whether archived Work Items are read too, because the view shows them. */
  includeArchived: boolean
  /**
   * Whether the Team configuration could not be read. Saved views stay closed meanwhile, as their
   * status and custom-field filters cannot be checked, and the plan shows the built-in view.
   */
  configurationUnavailable: boolean
  /**
   * Whether the latest read of the Team configuration failed, even when an earlier read is still
   * held. Settings that must be current, such as how progress is counted, are not taken from it then.
   */
  configurationReadFailed: boolean
  /** Reads the Team configuration again. */
  retryConfiguration: () => void
  /**
   * Errors of the Team configuration and saved-view reads, for the page's session handling, so an
   * expired or ended session there leads to sign-in as a failed plan read does.
   */
  sessionErrors: readonly unknown[]
  /** Whether the view is known, so the plan reads with the view's completed setting. */
  ready: boolean
  /**
   * Whether the view's filters may be changed. They wait until the saved views are read: a change
   * made before, or while a read has failed, would be written against the built-in view and replace
   * the linked or default view once it arrives.
   */
  editable: boolean
  /**
   * Whether the shown rows are the ones the view selects, so they may leave the screen as files or
   * print. It is false while the view is unknown or the built-in view stands in for a linked or
   * default view that could not be opened; a failed re-read of views already read keeps it true.
   */
  settled: boolean
}

/**
 * Connects the plan to saved views: the Team list's views on the Team scope, the Project list's on
 * a Project, and the viewer's own on "mine". The view's filters narrow the plan's lines and its
 * "show completed" option decides whether completed Work Items are read.
 *
 * @param options - Session, scope, and URL.
 * @returns The view, its controller, and the plan's filter.
 */
export function usePlanTaskView(options: PlanTaskViewOptions): PlanTaskView {
  const target = useMemo(() => resolvePlanTaskViewTarget(options.scope), [options.scope])
  const teamId = options.scope.kind === 'mine' ? undefined : options.scope.teamId
  const configurationQuery = useWorkItemConfiguration(options.accessToken, teamId, options.enabled)
  const configuration = configurationQuery.data?.configuration
  // The statuses and custom fields a Team view filters by are known only from the configuration,
  // so its views wait for it; a view read without it would lose those filters, and saving it would
  // keep them lost. A failed read keeps the views closed until a retry succeeds.
  const configurationReady = !teamId || Boolean(configuration)
  const configurationUnavailable = Boolean(teamId) && !configuration && Boolean(configurationQuery.error)
  const builtInDefinition = useMemo(() => createPlanBuiltInTaskViewDefinition(target), [target])
  const capabilities = useMemo(() => createPlanTaskViewCapabilities(teamId, configuration), [configuration, teamId])
  const controller = useTaskViewController({
    accessToken: options.accessToken,
    builtInDefinition,
    capabilities,
    enabled: options.enabled && configurationReady,
    onSearchParamsChange: options.onSearchParamsChange,
    scope: target.scope,
    searchParams: options.searchParams,
    surface: target.surface,
  })
  const { effectiveDefinition: definition, setEffectiveDefinition } = controller
  const { locale, personLabels, t, team } = options
  const teamScoped = options.scope.kind === 'team'
  // A keyword also matches the status, type, priority, due date, and custom-field values the lists
  // show, with the matcher of the list that owns the view, so a view saved there keeps the same
  // tasks here: the Team list also matches Project names.
  const selectWorkItems = useCallback(
    (workItems: readonly CanonicalWorkItem[]) => filterTasksByTaskViewDefinition(workItems, definition, {
      keywordMatcher: (workItem, keyword) => teamScoped
        ? matchesTeamIssueKeyword(workItem, keyword, team, configuration, locale, personLabels, t)
        : matchesProjectTaskKeyword(workItem, keyword, configuration, {}, locale, personLabels, t),
    }),
    [configuration, definition, locale, personLabels, t, team, teamScoped],
  )

  return {
    controller,
    definition,
    changeDefinition: setEffectiveDefinition,
    includeCompleted: readPlanIncludeCompleted(definition),
    includeClosed: readPlanIncludeClosed(definition),
    changeIncludeCompleted: (includeCompleted) => setEffectiveDefinition(writePlanIncludeCompleted(definition, includeCompleted)),
    filtered: hasPlanTaskViewFilters(definition),
    clearFilters: () => setEffectiveDefinition(clearPlanTaskViewFilters(definition)),
    selectWorkItems,
    ...(teamId ? { teamId } : {}),
    ...(configuration ? { configuration } : {}),
    includeArchived: taskViewDefinitionRequiresArchivedItems(definition),
    configurationUnavailable,
    configurationReadFailed: Boolean(teamId) && Boolean(configurationQuery.error),
    retryConfiguration: () => void configurationQuery.mutate(),
    sessionErrors: [configurationQuery.error, controller.loadError],
    ready: options.enabled && (configurationReady || configurationUnavailable) && !controller.isLoading,
    editable: options.enabled && configurationReady && !controller.isLoading && !controller.loadFailed,
    settled: options.enabled && configurationReady && !controller.isLoading && !controller.standingIn,
  }
}
