import type {
  BulkOperation,
  CanonicalWorkItem,
  WorkItemConfiguration,
  WorkItemScheduleChangePreview,
  WorkItemScheduleOperation,
  WorkspaceWeekStartDay,
} from '@mukuroji/contracts'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref } from 'react'
import type { WorkItemHierarchyMoveDirection } from '../../../work-items/model/workItemHierarchy'
import type { PlanHierarchyMove } from '../mutations/usePlanHierarchyMove'
import {
  createBulkItemIdentity,
  updateBulkItemSelection,
  type BulkOperationSelection,
} from '../../../bulk-operations/model/bulkOperation'
import type { PlanBulkHandlers } from '../mutations/usePlanBulkEdit'
import { PlanOutputButtons, type PlanViewUnsettled } from './PlanOutputButtons'
import { BulkOperationToolbar, type BulkOperationProjectOption } from '../../../bulk-operations/ui/BulkOperationToolbar'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { resolveWorkItemAssignee } from '../../../work-items/model/workItemDisplay'
import {
  addDays,
  countDaysBetween,
  createPlanScopeKey,
  isPlanRowEditable,
  placePlanBar,
  planScopeKinds,
  resolvePlanWindow,
  type PlanActualRange,
  type PlanDateRange,
  type PlanPendingChange,
  type PlanRow,
  type PlanScope,
  type PlanRowsState,
  type PlanScopeKind,
} from '../model/planRows'
import { releaseFinishedPlanBulkSelection, type PlanBulkSelection } from '../model/planBulkSelection'
import {
  applyPlanBarDraft,
  canResizePlanBar,
  checkPlanPlaceDate,
  createPlanPlaceBarOperation,
  createPlanScheduleOperation,
  pixelsToPlanDays,
  widenPlanWindowForEditing,
  type PlanBarDraft,
  type PlanBarEditKind,
} from '../model/planScheduleEdit'
import { TeamIssuesApiError } from '../../../issues/api/errors'
import { PlanSchedulePreviewStaleError, type PlanScheduleChange } from '../mutations/usePlanScheduleChange'
import { planLayouts, type PlanLayout } from '../model/planCalendar'
import { fillPlanText } from '../model/planExport'
import { PlanCalendar } from './PlanCalendar'
import { PlanDependencyArrows } from './PlanDependencyArrows'
import { PlanDisplayControls, PlanProgressLine, PlanProgressSummary, PlanTimelineColumns } from './PlanTimelineDisplay'
import {
  createPlanTimelineScale,
  defaultPlanDisplay,
  describePlanProgressStanding,
  listPlanNonWorkingDates,
  placePlanProgressPoint,
  resolvePlanRowProgress,
  type PlanDisplay,
} from '../model/planDisplay'
import {
  createPlanRowDependencyKey,
  listPlanDependencyArrows,
  listPlanDependencyEndpoints,
} from '../model/planDependencies'
import type { PlanDependencies } from '../mutations/usePlanDependencies'
import {
  createWorkItemDependencySummaries,
  type WorkItemDependencySummary,
} from '../../../work-items/model/workItemDependencies'
import { WorkItemDependencyChips } from '../../../work-items/ui/WorkItemDependencyChips'
import { WorkItemDependencyPanel } from '../../../work-items/ui/WorkItemDependencyPanel'
import { resolveTaskScheduleEndDate, resolveTaskScheduleStartDate } from '../../../tasks/model/taskSchedule'
import { formatTaskScheduleVariance } from '../../../tasks/model/taskActualDates'

/** Translation function used by the plan. */
type PlanTranslator = (key: MessageKey) => string

/** Project the scope switch can pick. */
export type PlanProjectOption = {
  /** Project ID. */
  id: string
  /** Project name. */
  name: string
}

/** Bulk changes to the selected lines of the plan: status, priority, assignee, Project, or archive. */
export type PlanBulkEdit = {
  /** Workspace the bulk requests are scoped to. */
  workspaceId: string
  /** Preview, apply, retry, and undo of a bulk operation. */
  handlers: PlanBulkHandlers
  /** Projects the selected lines can be moved to; none hides the move. */
  projectOptions: readonly BulkOperationProjectOption[]
  /** Reports whether an apply whose answer never arrived is kept, so the page can guard leaving it. */
  onUnconfirmedApplyChange?: (unconfirmed: boolean) => void
  /**
   * Whether the viewer may change Work Items now; defaults to `true`. A page keeps the bulk edit
   * with `false` while an apply's answer is unknown and the viewer has lost the right to edit, so
   * the request is still there to send again once the right comes back.
   */
  writable?: boolean
}

/** Props of {@link PlanView}. */
export type PlanViewProps = {
  /** Scope shown now. */
  scope: PlanScope
  /** Changes the scope; without it the scope switch is hidden, as on a Project's plan tab. */
  onScopeChange?: (scope: PlanScope) => void
  /** Team whose Team and Project scopes the switch offers. */
  teamId: string
  /** Projects of the Team the viewer can open. */
  projects: readonly PlanProjectOption[]
  /** Plan lines and their load state. */
  plan: PlanRowsState
  /** Whether completed and canceled Work Items stay in the plan. */
  includeCompleted: boolean
  /** Changes whether completed Work Items stay in the plan. */
  onIncludeCompletedChange: (includeCompleted: boolean) => void
  /** Whether "Include completed" waits for the saved view to be read, as the filters do. */
  includeCompletedDisabled?: boolean
  /** Opens one Work Item. */
  onOpenWorkItem: (workItem: CanonicalWorkItem) => void
  /** Starts a new Work Item in the scope; without it the create button is hidden. */
  onCreate?: () => void
  /** Opens the create form for a Work Item over two days picked on the calendar. */
  onCreateRange?: (startDate: string, endDate: string) => void
  /** Short "Team · Project" text of a Work Item, shown when the scope spans Projects. */
  describeWorkItem?: (workItem: CanonicalWorkItem) => string | undefined
  /**
   * Moves and resizes bars, with a server preview before the change is applied; without it the
   * bars are drawn only.
   */
  scheduleChange?: PlanScheduleChange
  /**
   * Selects lines with a checkbox and changes them together, with a server preview first; without
   * it the lines have no checkbox.
   */
  bulkEdit?: PlanBulkEdit
  /**
   * Moves lines in their Team's WBS with Alt+Shift and the arrow keys; without it the WBS can only
   * be read. Lines move only where the plan keeps the WBS order, so not across Teams.
   */
  hierarchyMove?: PlanHierarchyMove
  /** Whether the plan is drawn on a timeline or on a month calendar; the timeline when omitted. */
  layout?: PlanLayout
  /** Switches the layout; without it the layout switch is hidden. */
  onLayoutChange?: (layout: PlanLayout) => void
  /** Day the Workspace week starts on, for the calendar; Monday when omitted. */
  weekStartDay?: WorkspaceWeekStartDay
  /** Saved views and filters, shown under the scope switch; none on a plan without views. */
  viewControls?: ReactNode
  /**
   * Why the lines shown are the built-in view standing in for a saved view that could not be
   * opened, when they are. Exports and printing wait for the saved view, so nothing leaves with
   * lines it would hide.
   */
  viewUnsettled?: PlanViewUnsettled
  /**
   * Name of the view the lines come from, printed and drawn into the image title and given to the
   * table files, so a reader can tell a filtered plan from the whole one; the built-in plan's name
   * when omitted.
   */
  viewName?: string
  /** Whether the view's filters were changed on the screen and not saved, which the output says. */
  viewChanged?: boolean
  /**
   * Removes the view's filters; given while some filter is set, so an empty plan says that the
   * filters hide its tasks and offers to clear them.
   */
  onClearFilters?: () => void
  /** Today as `YYYY-MM-DD`, marked on the timeline. */
  today: string
  /**
   * How the timeline is drawn: its scale, one-line lines, and the progress line; fitted to the
   * width with none of them when omitted.
   */
  display?: PlanDisplay
  /** Keeps a changed display in the view; without it the display controls are disabled. */
  onDisplayChange?: (display: PlanDisplay) => void
  /** First month of the Workspace fiscal year, where quarter columns start; January when omitted. */
  fiscalYearStartMonth?: number
  /** Tells whether a day is a working day, so the day scale shades the others; none shaded when omitted. */
  isWorkingDate?: (date: string) => boolean
  /**
   * Settings of a Work Item's Team that say how its progress is counted, for the progress line;
   * `null` while they are not read, which leaves the line without a rate. Every rate is unknown
   * when omitted.
   */
  progressConfigurationFor?: (workItem: CanonicalWorkItem) => Pick<WorkItemConfiguration, 'progressMode'> | null
  /**
   * Dependencies between Work Items: arrows between the bars, chips on the lines, and the list
   * where they are added, changed, and removed.
   */
  dependencies?: PlanDependencies
  /** Translation function for the current locale. */
  t: PlanTranslator
}

/**
 * Renders the plan: one line per Work Item with its WBS number, its planned bar, its baseline
 * bar, and changes awaiting approval, so all of them read on the same line.
 *
 * On a phone the table columns fold into the line and the timeline becomes a small bar under
 * the title.
 *
 * @param props - Scope, plan lines, and callbacks, including `onCreateRange` for creating a Work Item
 *   over days picked on the calendar.
 * @returns The scope switch, the legend, and the plan lines.
 */
export function PlanView({
  scope,
  onScopeChange,
  teamId,
  projects,
  plan,
  includeCompleted,
  onIncludeCompletedChange,
  includeCompletedDisabled = false,
  onOpenWorkItem,
  onCreate,
  onCreateRange,
  describeWorkItem,
  scheduleChange,
  bulkEdit,
  hierarchyMove,
  layout = 'timeline',
  onLayoutChange,
  weekStartDay = 1,
  viewControls,
  viewUnsettled,
  viewName,
  viewChanged = false,
  onClearFilters,
  today,
  display = defaultPlanDisplay,
  onDisplayChange,
  fiscalYearStartMonth = 1,
  isWorkingDate,
  progressConfigurationFor,
  dependencies,
  t,
}: PlanViewProps) {
  const projectSelectId = useId()
  // The plan lines' element, kept as state so the arrows drawn inside it measure once it is attached.
  const [rowsElement, setRowsElement] = useState<HTMLUListElement | null>(null)
  // Across Teams the lines are ordered by date, not by WBS, so a move there would not show.
  const movesInHierarchy = Boolean(hierarchyMove) && scope.kind !== 'mine'
  /**
   * Moves one line in its Team's WBS and, once the plan is read again, gives the focus back to the
   * line where it moved to, so the next move can follow; focus the person put elsewhere stays.
   *
   * @param row - Line to move.
   * @param direction - Indent, outdent, or a move among its siblings.
   */
  const moveInHierarchy = (row: PlanRow, direction: WorkItemHierarchyMoveDirection) => {
    if (!hierarchyMove) return
    const lines = rowsElement
    const key = createPlanRowDependencyKey(row)
    void hierarchyMove.move(row.workItem, direction).then((moved) => {
      if (!moved) return
      globalThis.requestAnimationFrame(() => {
        const active = document.activeElement
        if (active !== null && active !== document.body) return
        if (!lines?.isConnected) return
        lines.querySelector<HTMLElement>(`[data-plan-dependency-key="${CSS.escape(key)}"] [data-testid="plan-row-open"]`)?.focus()
      })
    })
  }
  // When the graph could not be read again, or is still being read after a change, the one held
  // may be older than the lines, so the chart leaves out its arrows and marks rather than judge
  // the new bars by the old graph.
  const dependencySnapshot = dependencies?.error || dependencies?.stale ? undefined : dependencies?.snapshot
  // The dependency list shows only beside the lines of the plan.
  const showDependencies = !plan.isLoading && !plan.error && plan.rows.length > 0
  const dependencySummaries = useMemo(() => createWorkItemDependencySummaries(dependencySnapshot), [dependencySnapshot])
  const dependencyArrows = useMemo(() => listPlanDependencyArrows(dependencySnapshot, plan.rows), [dependencySnapshot, plan.rows])
  const dependencyEndpoints = useMemo(() => listPlanDependencyEndpoints(plan.rows), [plan.rows])
  const planWindow = resolvePlanWindow(plan.rows, today)
  // A plan of lines with no dates still gets a timeline from today while it can be edited, so each
  // line can be given its first bar.
  const editableWindow = planWindow ?? (scheduleChange && plan.rows.length > 0 ? { startDate: today, endDate: addDays(today, 27) } : undefined)
  // Only a window drawn from saved dates is widened for editing; the four weeks from today stay as they are.
  const liveTimeline = planWindow && scheduleChange ? widenPlanWindowForEditing(planWindow) : editableWindow
  const [draft, setDraft] = useState<{ rowKey: string; revision: number; draft: PlanBarDraft }>()
  const [pending, setPending] = useState<PendingScheduleChange>()
  // Dates typed for lines with no dates, by scope, line, and revision, so they outlast a review of
  // another line, and a line given dates and cleared again starts empty.
  const [placeDates, setPlaceDates] = useState<Readonly<Record<string, string>>>({})
  const [calendarMonth, setCalendarMonth] = useState(() => today.slice(0, 7))
  const [frozenTimeline, setFrozenTimeline] = useState<PlanDateRange>()
  const changing = draft !== undefined || pending !== undefined

  // While a bar is being changed or reviewed the timeline keeps the scale it had when the change
  // began, so annotations that arrive meanwhile do not move the bars away from the pointer.
  if (changing && !frozenTimeline && liveTimeline) setFrozenTimeline(liveTimeline)
  if (!changing && frozenTimeline) setFrozenTimeline(undefined)
  const fittedTimeline = changing ? frozenTimeline ?? liveTimeline : liveTimeline
  // Printing fits the timeline to the paper, so a chosen scale applies to the screen alone.
  const [printing, setPrinting] = useState(false)
  // On a calendar scale the timeline widens to whole columns, keeps a fixed width per day, and
  // scrolls sideways; the bars are still placed by day, so they line up with the columns. The
  // columns are built again only when the range or the scale changes, as a long range on the day
  // scale is costly to lay out.
  const fittedStartDate = fittedTimeline?.startDate
  const fittedEndDate = fittedTimeline?.endDate
  const scaledTimeline = useMemo(
    () => fittedStartDate && fittedEndDate && layout === 'timeline' && !printing
      ? createPlanTimelineScale({ startDate: fittedStartDate, endDate: fittedEndDate }, display.scale, { weekStartDay, fiscalYearStartMonth })
      : undefined,
    [display.scale, fiscalYearStartMonth, fittedEndDate, fittedStartDate, layout, printing, weekStartDay],
  )
  const timeline = scaledTimeline?.range ?? fittedTimeline
  const nonWorkingDates = useMemo(
    () => scaledTimeline && isWorkingDate ? listPlanNonWorkingDates(scaledTimeline, isWorkingDate) : [],
    [isWorkingDate, scaledTimeline],
  )
  const progressPoints = useMemo(() => {
    if (!display.showsProgressLine) return undefined
    return new Map(plan.rows.map((row) => [
      createPlanRowDependencyKey(row),
      resolvePlanRowProgress(row.workItem, progressConfigurationFor?.(row.workItem) ?? null),
    ]))
  }, [display.showsProgressLine, plan.rows, progressConfigurationFor])
  const sectionRef = useRef<HTMLElement>(null)
  const previewRef = useRef<HTMLElement>(null)
  /**
   * Work Item to give the focus back to once the review closes. After a confirmed change it is
   * kept while the plan is read again, because the card may then be drawn on another day or
   * month, until the focus goes somewhere else.
   */
  const focusAfterReview = useRef<{ rowKey: string; keepWhileReloading: boolean; operation: WorkItemScheduleOperation } | undefined>(undefined)
  const reviewing = pending !== undefined
  const scopeKey = createPlanScopeKey(scope)
  const [editedScopeKey, setEditedScopeKey] = useState(scopeKey)
  const [bulkSelection, setBulkSelection] = useState<PlanBulkSelection>({ scopeVisit: 0, items: [] })
  const selectedItems = bulkSelection.items
  /** Last result reported for each bulk operation, so a retry or undo releases only what it changed. */
  const reportedBulkOperations = useRef(new Map<string, BulkOperation>())

  // A change belongs to the scope it was made in: switching the scope drops it, so a late preview
  // of the old scope can never be confirmed in the new one.
  if (editedScopeKey !== scopeKey) {
    setEditedScopeKey(scopeKey)
    setDraft(undefined)
    setPending(undefined)
    setBulkSelection((current) => ({ scopeVisit: current.scopeVisit + 1, items: [] }))
  }

  // A change is made against the dates the bar had when it began: if a reload brings another
  // version of the Work Item, the change is dropped rather than moved onto the new dates. It is
  // dropped the same way when a reload makes the line read-only for the viewer.
  if (draft && !plan.rows.some((row) => `${row.workItem.teamId}:${row.workItem.id}` === draft.rowKey && row.workItem.revision === draft.revision && isPlanRowEditable(row))) {
    setDraft(undefined)
  }

  // A change under review on a line that a reload made read-only cannot be saved any more, so the
  // review says why instead of offering to confirm it. A change already sent is left alone: it may
  // have been saved, and sending it again is how its result is read once the viewer may again.
  if (pending && !isSentScheduleChange(pending.status) && pending.status !== 'forbidden' && plan.rows.some((row) =>
    row.workItem.teamId === pending.row.workItem.teamId && row.workItem.id === pending.row.workItem.id && !isPlanRowEditable(row))) {
    setPending({ ...pending, status: 'forbidden' })
  }

  // A selected line keeps the revision it had when it was selected, so a change someone else made
  // since then is reported as a conflict instead of being overwritten. Lines that left the plan are
  // not sent.
  // Read-only lines cannot be selected, so selecting every shown line leaves them out.
  const visibleBulkItems = useMemo(() => plan.rows.filter(isPlanRowEditable).map(createPlanBulkSelection), [plan.rows])
  const selectedBulkItems = useMemo(() => {
    const shown = new Set(visibleBulkItems.map((item) => item.selectionKey))
    return selectedItems.filter((item) => shown.has(item.selectionKey))
  }, [selectedItems, visibleBulkItems])
  const selectedKeys = useMemo(() => new Set(selectedItems.map((item) => item.selectionKey)), [selectedItems])
  const bulkWritable = bulkEdit?.writable ?? true
  const bulkSelectable = Boolean(bulkEdit) && bulkWritable && layout === 'timeline'

  /**
   * Selects or clears lines for a bulk change.
   *
   * @param keys - Selection keys of the lines.
   * @param selected - Whether they become selected.
   */
  const changeBulkSelection = (keys: string[], selected: boolean) => {
    setBulkSelection((current) => ({
      scopeVisit: current.scopeVisit,
      items: updateBulkItemSelection([...current.items], visibleBulkItems, keys, selected),
    }))
  }

  // Focus moves into the review when it opens.
  useEffect(() => {
    if (reviewing) previewRef.current?.focus()
  }, [reviewing])

  // When the review closes, and again each time the reloaded plan redraws the Work Item while the
  // focus was lost with its old card, the focus goes back to the changed Work Item.
  useEffect(() => {
    const target = focusAfterReview.current
    if (reviewing || !target) return
    const selector = `[data-plan-edit-target="${CSS.escape(target.rowKey)}"]`
    const active = document.activeElement
    const lost = !active || active === document.body || active.matches(selector) || !active.isConnected
    if (lost) sectionRef.current?.querySelector<HTMLElement>(selector)?.focus()
    if (!target.keepWhileReloading) focusAfterReview.current = undefined
  }, [reviewing, plan.rows])

  // The kept target is dropped as soon as the focus moves on to anything else.
  useEffect(() => {
    /** Forgets the kept target when another element takes the focus. */
    const forget = (event: FocusEvent) => {
      const target = focusAfterReview.current
      if (!target?.keepWhileReloading || !(event.target instanceof Element)) return
      if (!event.target.matches(`[data-plan-edit-target="${CSS.escape(target.rowKey)}"]`)) focusAfterReview.current = undefined
    }
    document.addEventListener('focusin', forget)
    return () => document.removeEventListener('focusin', forget)
  }, [])

  /** Finishes a bar change and asks for its review. */
  const reviewDraft = (row: PlanRow, barDraft: PlanBarDraft) => {
    setDraft(undefined)
    if (!row.planned) return
    const operation = createPlanScheduleOperation(row.workItem, row.planned, barDraft)
    if (operation) reviewOperation(row, operation)
  }

  /** Asks the server what a date change would do, and shows it for confirmation. */
  const reviewOperation = (row: PlanRow, operation: WorkItemScheduleOperation, startMonth?: string) => {
    if (!scheduleChange) return
    focusAfterReview.current = { rowKey: `${row.workItem.teamId}:${row.workItem.id}`, keepWhileReloading: false, operation }
    const change: PendingScheduleChange = { row, operation, status: 'loading', ...(startMonth ? { startMonth } : {}) }
    setPending(change)
    scheduleChange.preview(row.workItem, operation).then(
      (preview) => setPending((current) => current === change ? { ...change, status: 'ready', preview } : current),
      (error: unknown) => setPending((current) => current === change
        ? { ...change, status: error instanceof TeamIssuesApiError && error.status === 403 ? 'forbidden' : 'preview-error' }
        : current),
    )
  }

  /**
   * Drops the change under review. On the calendar the month goes back to the one shown when the
   * change began, since a keyboard move may have turned it to another month.
   */
  const cancelPending = () => {
    if (pending?.startMonth && layout === 'calendar') setCalendarMonth(pending.startMonth)
    setPending(undefined)
  }

  /** Applies the previewed change. */
  const confirmPending = () => {
    if (!scheduleChange || pending?.status !== 'ready' && pending?.status !== 'save-error' && pending?.status !== 'save-forbidden') return
    const { preview } = pending
    if (!preview) return
    const change: PendingScheduleChange = { ...pending, status: 'saving' }
    setPending(change)
    scheduleChange.confirm(pending.row.workItem, pending.operation, preview).then(
      () => {
        // A late answer for a change that is no longer under review leaves the next review's
        // focus alone.
        const target = focusAfterReview.current
        if (target?.operation === change.operation) focusAfterReview.current = { ...target, keepWhileReloading: true }
        setPending((current) => current === change ? undefined : current)
      },
      (error: unknown) => setPending((current) => current === change
        ? {
            ...change,
            status: error instanceof PlanSchedulePreviewStaleError
              ? 'stale'
              : error instanceof TeamIssuesApiError && error.status === 403 ? 'save-forbidden' : 'save-error',
          }
        : current),
    )
  }
  const selectedProjectId = scope.kind === 'project' ? scope.projectId : projects[0]?.id

  /** Switches to another scope kind, starting a Project scope on the selected or first Project. */
  const changeScopeKind = (kind: PlanScopeKind) => {
    if (!onScopeChange) return
    if (kind === 'mine') onScopeChange({ kind: 'mine' })
    else if (kind === 'team') onScopeChange({ kind: 'team', teamId })
    else if (selectedProjectId) onScopeChange({ kind: 'project', teamId, projectId: selectedProjectId })
  }

  // A saved view is named as one, so a reader can tell it from the built-in plan even when it was
  // given the built-in plan's name.
  const shownViewName = viewName === undefined ? t('plan.views.builtIn') : fillPlanText(t('plan.export.savedView'), { view: viewName })
  const outputViewName = viewChanged ? fillPlanText(t('plan.export.viewChanged'), { view: shownViewName }) : shownViewName

  /** Said when no line is shown, with a way back when filters hide them all. */
  const emptyNotice = (
    <div className="workbench-panel flex flex-wrap items-center gap-2 px-4 py-6 text-sm text-[var(--workbench-muted)]" data-testid="plan-empty">
      <span>{t(onClearFilters ? 'plan.emptyFiltered' : 'plan.empty')}</span>
      {onClearFilters ? (
        <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" data-testid="plan-empty-clear-filters" onClick={onClearFilters} type="button">
          {t('plan.filters.clear')}
        </button>
      ) : null}
    </div>
  )

  return (
    <section className="grid gap-3" data-print-root="plan" data-testid="plan" ref={sectionRef}>
      {/* The title names where the paper came from, so only the plan's own print, which waits for
          the view and for schedule changes, carries it; a browser print of the page gets none. */}
      {viewUnsettled ? null : <p className="hidden text-sm font-semibold" data-print-only="" data-testid="plan-print-title">{fillPlanText(t('plan.export.title'), { view: outputViewName, date: today })}</p>}
      <div className="flex flex-wrap items-center gap-3">
        {onScopeChange ? (
          <div
            aria-label={t('plan.scope.label')}
            data-print-hidden=""
            className="inline-flex overflow-hidden rounded-[7px] border border-[var(--workbench-border-strong)] bg-[var(--workbench-surface)]"
            role="group"
          >
            {planScopeKinds.map((kind) => (
              <button
                aria-pressed={scope.kind === kind}
                className={`min-h-[44px] px-4 text-sm font-semibold transition ${
                  scope.kind === kind
                    ? 'bg-[var(--workbench-primary-surface)] text-[var(--workbench-primary-text)]'
                    : 'text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)]'
                }`}
                data-testid={`plan-scope-${kind}`}
                disabled={kind === 'project' && !selectedProjectId}
                key={kind}
                onClick={() => changeScopeKind(kind)}
                type="button"
              >
                {t(`plan.scope.${kind}`)}
              </button>
            ))}
          </div>
        ) : null}
        {onScopeChange && scope.kind === 'project' ? (
          <label className="flex items-center gap-2 text-sm" data-print-hidden="" htmlFor={projectSelectId}>
            <span className="sr-only">{t('plan.project.label')}</span>
            <select
              className="workbench-input min-h-[44px] px-2 text-sm"
              data-testid="plan-project"
              id={projectSelectId}
              onChange={(event) => onScopeChange({ kind: 'project', teamId, projectId: event.target.value })}
              value={scope.projectId}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))}
            </select>
          </label>
        ) : null}
        {onLayoutChange ? (
          <div
            aria-label={t('plan.layout.label')}
            data-print-hidden=""
            className="inline-flex overflow-hidden rounded-[7px] border border-[var(--workbench-border-strong)] bg-[var(--workbench-surface)]"
            role="group"
          >
            {planLayouts.map((option) => (
              <button
                aria-pressed={layout === option}
                className={`min-h-[44px] px-4 text-sm font-semibold transition ${
                  layout === option
                    ? 'bg-[var(--workbench-primary-surface)] text-[var(--workbench-primary-text)]'
                    : 'text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)]'
                }`}
                data-testid={`plan-layout-${option}`}
                key={option}
                onClick={() => onLayoutChange(option)}
                type="button"
              >
                {t(`plan.layout.${option}`)}
              </button>
            ))}
          </div>
        ) : null}
        <label className="flex min-h-[44px] items-center gap-2 text-sm" data-print-hidden="">
          <input
            checked={includeCompleted}
            data-testid="plan-include-completed"
            disabled={includeCompletedDisabled}
            onChange={(event) => onIncludeCompletedChange(event.target.checked)}
            type="checkbox"
          />
          {t('plan.includeCompleted')}
        </label>
        {layout === 'timeline' ? <PlanLegend t={t} /> : <span className="ml-auto" />}
        {layout === 'timeline' ? (
          <PlanDisplayControls display={display} {...(onDisplayChange ? { onChange: onDisplayChange } : {})} t={t} />
        ) : null}
        {onCreate ? (
          <button
            className="workbench-button-primary min-h-[44px] px-4 text-sm font-semibold"
            data-print-hidden=""
            data-testid="plan-create"
            onClick={onCreate}
            type="button"
          >
            {t('plan.create')}
          </button>
        ) : null}
      </div>
      {viewControls ? <div data-print-hidden="">{viewControls}</div> : null}
      {onScopeChange && projects.length === 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-no-projects">{t('plan.noProjects')}</p>
      ) : null}
      {plan.failedProjectCount > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-project-records-unavailable" role="status">
          <span>{t('plan.projectRecordsUnavailable').replace('{count}', String(plan.failedProjectCount))}</span>
          <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" data-print-hidden="" onClick={() => void plan.retry()} type="button">
            {t('plan.retry')}
          </button>
        </div>
      ) : null}
      {plan.hierarchyUnavailable ? (
        <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-hierarchy-unavailable" role="status">
          <span>{t('plan.hierarchyUnavailable')}</span>
          <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" data-print-hidden="" onClick={() => void plan.retry()} type="button">
            {t('plan.retry')}
          </button>
        </div>
      ) : null}
      {pending ? (
        <PlanSchedulePreview
          ref={previewRef}
          change={pending}
          onCancel={cancelPending}
          onConfirm={confirmPending}
          reloadFailed={Boolean(plan.error)}
          rows={plan.rows}
          t={t}
          today={today}
        />
      ) : null}
      {layout === 'timeline' && scheduleChange && plan.rows.some((row) => row.planned) ? (
        <p className="text-app-meta text-[var(--workbench-muted)] max-[980px]:hidden" data-print-hidden="" data-testid="plan-edit-hint">{t('plan.edit.hint')}</p>
      ) : null}
      {plan.annotationsLoading && !plan.isLoading && !plan.error && plan.rows.length > 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-annotations-loading" role="status">
          {t('plan.annotationsLoading')}
        </p>
      ) : null}
      {/*
        Output waits for the WBS numbers, baselines and pending changes, so no file leaves them out,
        and an image is drawn on the period of the current lines rather than the scale kept while
        a bar is being changed.
      */}
      {layout === 'timeline' && !plan.isLoading && !plan.annotationsLoading && !plan.error && plan.rows.length > 0 ? (
        <PlanOutputButtons changing={changing} viewName={outputViewName} {...(viewUnsettled ? { viewUnsettled } : {})} incomplete={plan.shownIncomplete} onPrintingChange={setPrinting} printRootRef={sectionRef} rows={plan.rows} t={t} today={today} {...(liveTimeline ? { timeline: liveTimeline } : {})} />
      ) : null}
      {/*
        The toolbar stays mounted when a change empties the plan, the calendar is shown or the scope
        changes, so a sent change keeps its result, retry and undo; the calendar only hides it, as
        its lines have no checkboxes. A preview of the old scope cannot be applied, as the new
        scope starts with no lines selected and only lines on the plan are sent.
      */}
      {bulkEdit ? (
        <div className={layout === 'timeline' ? undefined : 'hidden'} data-print-hidden="" data-testid="plan-bulk-toolbar">
        <BulkOperationToolbar
          onApply={bulkEdit.handlers.apply}
          // Apply, retry, resume and undo all report here. The visit is the one this toolbar was
          // drawn in, so a late completion from a scope the user has left, even one they have
          // since come back to, does not touch the selection made after it.
          onOperationComplete={(operation) => {
            const previous = reportedBulkOperations.current.get(operation.id)
            reportedBulkOperations.current.set(operation.id, operation)
            setBulkSelection((current) => releaseFinishedPlanBulkSelection(current, bulkSelection.scopeVisit, operation, previous))
          }}
          onPreview={bulkEdit.handlers.preview}
          onRetry={bulkEdit.handlers.retry}
          onUndo={bulkEdit.handlers.undo}
          onVisibleSelectionChange={changeBulkSelection}
          projectOptions={[...bulkEdit.projectOptions]}
          // A schedule change under review owns the Work Items' revisions until it closes, so no bulk
          // change is sent meanwhile, not even from a preview opened before the review.
          keepUnconfirmedApply
          onUnconfirmedApplyChange={bulkEdit.onUnconfirmedApplyChange}
          onBeforeMutation={() => !reviewing && bulkWritable}
          readOnly={reviewing || !bulkWritable}
          selectedItems={selectedBulkItems}
          t={t}
          visibleItems={visibleBulkItems}
          workspaceId={bulkEdit.workspaceId}
        />
        </div>
      ) : null}
      {plan.error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]"
          data-testid="plan-error"
          role="alert"
        >
          <span>{t('plan.loadError')}</span>
          <button className="min-h-[44px] px-3 font-semibold" onClick={() => void plan.retry()} type="button">
            {t('plan.retry')}
          </button>
        </div>
      ) : plan.isLoading ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-loading" role="status">{t('plan.loading')}</p>
      ) : plan.rows.length === 0 && !(layout === 'calendar' && onCreateRange) ? (
        emptyNotice
      ) : layout === 'calendar' ? (
        <>
        {/* An empty plan keeps its calendar for someone who can create, so the first Work Item can be made from it. */}
        {plan.rows.length === 0 ? emptyNotice : null}
        <PlanCalendar
          key={scopeKey}
          month={calendarMonth}
          onMonthChange={setCalendarMonth}
          onOpen={(row) => onOpenWorkItem(row.workItem)}
          {...(scheduleChange && !pending ? { onScheduleChange: reviewOperation } : {})}
          {...(onCreateRange ? { onCreateRange } : {})}
          rows={plan.rows}
          t={t}
          today={today}
          weekStartDay={weekStartDay}
        />
        </>
      ) : (
        <div
          className="workbench-panel overflow-x-auto"
          data-print-overflow=""
          data-testid="plan-timeline"
          // A calendar scale gives the timeline column a fixed width; the phone layout keeps its own,
          // and printing leaves the scale out, so the timeline fits the paper as the print zoom expects.
          style={scaledTimeline ? createPlanTrackStyle(scaledTimeline.width) : undefined}
        >
          <p className="sr-only" data-testid="plan-count">{t('plan.count').replace('{count}', String(plan.rows.length))}</p>
          {movesInHierarchy ? (
            <div className="grid gap-1 px-3 py-2 text-app-meta text-[var(--workbench-muted)]" data-print-hidden="">
              <p data-testid="plan-hierarchy-move-hint">{t('issues.outline.moveHint')}</p>
              <p aria-busy={hierarchyMove?.pending ? true : undefined} aria-live="polite" data-testid="plan-hierarchy-move-status" role="status">{hierarchyMove?.message ?? ''}</p>
            </div>
          ) : null}
          <div
            aria-hidden="true"
            className={`grid min-w-[52rem] grid-cols-[4.5rem_minmax(12rem,2fr)_8rem_9.5rem_var(--plan-track,minmax(14rem,3fr))] print:grid-cols-[4.5rem_minmax(12rem,2fr)_8rem_9.5rem_minmax(14rem,3fr)] items-end gap-x-3 border-b border-[var(--workbench-border)] py-2 pe-3 text-xs font-semibold text-[var(--workbench-muted)] max-[980px]:hidden ${bulkSelectable ? 'ps-14 print:ps-3' : 'ps-3'}`}
          >
            <span>{t('plan.column.wbs')}</span>
            <span>{t('plan.column.title')}</span>
            <span>{t('plan.column.assignee')}</span>
            <span>{t('plan.column.dates')}</span>
            {scaledTimeline ? (
              <PlanTimelineColumns scaled={scaledTimeline} today={today} />
            ) : timeline ? <PlanTimelineHeader timeline={timeline} today={today} /> : <span>{t('plan.column.timeline')}</span>}
          </div>
          <ul className="relative min-w-[52rem] max-[980px]:min-w-0" data-testid="plan-rows" ref={setRowsElement}>
            {plan.rows.map((row) => {
              const rowKey = `${row.workItem.teamId}:${row.workItem.id}`
              const writable = isPlanRowEditable(row)
              // A line with no dates can still get its first bar from a date.
              const editable = Boolean(scheduleChange && (row.planned || row.workItem.schedule.mode === 'unscheduled') && !pending && writable)
              // The date field of a line with no dates stays while another change is reviewed, only disabled.
              const placeable = Boolean(scheduleChange && row.workItem.schedule.mode === 'unscheduled' && writable)
              const placeKey = `${scopeKey}:${rowKey}:${row.workItem.revision}`
              return (
                // The scope is part of the key, so a drag begun in another scope never carries over.
                <li className="flex items-stretch border-b border-[var(--workbench-border)] last:border-b-0" key={`${scopeKey}:${rowKey}`}>
                  {bulkSelectable && !writable ? <span className="w-11 shrink-0" data-print-hidden="" /> : null}
                  {bulkSelectable && writable ? (
                    <label className="flex w-11 shrink-0 cursor-pointer items-center justify-center" data-print-hidden="">
                      <input
                        aria-label={`${t('bulk.selectItem')}: ${row.workItem.title}`}
                        checked={selectedKeys.has(createBulkItemIdentity(row.workItem.teamId, row.workItem.id))}
                        className="h-4 w-4"
                        data-testid="plan-row-select"
                        disabled={reviewing}
                        onChange={(event) => changeBulkSelection([createBulkItemIdentity(row.workItem.teamId, row.workItem.id)], event.target.checked)}
                        type="checkbox"
                      />
                    </label>
                  ) : null}
                  <div className="min-w-0 flex-1">
                  <PlanLine
                    {...(describeWorkItem && scope.kind === 'mine' ? { context: describeWorkItem(row.workItem) } : {})}
                    compact={display.isCompact}
                    dependencySummary={dependencySummaries[createPlanRowDependencyKey(row)]}
                    nonWorkingDates={nonWorkingDates}
                    {...(progressPoints && timeline ? { progressPoint: placePlanProgressPoint(progressPoints.get(createPlanRowDependencyKey(row)) ?? {}, today, timeline) } : {})}
                    onOpen={() => onOpenWorkItem(row.workItem)}
                    {...(movesInHierarchy && writable && row.wbsNumber ? { onMoveInHierarchy: (direction: WorkItemHierarchyMoveDirection) => moveInHierarchy(row, direction) } : {})}
                    readOnly={!writable}
                    row={row}
                    t={t}
                    today={today}
                    {...(timeline ? { timeline } : {})}
                    {...(editable ? {
                      edit: {
                        ...(draft?.rowKey === rowKey && draft.revision === row.workItem.revision ? { draft: draft.draft } : {}),
                        onDraft: (next: PlanBarDraft | undefined) => setDraft(next ? { rowKey, revision: row.workItem.revision, draft: next } : undefined),
                        onCommit: (next: PlanBarDraft) => reviewDraft(row, next),
                      },
                    } : {})}
                    {...(placeable ? {
                      place: {
                        value: placeDates[placeKey] ?? '',
                        onChange: (value: string) => setPlaceDates((current) => ({ ...current, [placeKey]: value })),
                        ...(editable ? {
                          onPlace: (date: string) => {
                            const operation = createPlanPlaceBarOperation(row.workItem, date)
                            if (operation) reviewOperation(row, operation)
                          },
                        } : {}),
                      },
                    } : {})}
                  />
                  </div>
                </li>
              )
            })}
            {timeline ? (
              <PlanDependencyArrows arrows={dependencyArrows} container={rowsElement} label={t('plan.dependencies.arrows')} />
            ) : null}
            {timeline && progressPoints ? (
              <PlanProgressLine container={rowsElement} todayPercent={placePlanProgressPoint({}, today, timeline)} />
            ) : null}
          </ul>
          {progressPoints ? (
            <PlanProgressSummary
              standings={plan.rows.map((row) => describePlanProgressStanding(row.workItem.title, progressPoints.get(createPlanRowDependencyKey(row)) ?? {}, today))}
              t={t}
            />
          ) : null}
        </div>
      )}
      {/* The list stays mounted, hidden, while the lines fail to read or none are shown, so a change
          sent from it keeps its progress and its failure until the lines show again. */}
      {dependencies && (showDependencies || dependencies.snapshot) ? (
        <section aria-label={t('workItems.dependencies.title')} className="workbench-panel grid gap-2 px-4 py-3" data-print-hidden="" data-testid="plan-dependencies" hidden={!showDependencies}>
          {dependencies.rolesUnavailable && !dependencies.error ? (
            <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-danger)]" data-testid="plan-dependencies-roles-error" role="alert">
              <span>{t('plan.dependencies.rolesError')}</span>
              <button className="min-h-[44px] px-3 font-semibold" onClick={dependencies.retry} type="button">
                {t('plan.retry')}
              </button>
            </div>
          ) : null}
          {dependencies.error ? (
            <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-danger)]" data-testid="plan-dependencies-error" role="alert">
              <span>{t('plan.dependencies.loadError')}</span>
              <button className="min-h-[44px] px-3 font-semibold" onClick={dependencies.retry} type="button">
                {t('plan.retry')}
              </button>
            </div>
          ) : null}
          {/* A failed reload keeps the last snapshot in SWR, so the list hides it like the chart does.
              The list stays mounted while hidden, so a change sent from it keeps its progress and
              its failure until the list shows again. */}
          {dependencies.snapshot ? (
            <div hidden={!dependencySnapshot}>
              <WorkItemDependencyPanel
                canManageEndpoint={dependencies.canManageEndpoint}
                {...(dependencies.onCreate ? { onCreate: dependencies.onCreate } : {})}
                {...(dependencies.onDelete ? { onDelete: dependencies.onDelete } : {})}
                {...(dependencies.onUpdate ? { onUpdate: dependencies.onUpdate } : {})}
                onOpenWorkItem={(workItem) => {
                  // A Work Item outside the plan, of another Project or hidden by the filters, still
                  // opens from the list by its Team and ID.
                  const row = plan.rows.find((candidate) => candidate.workItem.teamId === workItem.teamId && candidate.workItem.id === workItem.id)
                  if (row) onOpenWorkItem(row.workItem)
                  else dependencies.onOpenEndpoint?.(workItem)
                }}
                scopeEndpoints={dependencyEndpoints}
                snapshot={dependencies.snapshot}
                t={t}
              />
            </div>
          ) : null}
          {dependencySnapshot ? null : dependencies.stale && !dependencies.error ? (
            <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-dependencies-updating" role="status">
              <span>{t('plan.dependencies.updating')}</span>
              {/* A read that never answers would hold the list away, so it can be read again. */}
              <button className="min-h-[44px] px-3 font-semibold" onClick={dependencies.retry} type="button">
                {t('plan.retry')}
              </button>
            </div>
          ) : dependencies.isLoading ? (
            <p className="text-app-meta text-[var(--workbench-muted)]" role="status">{t('plan.dependencies.loading')}</p>
          ) : null}
        </section>
      ) : null}
    </section>
  )
}

/**
 * Describes one plan line for the bulk toolbar.
 *
 * @param row - Plan line.
 * @returns The line's bulk target at the revision shown.
 */
function createPlanBulkSelection(row: PlanRow): BulkOperationSelection {
  return {
    expectedRevision: row.workItem.revision,
    label: row.workItem.title,
    selectionKey: createBulkItemIdentity(row.workItem.teamId, row.workItem.id),
    teamId: row.workItem.teamId,
    workItemId: row.workItem.id,
  }
}

/** Bar editing of one plan line. */
type PlanBarEdit = {
  /** Change being made to this line's bar, before it is reviewed. */
  draft?: PlanBarDraft
  /** Shows a change while it is being made, or drops it. */
  onDraft: (draft: PlanBarDraft | undefined) => void
  /** Finishes a change and asks for its review. */
  onCommit: (draft: PlanBarDraft) => void
}

/** The date field that gives a line with no dates its first bar. */
type PlanPlaceEdit = {
  /** Date typed so far, kept by the plan so it outlasts a review of another line. */
  value: string
  /** Keeps the date as it is typed. */
  onChange: (value: string) => void
  /** Gives the line a one-day bar on a date and asks for its review; absent while another change is reviewed. */
  onPlace?: (date: string) => void
}

/** Where a reviewed schedule change is; see {@link PendingScheduleChange.status}. */
type PendingScheduleChangeStatus = 'loading' | 'ready' | 'preview-error' | 'forbidden' | 'saving' | 'save-error' | 'save-forbidden' | 'stale'

/**
 * Tells whether a reviewed change has been sent to be saved, so the server may already hold it.
 *
 * @param status - Where the change is.
 * @returns Whether the change was sent.
 */
function isSentScheduleChange(status: PendingScheduleChangeStatus): boolean {
  return status === 'saving' || status === 'save-error' || status === 'save-forbidden'
}

/** A finished bar change while it is previewed, confirmed, or failed. */
type PendingScheduleChange = {
  /** Line whose bar was changed. */
  row: PlanRow
  /** Schedule operation sent to the server. */
  operation: WorkItemScheduleOperation
  /**
   * Where the change is: being previewed, ready to confirm, being saved, failed, refused before it
   * was sent because the viewer may not change this Work Item, refused when it was sent (it may
   * still have been saved earlier, so it can be sent again), or refused because the Work Items
   * changed after the preview, which only starting over can fix.
   */
  status: PendingScheduleChangeStatus
  /** What the server says the change does, once previewed. */
  preview?: WorkItemScheduleChangePreview
  /** Month the calendar showed when the change began, shown again if it is cancelled. */
  startMonth?: string
}

/** Props of {@link PlanSchedulePreview}. */
type PlanSchedulePreviewProps = {
  /** Change to review. */
  change: PendingScheduleChange
  /** Plan lines, used to name the Work Items a change pushes. */
  rows: readonly PlanRow[]
  /** Applies the change. */
  onConfirm: () => void
  /** Drops the change. */
  onCancel: () => void
  /** Whether reading the plan again failed, so a stale change cannot say the plan was reloaded. */
  reloadFailed: boolean
  /** Panel element, focused when the review opens. */
  ref?: Ref<HTMLElement>
  /** Today as `YYYY-MM-DD`. */
  today: string
  /** Translation function. */
  t: PlanTranslator
}

/**
 * Shows what a bar change does before it is applied: the new dates of the changed Work Item, how
 * many following Work Items move with it, and whether dependencies keep it from applying.
 *
 * @param props - Change, lines, and callbacks.
 * @returns The review panel.
 */
function PlanSchedulePreview({ change, rows, onConfirm, onCancel, reloadFailed, today, t, ref }: PlanSchedulePreviewProps) {
  const { preview, row, status } = change
  const direct = preview?.impacts.find((impact) => impact.kind === 'direct')
  const dependents = preview?.impacts.filter((impact) => impact.kind === 'dependency') ?? []
  const blocked = (preview?.conflicts.length ?? 0) > 0
  const before = direct ? scheduleRange(direct.before) : row.planned
  const after = direct ? scheduleRange(direct.after) : undefined
  const noDate = t('plan.calendar.noDate')
  return (
    <section
      aria-label={t('plan.edit.previewTitle')}
      ref={ref}
      tabIndex={-1}
      className="grid gap-2 rounded-lg border border-[var(--workbench-primary-border)] bg-[var(--workbench-primary-surface)] px-4 py-3 text-sm"
      data-testid="plan-schedule-preview"
    >
      <h2 className="font-semibold">{t('plan.edit.previewTitle')}</h2>
      <div aria-live="polite" role="status">
        {status === 'loading' ? <p>{t('plan.edit.previewLoading')}</p> : null}
        {status === 'preview-error' ? <p className="text-[var(--workbench-danger)]">{t('plan.edit.previewError')}</p> : null}
        {status === 'forbidden' || status === 'save-forbidden' ? <p className="text-[var(--workbench-danger)]" data-testid="plan-schedule-preview-forbidden">{t('plan.edit.forbidden')}</p> : null}
        {status === 'save-forbidden' ? <p data-testid="plan-schedule-preview-retry">{t('plan.edit.forbiddenRetry')}</p> : null}
        {status === 'saving' ? <p>{t('plan.edit.saving')}</p> : null}
        {status === 'save-error' ? <p className="text-[var(--workbench-danger)]">{t('plan.edit.saveError')}</p> : null}
        {status === 'stale' ? (
          <p className="text-[var(--workbench-danger)]" data-testid="plan-schedule-preview-stale">
            {t(reloadFailed ? 'plan.edit.staleReloadError' : 'plan.edit.stale')}
          </p>
        ) : null}
      </div>
      {direct ? (
        <p data-testid="plan-schedule-preview-direct">
          {t('plan.edit.direct')
            .replace('{title}', row.workItem.title)
            .replace('{before}', before ? formatRange(before, today) : noDate)
            .replace('{after}', after ? formatRange(after, today) : noDate)}
        </p>
      ) : null}
      {dependents.length > 0 ? (
        <div>
          <p>{t('plan.edit.dependents').replace('{count}', String(dependents.length))}</p>
          <ul className="list-disc pl-5" data-testid="plan-schedule-preview-dependents">
            {dependents.map((impact) => {
              const dependent = rows.find((candidate) =>
                candidate.workItem.teamId === impact.teamId && candidate.workItem.id === impact.workItemId)
              const range = scheduleRange(impact.after)
              return (
                <li key={`${impact.teamId}:${impact.workItemId}`}>
                  {dependent?.workItem.title ?? impact.workItemId}
                  {range ? `: ${formatRange(range, today)}` : ''}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
      {blocked ? <p className="text-[var(--workbench-danger)]" data-testid="plan-schedule-preview-conflicts">{t('plan.edit.conflicts')}</p> : null}
      <div className="flex flex-wrap gap-2">
        <button
          className="workbench-button-primary min-h-[44px] px-4 font-semibold"
          data-testid="plan-schedule-confirm"
          disabled={blocked || !preview || status === 'saving' || status === 'loading' || status === 'stale' || status === 'forbidden'}
          onClick={onConfirm}
          type="button"
        >
          {t('plan.edit.confirm')}
        </button>
        <button
          className="workbench-button-secondary min-h-[44px] px-4 font-semibold"
          data-testid="plan-schedule-cancel"
          disabled={status === 'saving'}
          onClick={onCancel}
          type="button"
        >
          {t('plan.edit.cancel')}
        </button>
      </div>
    </section>
  )
}

/**
 * Reads the range a schedule covers; a deadline or milestone alone is a one-day range.
 *
 * @param schedule - Schedule to read.
 * @returns The range, or undefined when unscheduled.
 */
function scheduleRange(schedule: CanonicalWorkItem['schedule']): PlanDateRange | undefined {
  const endDate = resolveTaskScheduleEndDate(schedule)
  if (!endDate) return undefined
  const startDate = resolveTaskScheduleStartDate(schedule)
  return { startDate: startDate && startDate <= endDate ? startDate : endDate, endDate }
}

/** Direction each arrow key moves a line in the WBS, with Alt+Shift held. */
const hierarchyMoveKeys: Partial<Record<string, WorkItemHierarchyMoveDirection>> = {
  ArrowRight: 'indent',
  ArrowLeft: 'outdent',
  ArrowUp: 'up',
  ArrowDown: 'down',
}

/** Props of {@link PlanLine}. */
type PlanLineProps = {
  /** Plan line to draw. */
  row: PlanRow
  /** Range the timeline covers, when any line has a date. */
  timeline?: PlanDateRange
  /** "Team · Project" of the Work Item, when the scope spans Projects. */
  context?: string | undefined
  /** Today as `YYYY-MM-DD`. */
  today: string
  /** Opens the Work Item. */
  onOpen: () => void
  /** Moves the line in its Team's WBS, when the viewer may change it there. */
  onMoveInHierarchy?: (direction: WorkItemHierarchyMoveDirection) => void
  /** Bar editing of the line, when its schedule can be changed. */
  edit?: PlanBarEdit
  /** Date field of a line with no dates, when it can be given one. */
  place?: PlanPlaceEdit
  /** Marks a line the viewer may only read, as the list reported it. */
  readOnly?: boolean
  /** Dependency signals of the Work Item, when the dependency graph is read. */
  dependencySummary?: WorkItemDependencySummary | undefined
  /** Whether the line keeps to one line, leaving out the dependency chips and the notes under the title. */
  compact?: boolean
  /** Non-working days to shade on the timeline. */
  nonWorkingDates?: readonly string[]
  /** Where the line's point of the progress line sits, in percent of the timeline, when it is drawn. */
  progressPoint?: number
  /** Translation function. */
  t: PlanTranslator
}

/**
 * Renders one plan line: a button that opens the Work Item, and the timeline beside it.
 *
 * @param props - Line, timeline range, and callbacks.
 * @returns The WBS number, title, assignee, dates, and the timeline bars.
 */
function PlanLine({ row, timeline, context, today, onOpen, onMoveInHierarchy, edit, place, readOnly = false, dependencySummary, compact = false, nonWorkingDates = [], progressPoint, t }: PlanLineProps) {
  const { workItem } = row
  const assignee = workItem.assigneeUserId ? resolveWorkItemAssignee(workItem) : t('plan.unassigned')
  // While a bar is being changed, the dates follow it, even past the edge of the timeline.
  const shown = row.planned && edit?.draft ? applyPlanBarDraft(row.workItem, row.planned, edit.draft) : row.planned
  const dates = shown ? formatRange(shown, today) : t('plan.unscheduled')
  const delay = describeBaselineDelay(row.baselineEndDelayDays, t)
  const actual = row.actual ? describeActualRange(row.actual, today, t) : undefined
  const completionDelay = row.completionDelayDays === undefined
    ? undefined
    : t('plan.actual.completionDelay').replace('{delay}', formatTaskScheduleVariance(row.completionDelayDays, t))

  return (
    <div
      className={`grid min-h-[44px] w-full ${compact ? 'py-1' : 'py-2'} grid-cols-[4.5rem_minmax(12rem,2fr)_8rem_9.5rem_var(--plan-track,minmax(14rem,3fr))] print:grid-cols-[4.5rem_minmax(12rem,2fr)_8rem_9.5rem_minmax(14rem,3fr)] items-center gap-x-3 px-3 text-sm text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] max-[980px]:grid-cols-[minmax(0,1fr)] max-[980px]:gap-y-1`}
      data-compact={compact ? 'true' : undefined}
      data-plan-dependency-key={createPlanRowDependencyKey(row)}
      data-testid="plan-row"
    >
    <button
      className="col-span-4 grid grid-cols-subgrid items-center text-left max-[980px]:col-span-1 max-[980px]:grid-cols-[minmax(0,1fr)] max-[980px]:gap-y-1"
      data-testid="plan-row-open"
      onClick={onOpen}
      {...(onMoveInHierarchy ? {
        onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
          if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return
          const direction = hierarchyMoveKeys[event.key]
          if (!direction) return
          event.preventDefault()
          onMoveInHierarchy(direction)
        },
      } : {})}
      type="button"
    >
      <span className="font-mono text-xs text-[var(--workbench-muted)] max-[980px]:hidden">{row.wbsNumber ?? ''}</span>
      <span className="min-w-0" style={{ paddingInlineStart: `${row.depth * 1.25}rem` }}>
        <span className="flex min-w-0 items-baseline gap-2">
          {row.wbsNumber ? (
            <span className="hidden font-mono text-xs text-[var(--workbench-muted)] max-[980px]:inline">{row.wbsNumber}</span>
          ) : null}
          {workItem.key ? <span className="shrink-0 text-xs text-[var(--workbench-muted)]">{workItem.key}</span> : null}
          <span className={`truncate font-medium ${workItem.statusCategory === 'completed' || workItem.statusCategory === 'canceled' ? 'text-[var(--workbench-muted)] line-through' : ''}`}>
            {workItem.title}
          </span>
        </span>
        {context && !compact ? <span className="block truncate text-xs text-[var(--workbench-muted)]">{context}</span> : null}
        {compact ? null : <WorkItemDependencyChips className="mt-1" summary={dependencySummary} t={t} />}
        {readOnly && !compact ? (
          <span className="block text-xs text-[var(--workbench-muted)]" data-print-hidden="" data-testid="plan-row-read-only">{t('plan.readOnly')}</span>
        ) : null}
        {row.pendingChanges.length > 0 && !compact ? (
          <span className="mt-1 flex flex-wrap gap-1">
            {row.pendingChanges.map((change) => (
              <span
                className="rounded border border-[var(--workbench-primary-border)] bg-[var(--workbench-primary-surface)] px-1.5 text-xs text-[var(--workbench-primary-text)]"
                data-testid="plan-pending-change"
                key={`${change.changeRequestId}:${change.type}`}
                title={change.title}
              >
                {t('plan.pending.badge')}: {describePendingChange(change, today, t)}
              </span>
            ))}
          </span>
        ) : null}
      </span>
      <span className="truncate text-xs text-[var(--workbench-muted)] max-[980px]:hidden">{assignee}</span>
      <span className="text-xs max-[980px]:hidden">
        <span className="block">{dates}</span>
        {delay ? <span className={`block ${delay.tone}`} data-testid="plan-baseline-delay">{delay.text}</span> : null}
        {actual ? <span className="block text-[var(--workbench-muted)]" data-testid="plan-actual-dates">{actual}</span> : null}
        {completionDelay ? (
          <span
            className={`block ${(row.completionDelayDays ?? 0) > 0 ? 'text-[var(--workbench-danger)]' : 'text-[var(--workbench-muted)]'}`}
            data-testid="plan-completion-delay"
          >
            {completionDelay}
          </span>
        ) : null}
      </span>
      <span className="hidden text-xs text-[var(--workbench-muted)] max-[980px]:block">
        {[assignee, dates, delay?.text, actual, completionDelay].filter(Boolean).join(' · ')}
      </span>
    </button>
      {timeline ? (
        // A line that turns read-only draws its bars afresh, so a drag begun before stops with it.
        <PlanTrack
          {...(edit ? { edit } : {})}
          {...(place ? { place } : {})}
          key={readOnly ? 'read-only' : 'editable'}
          nonWorkingDates={nonWorkingDates}
          onOpen={onOpen}
          {...(progressPoint === undefined ? {} : { progressPoint })}
          row={row}
          t={t}
          today={today}
          timeline={timeline}
        />
      ) : <span />}
    </div>
  )
}

/** A pointer drag of a bar, measured against the timeline as it was when the drag began. */
type PlanBarGesture = {
  /** Whether the bar or its end is dragged. */
  kind: PlanBarEditKind
  /** Pointer position where the drag began. */
  startX: number
  /** Whole days moved so far. */
  days: number
  /** Width of the timeline when the drag began. */
  trackWidth: number
  /** Range the timeline covered when the drag began. */
  timeline: PlanDateRange
  /** Revision of the Work Item when the drag began; a reload with another one drops the drag. */
  revision: number
}

/** Props of {@link PlanTrack}. */
type PlanTrackProps = {
  /** Plan line whose bars to draw. */
  row: PlanRow
  /** Range the timeline covers. */
  timeline: PlanDateRange
  /** Today as `YYYY-MM-DD`. */
  today: string
  /** Opens the Work Item when the timeline is clicked outside an editable bar. */
  onOpen: () => void
  /** Bar editing, when the schedule can be changed. */
  edit?: PlanBarEdit
  /** Date field of a line with no dates, when it can be given one. */
  place?: PlanPlaceEdit
  /** Non-working days to shade. */
  nonWorkingDates: readonly string[]
  /** Where the line's point of the progress line sits, in percent of the timeline, when it is drawn. */
  progressPoint?: number
  /** Translation function. */
  t: PlanTranslator
}

/**
 * Draws one line's bars: the planned bar, the baseline under it, and each pending change as a
 * dashed outline.
 *
 * With editing, the planned bar is a button: dragging it moves the dates, dragging its right end
 * changes the end date, and the arrow keys do the same a day at a time before Enter reviews the
 * change.
 *
 * @param props - Line, timeline range, and editing callbacks.
 * @returns The timeline cell of the line.
 */
function PlanTrack({ row, timeline, today, onOpen, edit, place, nonWorkingDates, progressPoint, t }: PlanTrackProps) {
  const todayInWindow = today >= timeline.startDate && today <= timeline.endDate
  const trackRef = useRef<HTMLSpanElement>(null)
  const gesture = useRef<PlanBarGesture>(undefined)
  const stopEscapeListener = useRef<(() => void) | undefined>(undefined)

  // A drag still in progress when the line goes away stops listening for Esc.
  useEffect(() => () => stopEscapeListener.current?.(), [])

  /** Drops the drag in progress and the change it made. */
  const cancelDrag = () => {
    stopEscapeListener.current?.()
    stopEscapeListener.current = undefined
    if (!gesture.current) return
    gesture.current = undefined
    edit?.onDraft(undefined)
  }
  const shown = row.planned && edit?.draft ? applyPlanBarDraft(row.workItem, row.planned, edit.draft) : row.planned
  const resizable = canResizePlanBar(row.workItem)
  const placing = !shown && place !== undefined && row.workItem.schedule.mode === 'unscheduled'

  /** Starts dragging the bar, or its end. */
  const startDrag = (event: PointerEvent<HTMLElement>, kind: PlanBarEditKind) => {
    if (!edit || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    // The scale is fixed for the whole drag, so a reload that widens the timeline does not change
    // how far the same pointer movement moves the bar.
    gesture.current = { kind, startX: event.clientX, days: 0, trackWidth: trackRef.current?.clientWidth ?? 0, timeline, revision: row.workItem.revision }
    edit.onDraft({ kind, days: 0 })
    stopEscapeListener.current?.()
    /** Cancels the drag when Esc is pressed, wherever the focus is. */
    const onKeyDown = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return
      keyEvent.preventDefault()
      cancelDrag()
    }
    window.addEventListener('keydown', onKeyDown)
    stopEscapeListener.current = () => window.removeEventListener('keydown', onKeyDown)
  }

  /** Follows the pointer in whole days. */
  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const current = gesture.current
    if (!edit || !current) return
    if (current.revision !== row.workItem.revision) {
      cancelDrag()
      return
    }
    const days = pixelsToPlanDays(event.clientX - current.startX, current.trackWidth, current.timeline)
    if (days === current.days) return
    gesture.current = { ...current, days }
    edit.onDraft({ kind: current.kind, days })
  }

  /** Ends the drag and reviews the change, if the bar moved. */
  const endDrag = (event: PointerEvent<HTMLElement>) => {
    const current = gesture.current
    if (!edit || !current) return
    event.stopPropagation()
    gesture.current = undefined
    stopEscapeListener.current?.()
    stopEscapeListener.current = undefined
    if (current.days === 0 || current.revision !== row.workItem.revision) edit.onDraft(undefined)
    else edit.onCommit({ kind: current.kind, days: current.days })
  }

  /** Moves the bar or its end a day at a time from the keyboard. */
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!edit) return
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step !== 0) {
      event.preventDefault()
      const kind: PlanBarEditKind = event.shiftKey && resizable ? 'resize' : 'move'
      const days = edit.draft?.kind === kind ? edit.draft.days + step : step
      edit.onDraft(days === 0 ? undefined : { kind, days })
    } else if (event.key === 'Enter' && edit.draft) {
      event.preventDefault()
      edit.onCommit(edit.draft)
    } else if (event.key === 'Escape' && edit.draft) {
      event.preventDefault()
      edit.onDraft(undefined)
    }
  }

  return (
    <span className="block" onClick={onOpen}>
      {/* The bars are drawn only; the baseline range is read out here. */}
      {row.baseline ? (
        <span className="sr-only">{t('plan.baselineRange').replace('{range}', formatRange(row.baseline, today))}</span>
      ) : null}
      <span
        // On a narrow screen the date field sits in the line's flow, so the track grows to hold it.
        className={`relative block h-7 ${placing ? 'max-[980px]:h-auto max-[980px]:min-h-4' : 'max-[980px]:h-4'}`}
        data-plan-progress={progressPoint === undefined ? undefined : String(progressPoint)}
        data-testid="plan-track"
        ref={trackRef}
      >
        {nonWorkingDates.map((date) => (
          <span
            aria-hidden="true"
            className="absolute inset-y-0 bg-[var(--workbench-surface-muted)] max-[980px]:hidden"
            data-testid="plan-non-working-day"
            key={date}
            style={barStyle({ startDate: date, endDate: date }, timeline)}
          />
        ))}
        {todayInWindow ? (
          <span
            aria-hidden="true"
            className="absolute inset-y-0 w-px bg-[var(--workbench-border-strong)]"
            style={{ left: `${placePlanBar({ startDate: today, endDate: today }, timeline).left}%` }}
            title={t('plan.today')}
          />
        ) : null}
        {row.pendingChanges.map((change) => change.proposed ? (
          <span
            aria-hidden="true"
            className="absolute top-0.5 h-3.5 rounded-sm border border-dashed border-[var(--workbench-primary)] bg-[var(--workbench-primary-surface)] max-[980px]:h-2.5"
            data-testid="plan-bar-pending"
            key={`${change.changeRequestId}:${change.type}`}
            style={barStyle(change.proposed, timeline)}
          />
        ) : null)}
        {shown && edit ? (
          <button
            aria-label={t(resizable ? 'plan.edit.barLabel' : 'plan.edit.barLabelMoveOnly').replace('{title}', row.workItem.title)}
            className={`absolute top-0 flex h-4.5 cursor-grab touch-none rounded-sm bg-[var(--workbench-text)] outline-offset-2 active:cursor-grabbing max-[980px]:h-2.5 ${edit.draft ? 'opacity-70 ring-2 ring-[var(--workbench-primary)]' : ''}`}
            data-plan-edit-target={`${row.workItem.teamId}:${row.workItem.id}`}
            data-testid="plan-bar-planned"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={handleKeyDown}
            onPointerCancel={cancelDrag}
            onPointerDown={(event) => startDrag(event, 'move')}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            style={barStyle(shown, timeline)}
            type="button"
          >
            {/* The handle sits just past the end, so even a one-day bar keeps its whole body for moving. */}
            {resizable ? (
              <span
                aria-hidden="true"
                className="absolute inset-y-0 left-full w-2 cursor-ew-resize rounded-r-sm bg-[var(--workbench-primary)] max-[980px]:hidden"
                data-testid="plan-bar-resize"
                onPointerDown={(event) => startDrag(event, 'resize')}
              />
            ) : null}
          </button>
        ) : placing && place ? (
          // A line with no dates gets its first bar from a date, then it moves like any other.
          <PlanPlaceBar place={place} t={t} workItem={row.workItem} />
        ) : shown ? (
          <span
            aria-hidden="true"
            className="absolute top-1 h-2.5 rounded-sm bg-[var(--workbench-text)] max-[980px]:top-0.5 max-[980px]:h-1.5"
            data-testid="plan-bar-planned"
            style={barStyle(shown, timeline)}
          />
        ) : null}
        {row.actual ? (
          // The actual bar sits between the plan and the baseline; one still in progress runs to today.
          <span
            aria-hidden="true"
            className={`absolute top-[1.125rem] h-1 rounded-sm bg-[var(--workbench-primary)] max-[980px]:hidden ${row.actual.ongoing ? 'opacity-60' : ''}`}
            data-testid="plan-bar-actual"
            style={barStyle({ startDate: row.actual.startDate, endDate: row.actual.endDate ?? (row.actual.ongoing && today > row.actual.startDate ? today : row.actual.startDate) }, timeline)}
          />
        ) : null}
        {row.baseline ? (
          <span
            aria-hidden="true"
            className="absolute bottom-0 h-1 rounded-sm bg-[var(--workbench-muted-soft)]"
            data-testid="plan-bar-baseline"
            style={barStyle(row.baseline, timeline)}
          />
        ) : null}
      </span>
    </span>
  )
}

/** Props of {@link PlanPlaceBar}. */
type PlanPlaceBarProps = {
  /** Work Item with no dates. */
  workItem: CanonicalWorkItem
  /** Date typed so far and the callbacks that keep it and review the bar. */
  place: PlanPlaceEdit
  /** Translation function. */
  t: PlanTranslator
}

/**
 * Lets a line with no dates get its first bar. The date is kept while it is typed and reviewed only
 * when the viewer asks, so typing a year digit by digit never sends a date in year 2; a day off is
 * named instead of being sent.
 *
 * @param props - Work Item and the callback that reviews the bar.
 * @returns The date field and its button.
 */
function PlanPlaceBar({ workItem, place: { value, onChange, onPlace }, t }: PlanPlaceBarProps) {
  const check = checkPlanPlaceDate(workItem, value)
  /** Reviews the bar when the typed date can carry it and no other change is being reviewed. */
  const place = () => {
    if (check.kind === 'ready' && onPlace) onPlace(check.date)
  }
  return (
    <span
      className="absolute inset-y-0 left-0 flex items-center gap-1 whitespace-nowrap text-xs text-[var(--workbench-muted)] max-[980px]:static"
      // A printed plan shows saved dates only, not a date being typed.
      data-print-hidden=""
      onClick={(event) => event.stopPropagation()}
    >
      <input
        aria-label={t('plan.edit.placeDate').replace('{title}', workItem.title)}
        className="min-h-[32px] rounded border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-1 text-xs text-[var(--workbench-text)]"
        data-plan-edit-target={`${workItem.teamId}:${workItem.id}`}
        data-testid="plan-bar-place"
        disabled={!onPlace}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          place()
        }}
        type="date"
        value={value}
      />
      <button
        className="min-h-[32px] rounded px-2 font-semibold text-[var(--workbench-text)] disabled:opacity-50"
        data-testid="plan-bar-place-submit"
        disabled={check.kind !== 'ready' || !onPlace}
        onClick={place}
        type="button"
      >
        {t('plan.edit.placeLabel')}
      </button>
      {check.kind === 'non-working' ? (
        <span className="text-[var(--workbench-danger)]" data-testid="plan-bar-place-non-working" role="status">{t('plan.edit.placeNonWorking')}</span>
      ) : null}
    </span>
  )
}

/** Props of {@link PlanTimelineHeader}. */
type PlanTimelineHeaderProps = {
  /** Today as `YYYY-MM-DD`; dates in another year show their year. */
  today: string
  /** Range the timeline covers. */
  timeline: PlanDateRange
}

/**
 * Labels the timeline with the first day of each month it covers, and its two ends.
 *
 * @param props - Timeline range.
 * @returns The timeline heading cell.
 */
function PlanTimelineHeader({ timeline, today }: PlanTimelineHeaderProps) {
  const months = listMonthStarts(timeline)
  return (
    <span className="relative block h-4">
      {months.length === 0 ? (
        <>
          <span className="absolute left-0">{formatDate(timeline.startDate, today)}</span>
          <span className="absolute right-0">{formatDate(timeline.endDate, today)}</span>
        </>
      ) : months.map((month) => (
        <span
          className="absolute whitespace-nowrap border-l border-[var(--workbench-border)] pl-1"
          key={month}
          style={{ left: `${placePlanBar({ startDate: month, endDate: month }, timeline).left}%` }}
        >
          {formatMonth(month)}
        </span>
      ))}
    </span>
  )
}

/**
 * Lists the first day of each month inside the timeline, at most twelve so labels do not overlap.
 *
 * @param timeline - Range the timeline covers.
 * @returns Month starts as `YYYY-MM-01`.
 */
function listMonthStarts(timeline: PlanDateRange): string[] {
  const months: string[] = []
  let year = Number(timeline.startDate.slice(0, 4))
  let month = Number(timeline.startDate.slice(5, 7))
  for (;;) {
    month += 1
    if (month > 12) {
      month = 1
      year += 1
    }
    // Dates end with the year 9999, and a five-digit year would sort before the end date.
    if (year > 9999) break
    const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`
    if (date > timeline.endDate) break
    months.push(date)
  }
  const step = Math.ceil(months.length / 12)
  return months.filter((_, index) => index % step === 0)
}

/**
 * Gives the timeline column a fixed width, through the variable the grid of the plan lines reads.
 *
 * @param width - Width of the timeline in pixels.
 * @returns The style of the plan lines' panel.
 */
function createPlanTrackStyle(width: number): Record<string, string> {
  return { '--plan-track': `${width}px` }
}

/**
 * Turns a range into the CSS position of its bar.
 *
 * @param range - Range to draw.
 * @param timeline - Range the timeline covers.
 * @returns Left edge and width in percent.
 */
function barStyle(range: PlanDateRange, timeline: PlanDateRange) {
  const { left, width } = placePlanBar(range, timeline)
  return { left: `${left}%`, width: `${width}%` }
}

/**
 * Describes the dates a line was actually worked on.
 *
 * @param actual - Actual range of the line.
 * @param today - Today as `YYYY-MM-DD`.
 * @param t - Translation function.
 * @returns Text such as "Actual 12/1–12/5", "Actual from 12/1, in progress", or "Started 12/1" for
 *   work that stopped without an end.
 */
function describeActualRange(actual: PlanActualRange, today: string, t: PlanTranslator): string {
  return actual.endDate
    ? t('plan.actual.range').replace('{range}', formatRange({ startDate: actual.startDate, endDate: actual.endDate }, today))
    : t(actual.ongoing ? 'plan.actual.inProgress' : 'plan.actual.startedOnly').replace('{date}', formatDate(actual.startDate, today))
}

/**
 * Describes how far the planned end moved from the baseline end.
 *
 * @param days - Days behind the baseline; negative when ahead.
 * @param t - Translation function.
 * @returns Text and color class, or undefined when there is no baseline.
 */
function describeBaselineDelay(days: number | undefined, t: PlanTranslator) {
  if (days === undefined) return undefined
  if (days > 0) {
    return { text: t('plan.baselineDelay').replace('{days}', `+${days}`), tone: 'text-[var(--workbench-danger)]' }
  }
  if (days < 0) {
    return { text: t('plan.baselineAhead').replace('{days}', String(-days)), tone: 'text-[var(--workbench-muted)]' }
  }
  return { text: t('plan.baselineOnTrack'), tone: 'text-[var(--workbench-muted)]' }
}

/**
 * Describes what a pending change asks for.
 *
 * @param change - Pending change.
 * @param today - Today as `YYYY-MM-DD`.
 * @param t - Translation function.
 * @returns Text such as "Move to 12/10".
 */
function describePendingChange(change: PlanPendingChange, today: string, t: PlanTranslator): string {
  return t(change.type === 'move' ? 'plan.pending.move' : 'plan.pending.resize')
    .replace('{date}', formatDate(change.date, today))
}

/**
 * Formats a range as `M/D–M/D`, or one date when it is a single day.
 *
 * @param range - Range to format.
 * @param today - Today as `YYYY-MM-DD`.
 * @returns The short range text.
 */
function formatRange(range: PlanDateRange, today: string): string {
  return countDaysBetween(range.startDate, range.endDate) === 0
    ? formatDate(range.endDate, today)
    : `${formatDate(range.startDate, today)}–${formatDate(range.endDate, today)}`
}

/**
 * Formats a date as `M/D` in the current year and `YYYY/M/D` in any other year.
 *
 * @param date - Date as `YYYY-MM-DD`.
 * @param today - Today as `YYYY-MM-DD`.
 * @returns The short date.
 */
function formatDate(date: string, today: string): string {
  const monthDay = `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
  return date.slice(0, 4) === today.slice(0, 4) ? monthDay : `${date.slice(0, 4)}/${monthDay}`
}

/**
 * Formats a month start as `YYYY/M` in January and `M` otherwise, so the year shows where it turns.
 *
 * @param date - Month start as `YYYY-MM-01`.
 * @returns The month label.
 */
function formatMonth(date: string): string {
  const month = Number(date.slice(5, 7))
  return month === 1 ? `${date.slice(0, 4)}/${month}` : `${month}`
}

/** Props of {@link PlanLegend}. */
type PlanLegendProps = {
  /** Translation function. */
  t: PlanTranslator
}

/**
 * Legend that names the three kinds of bars.
 *
 * @param props - Translation function.
 * @returns The legend.
 */
function PlanLegend({ t }: PlanLegendProps) {
  return (
    <span aria-label={t('plan.legend.label')} className="ml-auto flex flex-wrap items-center gap-3 text-xs text-[var(--workbench-muted)]" role="group">
      <span className="flex items-center gap-1">
        <span aria-hidden="true" className="inline-block h-2.5 w-5 rounded-sm bg-[var(--workbench-text)]" />
        {t('plan.legend.planned')}
      </span>
      <span className="flex items-center gap-1">
        <span aria-hidden="true" className="inline-block h-1 w-5 rounded-sm bg-[var(--workbench-muted-soft)]" />
        {t('plan.legend.baseline')}
      </span>
      <span className="flex items-center gap-1">
        <span aria-hidden="true" className="inline-block h-3 w-5 rounded-sm border border-dashed border-[var(--workbench-primary)] bg-[var(--workbench-primary-surface)]" />
        {t('plan.legend.pending')}
      </span>
    </span>
  )
}
