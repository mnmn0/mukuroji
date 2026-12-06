import { AGENT_RUN_OUTCOMES, AGENT_RUN_RUNTIMES, type AgentRunOutcome, type AgentRunRuntime, type AgentRunStopReason } from '@mukuroji/contracts'
import { useState, type MouseEvent } from 'react'
import {
  RUN_HISTORY_PERIOD_DAYS,
  countRunHistoryStopReasons,
  filterRunHistoryRows,
  runDurationMinutes,
  runHistoryProjectName,
  type RunHistory,
  type RunHistoryPeriodDays,
  type RunHistoryRow,
} from '../model/runHistory'
import type { RunHistoryLabels } from './runHistoryLabels'

/** Filter values of the Run history. */
export type RunHistoryFilterState = {
  /** Period length in days. */
  days: RunHistoryPeriodDays
  /** One Team, or empty for every Team. */
  teamId: string
  /** One outcome, or empty for every outcome. */
  outcome: AgentRunOutcome | ''
  /** One runtime, or empty for every runtime. */
  runtime: AgentRunRuntime | ''
  /** Team-qualified key of one Project, or empty for every Project. */
  projectId: string
  /** Whether only the viewer's own runs are shown. */
  mineOnly: boolean
}

/** A selectable Team or Project. */
export type RunHistoryOption = {
  /** ID. */
  id: string
  /** Display name. */
  name: string
}

/** Props of the Run history view. */
export type RunHistoryViewProps = {
  /** Page text. */
  labels: RunHistoryLabels
  /** Current filters. */
  filters: RunHistoryFilterState
  /** Teams the viewer can view. */
  teams: readonly RunHistoryOption[]
  /** Projects of the selected Team, or of every Team, identified by Team-qualified key. */
  projects: readonly RunHistoryOption[]
  /** Merged history, once loaded. */
  history?: RunHistory
  /** True while the first read of the current filters runs. */
  isLoading: boolean
  /** Failure message of the last read. */
  errorMessage?: string
  /** Project names by Team-qualified key. */
  projectNames: Readonly<Record<string, string>>
  /** Formats a timestamp for display. */
  formatDateTime: (value: string) => string
  /** Link of a row's Work Item. */
  getWorkItemHref: (row: RunHistoryRow) => string
  /** Opens an in-app link. */
  onNavigate: (href: string) => void
  /** Changes the filters. */
  onFiltersChange: (filters: RunHistoryFilterState) => void
  /** Reads the history again. */
  onRetry: () => void
  /** Downloads the shown rows as CSV. */
  onDownload: (rows: readonly RunHistoryRow[]) => void
}

/** Text color of each stop reason: amber for what waits on a person, red for a failed check. */
const stopReasonTextClasses: Record<AgentRunStopReason, string> = {
  'waiting-on-person': 'text-[var(--workbench-primary-text)]',
  'verification-failed': 'text-[var(--workbench-danger)]',
  released: 'text-[var(--workbench-muted)]',
  stalled: 'text-[var(--workbench-muted)]',
  'no-report': 'text-[var(--workbench-muted)]',
  other: 'text-[var(--workbench-muted)]',
}

/** Marker color of each stop reason; the reason name always accompanies it. */
const stopReasonMarkerClasses: Record<AgentRunStopReason, string> = {
  'waiting-on-person': 'bg-[var(--workbench-primary)]',
  'verification-failed': 'bg-[var(--workbench-danger)]',
  released: 'bg-[var(--workbench-border-strong)]',
  stalled: 'bg-[var(--workbench-border-strong)]',
  'no-report': 'bg-[var(--workbench-border-strong)]',
  other: 'bg-[var(--workbench-border-strong)]',
}

/**
 * Tells whether a value is a finished-run outcome.
 *
 * @param value - Raw option value.
 * @returns True for a known outcome.
 */
function isOutcome(value: string): value is AgentRunOutcome {
  return AGENT_RUN_OUTCOMES.some((outcome) => outcome === value)
}

/**
 * Tells whether a value is a client runtime.
 *
 * @param value - Raw option value.
 * @returns True for a known runtime.
 */
function isRuntime(value: string): value is AgentRunRuntime {
  return AGENT_RUN_RUNTIMES.some((runtime) => runtime === value)
}

/** Props of one filter select. */
type FilterSelectProps = {
  /** Visible label. */
  label: string
  /** Selected value. */
  value: string
  /** Options in display order. */
  options: readonly { /** Option value. */ value: string; /** Option text. */ label: string }[]
  /** Receives the selected value. */
  onChange: (value: string) => void
}

/**
 * Renders one labelled filter select.
 *
 * @param props - Label, value, and options.
 * @returns The select.
 */
function FilterSelect({ label, value, options, onChange }: FilterSelectProps) {
  return (
    <label className="grid min-w-0 gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
      {label}
      <select
        className="min-h-[44px] min-w-0 max-w-[16rem] rounded-md border border-[var(--workbench-border)] bg-[var(--workbench-canvas)] px-2 text-sm font-medium text-[var(--workbench-text)]"
        onChange={(event) => onChange(event.target.value)}
        value={value}
      >
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  )
}

/**
 * Shows finished agent runs across Teams with period, Team, outcome, runtime, Project, and scope
 * filters. Before the list it counts why runs did not finish as completed, and each reason filters
 * the loaded rows. Phone width lists one run per row; wider screens show a table. The shown rows are
 * offered as CSV.
 *
 * @param props - History, filters, and callbacks.
 * @returns The Run history view.
 */
export function RunHistoryView({
  labels,
  filters,
  teams,
  projects,
  history,
  isLoading,
  errorMessage,
  projectNames,
  formatDateTime,
  getWorkItemHref,
  onNavigate,
  onFiltersChange,
  onRetry,
  onDownload,
}: RunHistoryViewProps) {
  const [selectedReason, setSelectedReason] = useState<AgentRunStopReason>()
  const rows = history?.rows ?? []
  const reasonCounts = countRunHistoryStopReasons(rows)
  // A reason that no loaded run has any more, after a new read, filters nothing.
  const activeReason = reasonCounts.some((entry) => entry.reason === selectedReason) ? selectedReason : undefined
  const shown = filterRunHistoryRows(rows, activeReason)

  /**
   * Opens a Work Item link in the app unless the browser should handle the click.
   *
   * @param event - Click on the link.
   * @param href - Link target.
   */
  const navigate = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onNavigate(href)
  }

  return (
    <section aria-label={labels.title} className="flex min-w-0 flex-col gap-4">
      <div aria-label={labels.filters} className="flex flex-wrap items-end gap-3" role="group">
        <FilterSelect
          label={labels.period}
          onChange={(value) => {
            const days = RUN_HISTORY_PERIOD_DAYS.find((candidate) => String(candidate) === value)
            if (days !== undefined) onFiltersChange({ ...filters, days })
          }}
          options={RUN_HISTORY_PERIOD_DAYS.map((days) => ({ value: String(days), label: labels.periodDays.replace('{days}', String(days)) }))}
          value={String(filters.days)}
        />
        <FilterSelect
          label={labels.team}
          onChange={(teamId) => onFiltersChange({ ...filters, teamId, projectId: '' })}
          options={[{ value: '', label: labels.allTeams }, ...teams.map((team) => ({ value: team.id, label: team.name }))]}
          value={filters.teamId}
        />
        <FilterSelect
          label={labels.project}
          onChange={(projectId) => onFiltersChange({ ...filters, projectId })}
          options={[{ value: '', label: labels.allProjects }, ...projects.map((project) => ({ value: project.id, label: project.name }))]}
          value={filters.projectId}
        />
        <FilterSelect
          label={labels.outcome}
          onChange={(value) => onFiltersChange({ ...filters, outcome: isOutcome(value) ? value : '' })}
          options={[{ value: '', label: labels.allOutcomes }, ...AGENT_RUN_OUTCOMES.map((outcome) => ({ value: outcome, label: labels.outcomes[outcome] }))]}
          value={filters.outcome}
        />
        <FilterSelect
          label={labels.runtime}
          onChange={(value) => onFiltersChange({ ...filters, runtime: isRuntime(value) ? value : '' })}
          options={[{ value: '', label: labels.allRuntimes }, ...AGENT_RUN_RUNTIMES.map((runtime) => ({ value: runtime, label: labels.runtimes[runtime] }))]}
          value={filters.runtime}
        />
        <FilterSelect
          label={labels.scope}
          onChange={(value) => onFiltersChange({ ...filters, mineOnly: value === 'mine' })}
          options={[{ value: 'all', label: labels.scopeAll }, { value: 'mine', label: labels.scopeMine }]}
          value={filters.mineOnly ? 'mine' : 'all'}
        />
        <button
          className="workbench-button-secondary min-h-[44px] px-3"
          disabled={shown.length === 0}
          onClick={() => onDownload(shown)}
          type="button"
        >
          {labels.download}
        </button>
      </div>
      {teams.length === 0 ? <p className="text-sm text-[var(--workbench-muted)]">{labels.noTeams}</p> : null}
      {isLoading ? <p aria-live="polite" className="text-sm text-[var(--workbench-muted)]">{labels.loading}</p> : null}
      {errorMessage ? (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-3 py-2 text-sm text-[var(--workbench-danger)]" role="alert">
          <span>{errorMessage}</span>
          <button className="workbench-button-secondary min-h-[44px] px-3" onClick={onRetry} type="button">{labels.retry}</button>
        </div>
      ) : null}
      {history?.deniedTeamNames && history.deniedTeamNames.length > 0 ? (
        <p className="text-xs text-[var(--workbench-muted)]" data-testid="run-history-denied-teams">
          {labels.deniedTeams.replace('{teams}', history.deniedTeamNames.join(', '))}
        </p>
      ) : null}
      {history?.hasMore ? (
        <p className="rounded-md border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-3 py-2 text-xs font-semibold text-[var(--workbench-warning)]" role="note">{labels.incomplete}</p>
      ) : null}
      {reasonCounts.length > 0 && !errorMessage ? (
        <section aria-label={labels.stopReasonsTitle} className="grid gap-2" data-testid="run-history-stop-reasons">
          <h2 className="text-app-body font-semibold text-[var(--workbench-text)]">{labels.stopReasonsTitle}</h2>
          <div className="flex flex-wrap items-center gap-2">
            {reasonCounts.map(({ reason, count }) => (
              <button
                aria-pressed={reason === activeReason}
                className={`flex min-h-[44px] items-center gap-2 rounded-md border px-3 text-sm font-semibold transition-colors ${reason === activeReason ? 'border-[var(--workbench-primary-hover)] bg-[var(--workbench-primary-surface)]' : 'border-[var(--workbench-border)] bg-[var(--workbench-surface)] hover:border-[var(--workbench-border-strong)]'}`}
                key={reason}
                onClick={() => setSelectedReason(reason === activeReason ? undefined : reason)}
                type="button"
              >
                <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${stopReasonMarkerClasses[reason]}`} />
                <span className={stopReasonTextClasses[reason]}>{labels.stopReasons[reason]}</span>
                <span className="tabular-nums text-[var(--workbench-text)]">{count}</span>
              </button>
            ))}
            {activeReason === undefined ? null : (
              <button
                className="min-h-[44px] px-2 text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
                onClick={() => setSelectedReason(undefined)}
                type="button"
              >
                {labels.clearStopReason}
              </button>
            )}
          </div>
        </section>
      ) : null}
      {history && !errorMessage ? (
        <p className="text-xs text-[var(--workbench-muted)]">{labels.count.replace('{count}', String(shown.length))}</p>
      ) : null}
      {history && rows.length === 0 && !errorMessage && teams.length > 0 ? (
        <p className="text-sm text-[var(--workbench-muted)]">{labels.empty}</p>
      ) : null}
      {shown.length > 0 ? (
        <>
          <ul className="divide-y divide-[var(--workbench-border)] overflow-hidden rounded-md border border-[var(--workbench-border)] bg-[var(--workbench-surface)] min-[760px]:hidden">
            {shown.map((row) => {
              const href = getWorkItemHref(row)
              const duration = runDurationMinutes(row)
              const project = runHistoryProjectName(row, projectNames)
              return (
                <li className="grid min-w-0 gap-1 px-4 py-3" data-testid="run-history-item" key={`${row.teamId}:${row.runId}`}>
                  <StopReason labels={labels} row={row} />
                  <a
                    className="flex min-h-[44px] items-center break-words text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline"
                    href={href}
                    onClick={(event) => navigate(event, href)}
                  >
                    {row.workItemTitle}
                  </a>
                  <p className="flex flex-wrap gap-x-2 text-xs text-[var(--workbench-muted)]">
                    <span className="font-semibold text-[var(--workbench-text)]">{row.outcome === undefined ? '' : labels.outcomes[row.outcome]}</span>
                    {row.finishedAt ? <span className="tabular-nums">{formatDateTime(row.finishedAt)}</span> : null}
                    {duration === undefined ? null : <span className="tabular-nums">{labels.durationValue.replace('{minutes}', String(duration))}</span>}
                  </p>
                  <p className="flex flex-wrap gap-x-2 text-xs text-[var(--workbench-muted)]">
                    <span>{row.teamName}</span>
                    {project === '' ? null : <span>{project}</span>}
                    <span className="text-[var(--workbench-agent-text)]">{row.agentName}</span>
                    {row.agentName === labels.runtimes[row.runtime] ? null : <span>{labels.runtimes[row.runtime]}</span>}
                  </p>
                </li>
              )
            })}
          </ul>
          <div className="hidden overflow-x-auto rounded-md border border-[var(--workbench-border)] bg-[var(--workbench-surface)] min-[760px]:block">
            <table className="w-full min-w-[60rem] border-collapse text-left text-sm">
              <thead className="bg-[var(--workbench-surface-muted)] text-xs text-[var(--workbench-muted)]">
                <tr>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.stopReason}</th>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.workItem}</th>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.outcome}</th>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.finishedAt}</th>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.team}</th>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.project}</th>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.agentName}</th>
                  <th className="px-3 py-2 font-semibold" scope="col">{labels.headings.runtime}</th>
                  <th className="px-3 py-2 text-right font-semibold" scope="col">{labels.headings.durationMinutes}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => {
                  const href = getWorkItemHref(row)
                  const duration = runDurationMinutes(row)
                  return (
                    <tr className="border-t border-[var(--workbench-border)] align-top" data-testid="run-history-row" key={`${row.teamId}:${row.runId}`}>
                      <td className="w-[20rem] max-w-[20rem] px-3 py-2"><StopReason labels={labels} row={row} /></td>
                      <td className="max-w-[20rem] px-3 py-2">
                        <a className="text-[var(--workbench-primary-text)] underline-offset-2 hover:underline" href={href} onClick={(event) => navigate(event, href)}>
                          {row.workItemTitle}
                        </a>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">{row.outcome === undefined ? '' : labels.outcomes[row.outcome]}</td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{row.finishedAt ? formatDateTime(row.finishedAt) : ''}</td>
                      <td className="whitespace-nowrap px-3 py-2">{row.teamName}</td>
                      <td className="px-3 py-2">{runHistoryProjectName(row, projectNames)}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-[var(--workbench-agent-text)]">{row.agentName}</td>
                      <td className="whitespace-nowrap px-3 py-2">{labels.runtimes[row.runtime]}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{duration === undefined ? '' : String(duration)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </section>
  )
}

/**
 * Shows why a run did not finish as completed and the start of its last report; nothing for a
 * completed run.
 *
 * @param props - Row and text.
 * @returns Reason and excerpt, or nothing.
 */
function StopReason({ labels, row }: {
  /** Page text. */
  labels: RunHistoryLabels
  /** Run history row. */
  row: RunHistoryRow
}) {
  if (row.stopReason === undefined) return null
  return (
    <div className="grid min-w-0 gap-0.5">
      <p className={`flex items-center gap-1.5 text-xs font-semibold ${stopReasonTextClasses[row.stopReason]}`}>
        <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${stopReasonMarkerClasses[row.stopReason]}`} />
        {labels.stopReasons[row.stopReason]}
      </p>
      {row.latestReport?.excerpt ? (
        <p className="line-clamp-2 break-words text-xs leading-5 text-[var(--workbench-text)]">{row.latestReport.excerpt}</p>
      ) : null}
    </div>
  )
}
