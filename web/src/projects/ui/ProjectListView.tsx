import { useId, useRef, useState, type ComponentType } from 'react'
import { Link } from 'react-router'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'
import type { ArchiveImpactGateProps } from '../../shared/ui/archive-impact'
import { ArchiveIcon } from '../../shared/ui/icons'
import { createProjectTabPath } from '../../shared/routing/paths'
import {
  isProjectAttentionThreshold,
  PROJECT_LIST_GROUPS,
  type ProjectAttentionReason,
  type ProjectListGroup,
  type ProjectListRow,
} from '../model/projectAttention'
import { ProjectArchiveDialog } from './ProjectArchiveDialog'

/** Props of the Project list. */
export type ProjectListViewProps = {
  /** Rows in list order. */
  rows: readonly ProjectListRow[]
  /** Projects the reader may not read, shown only as a count. */
  hiddenProjectCount: number
  /** Teams whose metrics could not be read; their Projects stay listed without them. */
  failedTeamNames: readonly string[]
  /** Whether a Team's Factory board could not be read, so Agent Run failures may be missing. */
  agentRunsFailed?: boolean | undefined
  /** Whether a Team's Factory board was read only up to its bound, so Agent Run failures may be missing. */
  agentRunsTruncated?: boolean | undefined
  /** Whether the health and update freshness of the Projects could not be read. */
  planningFailed?: boolean | undefined
  /** Teams whose metrics are over a read bound; their Projects stay listed without them. */
  tooLargeTeamNames: readonly string[]
  /** Whether the Workspace has more Teams than the metrics read at once; the Projects stay listed. */
  tooManyTeams: boolean
  /** Text the rows are filtered by. */
  query: string
  /** Locale used to format dates. */
  locale: Locale
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
  /** Changes the filter text. */
  onQueryChange: (query: string) => void
  /** Reads the failed Teams, Factory boards, and the Planning snapshot again. */
  onRetry: () => void
  /** Archives a Project after confirmation; absent when the reader may not archive. */
  onArchiveProject?: ((row: ProjectListRow) => Promise<void>) | undefined
  /** Reads what archiving a Project affects, when the reader may read it. */
  ArchiveImpactGate?: ComponentType<ArchiveImpactGateProps> | undefined
}

/**
 * Lists every readable Project of the Workspace in the order it needs attention: running
 * Projects that cross a threshold (3 days late, 90% of budget, an old update) first, then the
 * rest of the running ones, then proposed, on-hold, and closed Projects.
 *
 * @param props - Rows and handlers.
 * @returns The Project list.
 */
export function ProjectListView({
  ArchiveImpactGate,
  agentRunsFailed = false,
  agentRunsTruncated = false,
  failedTeamNames,
  hiddenProjectCount,
  locale,
  onArchiveProject,
  onQueryChange,
  onRetry,
  planningFailed = false,
  query,
  rows,
  t,
  tooLargeTeamNames,
  tooManyTeams,
}: ProjectListViewProps) {
  const searchId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const [archiveTarget, setArchiveTarget] = useState<ProjectListRow>()
  const [isArchiving, setIsArchiving] = useState(false)
  const [archiveError, setArchiveError] = useState(false)
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const visibleRows = normalizedQuery
    ? rows.filter((row) =>
        `${row.projectName}\n${row.teamName}\n${row.ownerName ?? ''}`.toLocaleLowerCase().includes(normalizedQuery))
    : rows

  /** Closes the archive confirmation unless a request is running. */
  const closeArchiveDialog = () => {
    if (isArchiving) return
    setArchiveTarget(undefined)
    setArchiveError(false)
  }

  /** Archives the confirmed Project and returns focus to the list. */
  const confirmArchive = async () => {
    if (!archiveTarget || !onArchiveProject) return
    setIsArchiving(true)
    setArchiveError(false)
    try {
      await onArchiveProject(archiveTarget)
      setArchiveTarget(undefined)
      window.requestAnimationFrame(() => listRef.current?.focus())
    } catch {
      setArchiveError(true)
    } finally {
      setIsArchiving(false)
    }
  }

  return (
    <div className="mx-auto grid w-full max-w-[1080px] gap-5 focus:outline-none" data-testid="project-list" ref={listRef} tabIndex={-1}>
      <div className="flex flex-wrap items-center gap-3">
        <label className="sr-only" htmlFor={searchId}>{t('projects.list.search')}</label>
        <input
          className="workbench-input min-h-[44px] w-full max-w-[360px] px-3"
          id={searchId}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={t('projects.list.search')}
          type="search"
          value={query}
        />
        {hiddenProjectCount > 0 ? (
          <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="project-list-hidden">
            {t('projects.list.hidden').replace('{count}', String(hiddenProjectCount))}
          </p>
        ) : null}
      </div>

      {tooManyTeams ? (
        <p className="rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-3 text-app-body font-semibold text-[var(--workbench-warning)]" role="status">
          {t('projects.list.tooManyTeams')}
        </p>
      ) : null}
      {failedTeamNames.length > 0 || tooLargeTeamNames.length > 0 || planningFailed || agentRunsFailed || agentRunsTruncated ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-3"
          data-testid="project-list-team-errors"
          role="status"
        >
          <div className="grid gap-1 text-app-body font-semibold text-[var(--workbench-warning)]">
            {failedTeamNames.length > 0 ? (
              <p>{t('projects.list.failedTeams').replace('{teams}', failedTeamNames.join('、'))}</p>
            ) : null}
            {planningFailed ? <p>{t('projects.list.planningFailed')}</p> : null}
            {agentRunsFailed ? <p>{t('projects.list.agentRunsFailed')}</p> : null}
            {agentRunsTruncated ? <p>{t('projects.list.agentRunsTruncated')}</p> : null}
            {tooLargeTeamNames.length > 0 ? (
              <p>{t('projects.list.tooLargeTeams').replace('{teams}', tooLargeTeamNames.join('、'))}</p>
            ) : null}
          </div>
          {failedTeamNames.length > 0 || planningFailed || agentRunsFailed ? (
            <button className="workbench-button-secondary min-h-[44px] px-4" onClick={onRetry} type="button">
              {t('workspace.error.retry')}
            </button>
          ) : null}
        </div>
      ) : null}

      {visibleRows.length === 0 ? (
        <p className="rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-5 py-10 text-center text-app-body text-[var(--workbench-muted)]">
          {t(normalizedQuery ? 'projects.list.noMatch' : 'projects.list.empty')}
        </p>
      ) : (
        PROJECT_LIST_GROUPS.map((group) => (
          <ProjectListGroupSection
            group={group}
            key={group}
            locale={locale}
            onArchive={onArchiveProject ? setArchiveTarget : undefined}
            rows={visibleRows.filter((row) => row.group === group)}
            t={t}
          />
        ))
      )}

      {archiveTarget && onArchiveProject ? (
        <ProjectArchiveDialog
          ArchiveImpactGate={ArchiveImpactGate}
          error={archiveError}
          isBusy={isArchiving}
          project={archiveTarget}
          t={t}
          onClose={closeArchiveDialog}
          onConfirm={() => void confirmArchive()}
        />
      ) : null}
    </div>
  )
}

/** Props of one group of the list. */
type ProjectListGroupSectionProps = {
  /** Group shown. */
  group: ProjectListGroup
  /** Rows of the group. */
  rows: readonly ProjectListRow[]
  /** Locale used to format dates. */
  locale: Locale
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
  /** Opens the archive confirmation for a row, when the reader may archive. */
  onArchive?: ((row: ProjectListRow) => void) | undefined
}

/**
 * Renders one group of the list, or nothing when it is empty.
 *
 * @param props - Group and rows.
 * @returns The group section.
 */
function ProjectListGroupSection({ group, locale, onArchive, rows, t }: ProjectListGroupSectionProps) {
  const titleId = useId()
  if (rows.length === 0) return null
  return (
    <section aria-labelledby={titleId} className="grid gap-2" data-testid={`project-list-group-${group}`}>
      <h2 className="flex items-center gap-2 text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>
        {t(`projects.list.group.${group}`)}
        <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-muted)]">{rows.length}</span>
      </h2>
      <ul className="divide-y divide-[var(--workbench-border)] overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
        {rows.map((row) => <ProjectListItem key={row.key} locale={locale} onArchive={onArchive} row={row} t={t} />)}
      </ul>
    </section>
  )
}

/** Props of one row. */
type ProjectListItemProps = {
  /** Row shown. */
  row: ProjectListRow
  /** Locale used to format dates. */
  locale: Locale
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
  /** Opens the archive confirmation for the row, when the reader may archive. */
  onArchive?: ((row: ProjectListRow) => void) | undefined
}

/**
 * Renders one Project: its name and Team, why it needs attention, and its progress, delay,
 * budget, and latest update. Values that cross a threshold are shown strongly.
 *
 * @param props - Row and translator.
 * @returns The list item.
 */
function ProjectListItem({ locale, onArchive, row, t }: ProjectListItemProps) {
  /** Tells whether the row crosses the threshold of the given kind, so its value is shown strongly. */
  const crosses = (kind: ProjectAttentionReason['kind']) => row.reasons.some((reason) => reason.kind === kind)
  const isStrong = row.reasons.some(isProjectAttentionThreshold)
  return (
    <li
      className={`flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 ${isStrong ? 'bg-[var(--workbench-warning-surface)]' : ''}`}
      data-testid={`project-list-row-${row.teamId}-${row.projectId}`}
    >
      <div className="min-w-0 flex-[1_1_300px]">
        <Link
          className="block max-w-full truncate text-app-body font-semibold text-[var(--workbench-text)] hover:underline"
          to={createProjectTabPath(row.projectId, row.teamId, 'overview')}
        >
          {row.projectName}
        </Link>
        <p className="mt-0.5 truncate text-app-caption text-[var(--workbench-muted)]">
          {[row.teamName, row.ownerName, t(`projects.lifecycle.${row.lifecycleState}`)].filter(Boolean).join(' · ')}
        </p>
        {row.reasons.length > 0 ? (
          <p className="mt-1 text-app-caption font-semibold text-[var(--workbench-primary-text)]" data-testid="project-list-reasons">
            {row.reasons.map((reason) => formatReason(reason, t)).join('、')}
          </p>
        ) : null}
      </div>
      <dl className="grid flex-[1_1_420px] grid-cols-4 gap-3 text-app-caption max-[600px]:grid-cols-2">
        <Metric label={t('projects.list.metric.progress')} value={row.progress === undefined ? '—' : `${row.progress}%`} />
        <Metric
          label={t('projects.list.metric.delay')}
          strong={crosses('delay')}
          value={row.delayDays === undefined ? '—' : t('projects.list.days').replace('{count}', String(row.delayDays))}
        />
        <Metric
          label={t('projects.list.metric.budget')}
          strong={crosses('budget')}
          value={row.budgetPercent === undefined ? '—' : `${row.budgetPercent}%`}
          {...(row.budgetHasOtherCurrencyCost ? { note: t('projects.list.budgetOtherCurrency') } : {})}
        />
        <Metric
          label={t('projects.list.metric.update')}
          strong={crosses('update')}
          value={row.latestUpdateAt ? formatDate(row.latestUpdateAt, locale) : row.updateUnknown ? '—' : t('projects.list.noUpdate')}
        />
      </dl>
      {onArchive ? (
        <button
          aria-label={t('projects.directory.archive.label').replace('{name}', row.projectName)}
          className="grid h-11 w-11 flex-none place-items-center rounded-lg text-[var(--workbench-muted)] transition-colors hover:bg-red-50 hover:text-fg-red-700 focus:outline-none focus:ring-2 focus:ring-[var(--workbench-focus)] focus:ring-offset-2"
          type="button"
          onClick={() => onArchive(row)}
        >
          <ArchiveIcon className="h-5 w-5 fill-none stroke-current [stroke-linecap:round] [stroke-linejoin:round] [stroke-width:1.7]" />
        </button>
      ) : null}
    </li>
  )
}

/** Props of one metric of a row. */
type MetricProps = {
  /** Metric name. */
  label: string
  /** Formatted value. */
  value: string
  /** Whether the value crosses a threshold. */
  strong?: boolean
  /** Short caveat shown under the value, when the value leaves something out. */
  note?: string
}

/**
 * Renders one labeled metric.
 *
 * @param props - Label and value.
 * @returns A description list entry.
 */
function Metric({ label, note, strong = false, value }: MetricProps) {
  return (
    <div className="min-w-0">
      <dt className="text-[var(--workbench-muted)]">{label}</dt>
      <dd className={`mt-0.5 tabular-nums ${strong ? 'font-bold text-[var(--workbench-danger)]' : 'font-semibold text-[var(--workbench-text)]'}`}>
        {value}
      </dd>
      {note ? <dd className="mt-0.5 text-[var(--workbench-warning)]">{note}</dd> : null}
    </div>
  )
}

/**
 * Says one reason in a few words.
 *
 * @param reason - Reason to describe.
 * @param t - Translator.
 * @returns The phrase.
 */
function formatReason(reason: ProjectAttentionReason, t: (key: MessageKey) => string): string {
  switch (reason.kind) {
    case 'delay':
      return t('projects.list.reason.delay').replace('{count}', String(reason.days))
    case 'budget':
      return t('projects.list.reason.budget').replace('{percent}', String(reason.percent))
    case 'update':
      return t(`projects.list.reason.update.${reason.state}`)
    case 'health':
      return t(`planning.health.${reason.health}`)
    case 'overdue':
      return t('projects.list.reason.overdue').replace('{count}', String(reason.count))
    case 'risk':
      return t(`projects.list.reason.risk.${reason.severity}`)
    case 'agent-failed':
      return t('projects.list.reason.agentFailed').replace('{count}', String(reason.count))
  }
}

/**
 * Formats the date of an instant in the reader's time zone.
 *
 * @param value - ISO instant.
 * @param locale - Display locale.
 * @returns The localized date, or an em dash for an invalid instant.
 */
function formatDate(value: string, locale: Locale): string {
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' }).format(date)
    : '—'
}
