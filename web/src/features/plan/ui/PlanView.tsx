import type { CanonicalWorkItem } from '@mukuroji/contracts'
import { useId } from 'react'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { resolveWorkItemAssignee } from '../../../work-items/model/workItemDisplay'
import {
  countDaysBetween,
  placePlanBar,
  planScopeKinds,
  resolvePlanWindow,
  type PlanDateRange,
  type PlanPendingChange,
  type PlanRow,
  type PlanScope,
  type PlanRowsState,
  type PlanScopeKind,
} from '../model/planRows'

/** Translation function used by the plan. */
type PlanTranslator = (key: MessageKey) => string

/** Project the scope switch can pick. */
export type PlanProjectOption = {
  /** Project ID. */
  id: string
  /** Project name. */
  name: string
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
  /** Opens one Work Item. */
  onOpenWorkItem: (workItem: CanonicalWorkItem) => void
  /** Starts a new Work Item in the scope; without it the create button is hidden. */
  onCreate?: () => void
  /** Opens the editable Work Item list of the scope; without it the button is hidden. */
  onOpenList?: () => void
  /** Short "Team · Project" text of a Work Item, shown when the scope spans Projects. */
  describeWorkItem?: (workItem: CanonicalWorkItem) => string | undefined
  /** Today as `YYYY-MM-DD`, marked on the timeline. */
  today: string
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
 * @param props - Scope, plan lines, and callbacks.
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
  onOpenWorkItem,
  onCreate,
  onOpenList,
  describeWorkItem,
  today,
  t,
}: PlanViewProps) {
  const projectSelectId = useId()
  const timeline = resolvePlanWindow(plan.rows)
  const selectedProjectId = scope.kind === 'project' ? scope.projectId : projects[0]?.id

  /** Switches to another scope kind, starting a Project scope on the selected or first Project. */
  const changeScopeKind = (kind: PlanScopeKind) => {
    if (!onScopeChange) return
    if (kind === 'mine') onScopeChange({ kind: 'mine' })
    else if (kind === 'team') onScopeChange({ kind: 'team', teamId })
    else if (selectedProjectId) onScopeChange({ kind: 'project', teamId, projectId: selectedProjectId })
  }

  return (
    <section className="grid gap-3" data-testid="plan">
      <div className="flex flex-wrap items-center gap-3">
        {onScopeChange ? (
          <div
            aria-label={t('plan.scope.label')}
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
          <label className="flex items-center gap-2 text-sm" htmlFor={projectSelectId}>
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
        <label className="flex min-h-[44px] items-center gap-2 text-sm">
          <input
            checked={includeCompleted}
            data-testid="plan-include-completed"
            onChange={(event) => onIncludeCompletedChange(event.target.checked)}
            type="checkbox"
          />
          {t('plan.includeCompleted')}
        </label>
        <PlanLegend t={t} />
        {onOpenList ? (
          <button
            className="workbench-button-secondary min-h-[44px] px-4 text-sm font-semibold"
            data-testid="plan-open-list"
            onClick={onOpenList}
            type="button"
          >
            {t('plan.openList')}
          </button>
        ) : null}
        {onCreate ? (
          <button
            className="workbench-button-primary min-h-[44px] px-4 text-sm font-semibold"
            data-testid="plan-create"
            onClick={onCreate}
            type="button"
          >
            {t('plan.create')}
          </button>
        ) : null}
      </div>
      {onScopeChange && projects.length === 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-no-projects">{t('plan.noProjects')}</p>
      ) : null}
      {plan.failedProjectCount > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-project-records-unavailable" role="status">
          <span>{t('plan.projectRecordsUnavailable').replace('{count}', String(plan.failedProjectCount))}</span>
          <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" onClick={plan.retry} type="button">
            {t('plan.retry')}
          </button>
        </div>
      ) : null}
      {plan.hierarchyUnavailable ? (
        <div className="flex flex-wrap items-center gap-2 text-app-meta text-[var(--workbench-muted)]" data-testid="plan-hierarchy-unavailable" role="status">
          <span>{t('plan.hierarchyUnavailable')}</span>
          <button className="min-h-[44px] px-3 font-semibold text-[var(--workbench-text)]" onClick={plan.retry} type="button">
            {t('plan.retry')}
          </button>
        </div>
      ) : null}
      {plan.annotationsLoading && !plan.isLoading && !plan.error && plan.rows.length > 0 ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-annotations-loading" role="status">
          {t('plan.annotationsLoading')}
        </p>
      ) : null}
      {plan.error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-2 text-app-meta text-[var(--workbench-danger)]"
          data-testid="plan-error"
          role="alert"
        >
          <span>{t('plan.loadError')}</span>
          <button className="min-h-[44px] px-3 font-semibold" onClick={plan.retry} type="button">
            {t('plan.retry')}
          </button>
        </div>
      ) : plan.isLoading ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="plan-loading" role="status">{t('plan.loading')}</p>
      ) : plan.rows.length === 0 ? (
        <p className="workbench-panel px-4 py-6 text-sm text-[var(--workbench-muted)]" data-testid="plan-empty">
          {t('plan.empty')}
        </p>
      ) : (
        <div className="workbench-panel overflow-x-auto">
          <p className="sr-only" data-testid="plan-count">{t('plan.count').replace('{count}', String(plan.rows.length))}</p>
          <div
            aria-hidden="true"
            className="grid min-w-[52rem] grid-cols-[4.5rem_minmax(12rem,2fr)_8rem_9.5rem_minmax(14rem,3fr)] items-end gap-x-3 border-b border-[var(--workbench-border)] px-3 py-2 text-xs font-semibold text-[var(--workbench-muted)] max-[980px]:hidden"
          >
            <span>{t('plan.column.wbs')}</span>
            <span>{t('plan.column.title')}</span>
            <span>{t('plan.column.assignee')}</span>
            <span>{t('plan.column.dates')}</span>
            {timeline ? <PlanTimelineHeader timeline={timeline} today={today} /> : <span>{t('plan.column.timeline')}</span>}
          </div>
          <ul className="min-w-[52rem] max-[980px]:min-w-0" data-testid="plan-rows">
            {plan.rows.map((row) => (
              <li className="border-b border-[var(--workbench-border)] last:border-b-0" key={`${row.workItem.teamId}:${row.workItem.id}`}>
                <PlanLine
                  {...(describeWorkItem && scope.kind === 'mine' ? { context: describeWorkItem(row.workItem) } : {})}
                  onOpen={() => onOpenWorkItem(row.workItem)}
                  row={row}
                  t={t}
                  today={today}
                  {...(timeline ? { timeline } : {})}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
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
  /** Translation function. */
  t: PlanTranslator
}

/**
 * Renders one plan line as a button that opens the Work Item.
 *
 * @param props - Line, timeline range, and callbacks.
 * @returns The WBS number, title, assignee, dates, and the timeline bars.
 */
function PlanLine({ row, timeline, context, today, onOpen, t }: PlanLineProps) {
  const { workItem } = row
  const assignee = workItem.assigneeUserId ? resolveWorkItemAssignee(workItem) : t('plan.unassigned')
  const dates = row.planned ? formatRange(row.planned, today) : t('plan.unscheduled')
  const delay = describeBaselineDelay(row.baselineEndDelayDays, t)

  return (
    <button
      className="grid min-h-[44px] w-full grid-cols-[4.5rem_minmax(12rem,2fr)_8rem_9.5rem_minmax(14rem,3fr)] items-center gap-x-3 px-3 py-2 text-left text-sm text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)] max-[980px]:grid-cols-[minmax(0,1fr)] max-[980px]:gap-y-1"
      data-testid="plan-row"
      onClick={onOpen}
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
        {context ? <span className="block truncate text-xs text-[var(--workbench-muted)]">{context}</span> : null}
        {row.pendingChanges.length > 0 ? (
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
      </span>
      <span className="hidden text-xs text-[var(--workbench-muted)] max-[980px]:block">
        {[assignee, dates, delay?.text].filter(Boolean).join(' · ')}
      </span>
      {timeline ? <PlanTrack row={row} t={t} today={today} timeline={timeline} /> : <span />}
    </button>
  )
}

/** Props of {@link PlanTrack}. */
type PlanTrackProps = {
  /** Plan line whose bars to draw. */
  row: PlanRow
  /** Range the timeline covers. */
  timeline: PlanDateRange
  /** Today as `YYYY-MM-DD`. */
  today: string
  /** Translation function. */
  t: PlanTranslator
}

/**
 * Draws one line's bars: the planned bar, the baseline under it, and each pending change as a
 * dashed outline.
 *
 * @param props - Line and timeline range.
 * @returns The timeline cell of the line.
 */
function PlanTrack({ row, timeline, today, t }: PlanTrackProps) {
  const todayInWindow = today >= timeline.startDate && today <= timeline.endDate
  return (
    <span className="block">
      {/* The bars are drawn only; the baseline range is read out here. */}
      {row.baseline ? (
        <span className="sr-only">{t('plan.baselineRange').replace('{range}', formatRange(row.baseline, today))}</span>
      ) : null}
      <span aria-hidden="true" className="relative block h-7 max-[980px]:h-4" data-testid="plan-track">
        {todayInWindow ? (
          <span
            className="absolute inset-y-0 w-px bg-[var(--workbench-border-strong)]"
            style={{ left: `${placePlanBar({ startDate: today, endDate: today }, timeline).left}%` }}
            title={t('plan.today')}
          />
        ) : null}
        {row.pendingChanges.map((change) => change.proposed ? (
          <span
            className="absolute top-0.5 h-3.5 rounded-sm border border-dashed border-[var(--workbench-primary)] bg-[var(--workbench-primary-surface)] max-[980px]:h-2.5"
            data-testid="plan-bar-pending"
            key={`${change.changeRequestId}:${change.type}`}
            style={barStyle(change.proposed, timeline)}
          />
        ) : null)}
        {row.planned ? (
          <span
            className="absolute top-1 h-2.5 rounded-sm bg-[var(--workbench-text)] max-[980px]:top-0.5 max-[980px]:h-1.5"
            data-testid="plan-bar-planned"
            style={barStyle(row.planned, timeline)}
          />
        ) : null}
        {row.baseline ? (
          <span
            className="absolute bottom-1 h-1 rounded-sm bg-[var(--workbench-muted-soft)] max-[980px]:bottom-0"
            data-testid="plan-bar-baseline"
            style={barStyle(row.baseline, timeline)}
          />
        ) : null}
      </span>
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
    const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`
    if (date > timeline.endDate) break
    months.push(date)
  }
  const step = Math.ceil(months.length / 12)
  return months.filter((_, index) => index % step === 0)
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
