import type { ResourceAssignment, ResourceAssignmentStatus } from '@mukuroji/contracts'
import { useId, useState, type ReactNode } from 'react'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'
import type {
  CapacityImpact,
  CapacityLoadState,
  CapacityWeek,
  CapacityWeekLoad,
  MemberCapacityRow,
  RoleShortage,
  TeamCapacityOverview,
} from '../model/teamCapacity'

/** Props of {@link TeamCapacityView}. */
export type TeamCapacityViewProps = {
  /** Six-week view of the Team; undefined until the workload loads. */
  overview?: TeamCapacityOverview
  /** Whether the first workload read is running. */
  isLoading: boolean
  /** Failure of the workload read. */
  error?: Error
  /** Whether the failure is a snapshot on another week start, so the message says the setting changed. */
  weekStartChanged?: boolean
  /** Failure of the latest assignment change. */
  mutationError?: Error
  /** Assignments hidden from the viewer because they are confidential. */
  redactedAssignmentCount: number
  /** Whether the viewer may confirm, cancel, and move assignments. */
  canManage: boolean
  /** Whether an assignment change is being saved. */
  isMutationPending: boolean
  /** Locale used for dates. */
  locale: Locale
  /** Moves an assignment to another member from its current start date. */
  onMoveAssignment: (assignmentId: string, memberId: string, targetDate: string) => void
  /** Confirms, returns to tentative, or cancels an assignment. */
  onChangeAssignmentStatus: (assignmentId: string, status: ResourceAssignmentStatus) => void
  /** Reads the workload again. */
  onRetry: () => void
  /** Projects whose member list failed to load, so members without a schedule may be missing. */
  directoryFailedCount?: number
  /** Reads the Project member lists again. */
  onRetryDirectory?: () => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * Team members: what changes the load first (time off and tentative assignments), then confirmed assignments
 * for managers, then six weeks of load per member, then the roles that lack free time.
 *
 * @param props - Six-week view and assignment actions.
 * @returns The Team member screen body.
 */
export function TeamCapacityView(props: TeamCapacityViewProps) {
  const { directoryFailedCount = 0, error, isLoading, mutationError, onRetry, onRetryDirectory, overview, t, weekStartChanged } = props
  return (
    <div className="mx-auto grid w-full max-w-[1120px] gap-6" data-testid="team-capacity">
      {error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-3 text-app-body font-semibold text-[var(--workbench-danger)]"
          role="alert"
        >
          <span>{weekStartChanged ? t('workload.team.weekStartChanged') : t('workload.error')}</span>
          <button className="min-h-11 rounded-md border border-[var(--workbench-danger-border)] px-3 text-app-meta font-semibold" type="button" onClick={onRetry}>
            {t('workload.retry')}
          </button>
        </div>
      ) : null}
      {directoryFailedCount > 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-3 text-app-body font-semibold text-[var(--workbench-warning)]"
          data-testid="team-capacity-directory-error"
          role="alert"
        >
          <span>{t('workload.team.directoryError').replace('{count}', String(directoryFailedCount))}</span>
          {onRetryDirectory ? (
            <button className="min-h-11 rounded-md border border-[var(--workbench-warning-border)] px-3 text-app-meta font-semibold" type="button" onClick={onRetryDirectory}>
              {t('workload.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
      {overview?.workspaceTotalsUnavailable ? (
        <p
          className="rounded-lg border border-[var(--workbench-warning-border)] bg-[var(--workbench-warning-surface)] px-4 py-3 text-app-body font-semibold text-[var(--workbench-warning)]"
          data-testid="team-capacity-workspace-totals-unavailable"
          role="status"
        >
          {t('workload.team.workspaceTotalsUnavailable')}
        </p>
      ) : null}
      {mutationError ? (
        <p
          className="rounded-lg border border-[var(--workbench-danger-border)] bg-[var(--workbench-danger-surface)] px-4 py-3 text-app-body font-semibold text-[var(--workbench-danger)]"
          role="alert"
        >
          {t('workload.team.saveError')}
        </p>
      ) : null}
      {isLoading && !overview ? (
        <p className="rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)] px-5 py-8 text-app-body text-[var(--workbench-muted)]" aria-live="polite">
          {t('workload.loading')}
        </p>
      ) : null}
      {overview ? <CapacityContent {...props} overview={overview} /> : null}
    </div>
  )
}

/**
 * The three groups of the screen once the workload has loaded.
 *
 * @param props - Screen props with a loaded overview.
 * @returns Impacts, six-week grid, and role shortages.
 */
function CapacityContent(props: TeamCapacityViewProps & { overview: TeamCapacityOverview }) {
  const { overview, redactedAssignmentCount, t } = props
  /** Returns the shown name of a member, or the member key when there is no row. */
  const nameOf = (memberId: string) => overview.rows.find((row) => row.memberId === memberId)?.name ?? memberId
  const overImpactCount = overview.impacts.filter((impact) => impact.overWeekIndexes.length > 0).length
  return (
    <>
      <CapacityGroup
        aside={overImpactCount > 0 ? t('workload.team.impacts.overCount').replace('{count}', String(overImpactCount)) : undefined}
        count={overview.impacts.length}
        testId="team-capacity-impacts"
        title={t('workload.team.impacts.title')}
      >
        {overview.impacts.length === 0
          ? <EmptyRow>{t('workload.team.impacts.empty')}</EmptyRow>
          : overview.impacts.map((impact) => (
            <ImpactRow {...props} impact={impact} key={impact.id} memberName={nameOf(impact.memberId)} />
          ))}
      </CapacityGroup>
      {props.canManage ? (
        <CapacityGroup
          count={overview.confirmedAssignments.length}
          testId="team-capacity-confirmed"
          title={t('workload.team.confirmed.title')}
        >
          {overview.confirmedAssignments.length === 0
            ? <EmptyRow>{t('workload.team.confirmed.empty')}</EmptyRow>
            : overview.confirmedAssignments.map((assignment) => (
              <ConfirmedAssignmentRow
                {...props}
                assignment={assignment}
                key={assignment.id}
                memberName={nameOf(assignment.memberId)}
              />
            ))}
        </CapacityGroup>
      ) : null}
      <CapacityGroup
        aside={redactedAssignmentCount > 0
          ? t('workload.redacted').replace('{count}', String(redactedAssignmentCount))
          : t('workload.team.grid.otherTeams')}
        count={overview.rows.length}
        testId="team-capacity-grid"
        title={t('workload.team.grid.title')}
      >
        {overview.rows.length === 0
          ? <EmptyRow>{t('workload.empty.description')}</EmptyRow>
          : <CapacityGrid locale={props.locale} rows={overview.rows} t={t} weeks={overview.weeks} />}
      </CapacityGroup>
      <CapacityGroup
        count={overview.roles.filter((role) => role.shortMinutes > 0).length}
        testId="team-capacity-roles"
        title={t('workload.team.roles.title')}
      >
        {overview.roles.length === 0
          ? <EmptyRow>{t('workload.team.roles.empty')}</EmptyRow>
          : <RoleTable locale={props.locale} roles={overview.roles} t={t} weeks={overview.weeks} />}
      </CapacityGroup>
    </>
  )
}

/**
 * A titled group with a bordered body, the same shape as the Home groups.
 *
 * @param props - Title, count, optional aside, and rows.
 * @returns The group section.
 */
function CapacityGroup({ aside, children, count, testId, title }: {
  /** Short note at the end of the title row. */
  aside?: string
  /** Body of the group. */
  children: ReactNode
  /** Number shown next to the title; hidden when zero. */
  count: number
  /** Stable test id. */
  testId: string
  /** Group title. */
  title: string
}) {
  const titleId = useId()
  return (
    <section aria-labelledby={titleId} className="grid min-w-0 gap-2" data-testid={testId}>
      <h2 className="flex flex-wrap items-center gap-2 text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>
        {title}
        {count > 0 ? <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-muted)]">{count}</span> : null}
        {aside ? <span className="ml-auto text-app-meta font-normal text-[var(--workbench-muted)]">{aside}</span> : null}
      </h2>
      <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
        {children}
      </div>
    </section>
  )
}

/**
 * Placeholder row of an empty group.
 *
 * @param props - Message to show.
 * @returns The row.
 */
function EmptyRow({ children }: {
  /** Message to show. */
  children: ReactNode
}) {
  return <p className="px-4 py-4 text-app-body text-[var(--workbench-muted)]">{children}</p>
}

/**
 * One time off or tentative assignment with its effect and the action that resolves it.
 *
 * @param props - Impact, member name, and assignment actions.
 * @returns The impact row.
 */
function ImpactRow(props: TeamCapacityViewProps & {
  /** The impact to show. */
  impact: CapacityImpact
  /** Name of the member it affects. */
  memberName: string
  /** Six-week view, for week labels and reassignment targets. */
  overview: TeamCapacityOverview
}) {
  const { canManage, impact, isMutationPending, locale, memberName, onChangeAssignmentStatus, overview, t } = props
  const isOver = impact.overWeekIndexes.length > 0
  // A tentative assignment that adds to a week already over is a warning too, though it pushes nothing over.
  const isWarned = isOver || (impact.kind === 'tentative' && impact.alreadyOverWeekIndexes.length > 0)
  /** Joins the labels of the given week indexes. */
  const weekLabels = (indexes: readonly number[]) => indexes
    .map((index) => overview.weeks[index])
    .filter((week): week is CapacityWeek => week !== undefined)
    .map((week) => formatWeek(week, locale))
    .join('、')
  const effect = impact.kind === 'time-off'
    ? describeTimeOffEffect(impact.overWeekIndexes, impact.overIfTentativeWeekIndexes, weekLabels, t)
    : describeTentativeEffect(impact.overWeekIndexes, impact.alreadyOverWeekIndexes, weekLabels, t)
  return (
    <article
      className={`grid gap-2 border-b border-[var(--workbench-border)] px-4 py-3 last:border-b-0 ${isOver ? 'bg-[var(--workbench-warning-surface)]' : ''}`}
      data-impact-kind={impact.kind}
      data-over={isOver}
      data-testid="team-capacity-impact"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-app-meta font-semibold text-[var(--workbench-muted)]">
          {impact.kind === 'time-off' ? t('workload.team.impacts.timeOff') : t('workload.team.impacts.tentative')}
        </span>
        <span className="text-app-body font-semibold text-[var(--workbench-text)]">{memberName}</span>
        <span className="text-app-meta tabular-nums text-[var(--workbench-muted)]">
          {formatDateRange(impact.fromDate, impact.toDate, locale)}
        </span>
        <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-text)]">
          {(impact.kind === 'time-off' ? '−' : '+') + formatHours(impact.minutes, t)}
        </span>
      </div>
      <p className={`text-app-body ${isWarned ? 'font-semibold text-[var(--workbench-danger)]' : 'text-[var(--workbench-muted)]'}`}>
        {effect}
      </p>
      {impact.kind === 'tentative' ? (
        <div className="flex flex-wrap gap-2">
          <span className="self-center text-app-meta text-[var(--workbench-muted)]">{assignmentLabel(impact.assignment)}</span>
          {canManage ? (
            <>
              <button
                className="min-h-11 rounded-md border border-[var(--workbench-border-strong)] bg-[var(--workbench-surface)] px-3 text-app-meta font-semibold text-[var(--workbench-text)] disabled:opacity-50"
                disabled={isMutationPending}
                type="button"
                onClick={() => onChangeAssignmentStatus(impact.assignment.id, 'confirmed')}
              >
                {t('workload.assignment.confirm')}
              </button>
              <button
                className="min-h-11 rounded-md border border-[var(--workbench-danger-border)] bg-[var(--workbench-surface)] px-3 text-app-meta font-semibold text-[var(--workbench-danger)] disabled:opacity-50"
                disabled={isMutationPending}
                type="button"
                onClick={() => onChangeAssignmentStatus(impact.assignment.id, 'canceled')}
              >
                {t('workload.assignment.cancel')}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {impact.kind === 'time-off' && impact.assignments.length > 0 ? (
        <ul className="grid gap-2">
          {impact.assignments.map((assignment) => (
            <li className="flex flex-wrap items-center gap-2" key={assignment.id}>
              <span className="text-app-meta text-[var(--workbench-text)]">
                {assignmentLabel(assignment)}
                <span className="ml-2 tabular-nums text-[var(--workbench-muted)]">{formatDateRange(assignment.fromDate, assignment.toDate, locale)}</span>
              </span>
              {canManage ? <ReassignForm {...props} assignment={assignment} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  )
}

/**
 * One confirmed assignment with the actions that undo it, shown only to Team managers.
 *
 * @param props - Assignment, member name, and assignment actions.
 * @returns The assignment row.
 */
function ConfirmedAssignmentRow(props: TeamCapacityViewProps & {
  /** The confirmed assignment. */
  assignment: ResourceAssignment
  /** Name of the member it is assigned to. */
  memberName: string
  /** Six-week view, for reassignment targets. */
  overview: TeamCapacityOverview
}) {
  const { assignment, isMutationPending, locale, memberName, onChangeAssignmentStatus, t } = props
  return (
    <article
      className="grid gap-2 border-b border-[var(--workbench-border)] px-4 py-3 last:border-b-0"
      data-testid="team-capacity-confirmed-assignment"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-app-body font-semibold text-[var(--workbench-text)]">{memberName}</span>
        <span className="text-app-meta text-[var(--workbench-muted)]">{assignmentLabel(assignment)}</span>
        <span className="text-app-meta tabular-nums text-[var(--workbench-muted)]">
          {formatDateRange(assignment.fromDate, assignment.toDate, locale)}
        </span>
        <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-text)]">
          {formatHours(assignment.allocationMinutes, t)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          className="min-h-11 rounded-md border border-[var(--workbench-border-strong)] bg-[var(--workbench-surface)] px-3 text-app-meta font-semibold text-[var(--workbench-text)] disabled:opacity-50"
          disabled={isMutationPending}
          type="button"
          onClick={() => onChangeAssignmentStatus(assignment.id, 'tentative')}
        >
          {t('workload.assignment.unconfirm')}
        </button>
        <button
          className="min-h-11 rounded-md border border-[var(--workbench-danger-border)] bg-[var(--workbench-surface)] px-3 text-app-meta font-semibold text-[var(--workbench-danger)] disabled:opacity-50"
          disabled={isMutationPending}
          type="button"
          onClick={() => onChangeAssignmentStatus(assignment.id, 'canceled')}
        >
          {t('workload.assignment.cancel')}
        </button>
        <ReassignForm {...props} assignment={assignment} />
      </div>
    </article>
  )
}

/**
 * Picks another member for an assignment.
 *
 * @param props - Assignment, the members to choose from, and the move action.
 * @returns The inline form.
 */
function ReassignForm({ assignment, isMutationPending, onMoveAssignment, overview, t }: TeamCapacityViewProps & {
  /** Assignment to move. */
  assignment: ResourceAssignment
  /** Six-week view, for the members to choose from. */
  overview: TeamCapacityOverview
}) {
  const candidates = overview.rows.filter((row) => row.weeks && row.memberId !== assignment.memberId)
  const [chosenMemberId, setMemberId] = useState('')
  const selectId = useId()
  if (candidates.length === 0) return null
  // Candidates change when profiles are added, so a choice that is no longer listed falls back to the first one.
  const memberId = candidates.some((row) => row.memberId === chosenMemberId) ? chosenMemberId : candidates[0]?.memberId ?? ''
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (memberId) onMoveAssignment(assignment.id, memberId, assignment.fromDate)
      }}
    >
      <label className="sr-only" htmlFor={selectId}>{t('workload.assignment.member')}</label>
      <select
        className="min-h-11 rounded-md border border-[var(--workbench-border-strong)] bg-[var(--workbench-surface)] px-2 text-app-meta"
        id={selectId}
        value={memberId}
        onChange={(event) => setMemberId(event.target.value)}
      >
        {candidates.map((row) => <option key={row.memberId} value={row.memberId}>{row.name}</option>)}
      </select>
      <button
        className="min-h-11 rounded-md border border-[var(--workbench-border-strong)] bg-[var(--workbench-surface)] px-3 text-app-meta font-semibold text-[var(--workbench-text)] disabled:opacity-50"
        disabled={isMutationPending}
        type="submit"
      >
        {t('workload.team.impacts.reassign')}
      </button>
    </form>
  )
}

/**
 * Six weeks of load per member: a table on wide screens, one card per member on phones.
 *
 * @param props - Weeks, rows, locale, and messages.
 * @returns The grid.
 */
function CapacityGrid({ locale, rows, t, weeks }: {
  /** Locale used for week labels. */
  locale: Locale
  /** Member rows. */
  rows: readonly MemberCapacityRow[]
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Week columns. */
  weeks: readonly CapacityWeek[]
}) {
  return (
    <>
      <table className="w-full table-fixed border-collapse text-left max-[720px]:hidden" data-testid="team-capacity-table">
        <caption className="sr-only">{t('workload.team.grid.title')}</caption>
        <thead>
          <tr className="border-b border-[var(--workbench-border)]">
            <th className="w-[180px] px-4 py-2 text-app-meta font-semibold text-[var(--workbench-muted)]" scope="col">{t('workload.table.member')}</th>
            {weeks.map((week) => (
              <th className="px-2 py-2 text-app-meta font-semibold tabular-nums text-[var(--workbench-muted)]" key={week.fromDate} scope="col">
                {formatWeek(week, locale)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr className="border-b border-[var(--workbench-border)] last:border-b-0" data-testid="team-capacity-row" key={row.memberId}>
              <th className="px-4 py-2 align-top font-normal" scope="row">
                <MemberName row={row} t={t} />
              </th>
              {row.weeks
                ? row.weeks.map((load, index) => (
                  <td className="px-2 py-2 align-top" key={weeks[index]?.fromDate ?? index}>
                    <WeekLoad load={load} t={t} />
                  </td>
                ))
                : <td className="px-2 py-2 text-app-meta text-[var(--workbench-muted)]" colSpan={weeks.length}>{t('workload.team.grid.noSchedule')}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="hidden max-[720px]:grid" data-testid="team-capacity-list">
        {rows.map((row) => (
          <li className="grid gap-2 border-b border-[var(--workbench-border)] px-4 py-3 last:border-b-0" key={row.memberId}>
            <MemberName row={row} t={t} />
            {row.weeks ? (
              <ol className="grid grid-cols-3 gap-2">
                {row.weeks.map((load, index) => {
                  const week = weeks[index]
                  return (
                    <li className="grid gap-1" key={week?.fromDate ?? index}>
                      <span className="text-app-meta tabular-nums text-[var(--workbench-muted)]">{week ? formatWeek(week, locale) : ''}</span>
                      <WeekLoad load={load} t={t} />
                    </li>
                  )
                })}
              </ol>
            ) : <p className="text-app-meta text-[var(--workbench-muted)]">{t('workload.team.grid.noSchedule')}</p>}
          </li>
        ))}
      </ul>
    </>
  )
}

/**
 * Member name with role.
 *
 * @param props - Row and messages.
 * @returns Name and role.
 */
function MemberName({ row, t }: {
  /** Member row. */
  row: MemberCapacityRow
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  return (
    <span className="grid min-w-0">
      <span className="truncate text-app-body font-semibold text-[var(--workbench-text)]">{row.name}</span>
      <span className="truncate text-app-meta text-[var(--workbench-muted)]">{row.role ?? t('workload.team.roles.none')}</span>
    </span>
  )
}

/** Bar and text colors of each load state. */
const loadStateStyles: Record<CapacityLoadState, { bar: string; text: string }> = {
  free: { bar: 'bg-[var(--workbench-border-strong)]', text: 'text-[var(--workbench-text)]' },
  full: { bar: 'bg-[var(--workbench-text)]', text: 'text-[var(--workbench-text)]' },
  'over-if-tentative': { bar: 'bg-[var(--workbench-warning)]', text: 'text-[var(--workbench-warning)]' },
  over: { bar: 'bg-[var(--workbench-danger)]', text: 'text-[var(--workbench-danger)]' },
  unavailable: { bar: 'bg-transparent', text: 'text-[var(--workbench-muted)]' },
}

/**
 * Describes what confirming a tentative assignment does, so a week already over is never called a fit.
 *
 * @param overWeekIndexes - Weeks that confirming it pushes over capacity.
 * @param alreadyOverWeekIndexes - Weeks already over on confirmed work to which it adds more.
 * @param weekLabels - Joins the labels of week indexes.
 * @param t - Localized message resolver.
 * @returns The sentence shown on the tentative row.
 */
function describeTentativeEffect(
  overWeekIndexes: readonly number[],
  alreadyOverWeekIndexes: readonly number[],
  weekLabels: (indexes: readonly number[]) => string,
  t: (key: MessageKey) => string,
): string {
  const parts = [
    ...(overWeekIndexes.length > 0 ? [t('workload.team.impacts.tentativeOver').replace('{weeks}', weekLabels(overWeekIndexes))] : []),
    ...(alreadyOverWeekIndexes.length > 0
      ? [t('workload.team.impacts.tentativeAlreadyOver').replace('{weeks}', weekLabels(alreadyOverWeekIndexes))]
      : []),
  ]
  return parts.length > 0 ? parts.join(' / ') : t('workload.team.impacts.tentativeFits')
}

/**
 * Describes what an absence does to the weeks it touches, telling confirmed overload from overload that
 * only confirming tentative work would cause.
 *
 * @param overWeekIndexes - Weeks over capacity when tentative work counts.
 * @param overIfTentativeWeekIndexes - Part of those weeks in which confirmed work still fits.
 * @param weekLabels - Joins the labels of week indexes.
 * @param t - Localized message resolver.
 * @returns The sentence shown on the absence row.
 */
function describeTimeOffEffect(
  overWeekIndexes: readonly number[],
  overIfTentativeWeekIndexes: readonly number[],
  weekLabels: (indexes: readonly number[]) => string,
  t: (key: MessageKey) => string,
): string {
  const tentativeOnly = new Set(overIfTentativeWeekIndexes)
  const confirmedOver = overWeekIndexes.filter((index) => !tentativeOnly.has(index))
  const parts = [
    ...(confirmedOver.length > 0 ? [t('workload.team.impacts.timeOffOver').replace('{weeks}', weekLabels(confirmedOver))] : []),
    ...(tentativeOnly.size > 0
      ? [t('workload.team.impacts.timeOffOverIfTentative').replace('{weeks}', weekLabels(overIfTentativeWeekIndexes))]
      : []),
  ]
  return parts.length > 0 ? parts.join(' / ') : t('workload.team.impacts.timeOffFits')
}

/**
 * One member week: booked time over capacity as text and a bar, with tentative work dashed and time off noted.
 *
 * @param props - Week load and messages.
 * @returns The cell body.
 */
function WeekLoad({ load, t }: {
  /** Load of the week. */
  load: CapacityWeekLoad
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  // Tentative work the viewer sees only as a total is drawn dashed with this Team's tentative work.
  const tentative = load.tentativeMinutes + load.otherTeamsTentativeMinutes
  const booked = load.confirmedMinutes + load.otherTeamsMinutes - load.otherTeamsTentativeMinutes
  const scale = Math.max(load.capacityMinutes, booked + tentative, 1)
  const style = loadStateStyles[load.state]
  return (
    <div className="grid gap-1" data-state={load.state} data-testid="team-capacity-week" title={t(`workload.team.state.${load.state}`)}>
      <span className={`text-app-meta font-semibold tabular-nums ${style.text}`}>
        {load.state === 'unavailable'
          ? t('workload.team.state.unavailable')
          : `${formatHoursNumber(booked + tentative)} / ${formatHours(load.capacityMinutes, t)}`}
        {load.state === 'over' || load.state === 'over-if-tentative'
          ? <span className="sr-only">{` ${t(`workload.team.state.${load.state}`)}`}</span>
          : null}
      </span>
      <span aria-hidden="true" className="flex h-1.5 overflow-hidden rounded-full bg-[var(--workbench-gantt-grid)]">
        <span className={style.bar} style={{ width: `${(booked / scale) * 100}%` }} />
        {tentative > 0
          ? <span className="border border-dashed border-[var(--workbench-muted)]" style={{ width: `${(tentative / scale) * 100}%` }} />
          : null}
      </span>
      {load.otherTeamsMinutes > 0 ? (
        <span className="text-app-meta tabular-nums text-[var(--workbench-muted)]">
          {t('workload.team.grid.otherTeamsHours').replace('{hours}', formatHours(load.otherTeamsMinutes, t))}
        </span>
      ) : null}
      {load.timeOffMinutes > 0 ? (
        <span className="text-app-meta tabular-nums text-[var(--workbench-muted)]" data-testid="team-capacity-time-off">
          {t('workload.team.grid.timeOffHours').replace('{hours}', formatHours(load.timeOffMinutes, t))}
        </span>
      ) : null}
    </div>
  )
}

/**
 * Roles with the weeks in which their free time does not cover the requested time.
 *
 * @param props - Weeks, roles, locale, and messages.
 * @returns A table on wide screens and a list on phones.
 */
function RoleTable({ locale, roles, t, weeks }: {
  /** Locale used for week labels. */
  locale: Locale
  /** Roles in display order. */
  roles: readonly RoleShortage[]
  /** Localized message resolver. */
  t: (key: MessageKey) => string
  /** Week columns. */
  weeks: readonly CapacityWeek[]
}) {
  return (
    <>
      <table className="w-full table-fixed border-collapse text-left max-[720px]:hidden">
        <caption className="sr-only">{t('workload.team.roles.title')}</caption>
        <thead>
          <tr className="border-b border-[var(--workbench-border)]">
            <th className="w-[180px] px-4 py-2 text-app-meta font-semibold text-[var(--workbench-muted)]" scope="col">{t('workload.team.roles.role')}</th>
            {weeks.map((week) => (
              <th className="px-2 py-2 text-app-meta font-semibold tabular-nums text-[var(--workbench-muted)]" key={week.fromDate} scope="col">
                {formatWeek(week, locale)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {roles.map((role) => (
            <tr className="border-b border-[var(--workbench-border)] last:border-b-0" data-short={role.shortMinutes > 0} data-testid="team-capacity-role" key={role.role}>
              <th className="px-4 py-2 align-top font-normal" scope="row">
                <RoleName role={role} t={t} />
              </th>
              {role.weeks.map((balance, index) => (
                <td className="px-2 py-2 align-top text-app-meta tabular-nums" key={weeks[index]?.fromDate ?? index}>
                  <RoleBalance balance={balance} t={t} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="hidden max-[720px]:grid">
        {roles.map((role) => (
          <li className="grid gap-2 border-b border-[var(--workbench-border)] px-4 py-3 last:border-b-0" key={role.role}>
            <RoleName role={role} t={t} />
            <ol className="grid grid-cols-3 gap-2 text-app-meta tabular-nums">
              {role.weeks.map((balance, index) => {
                const week = weeks[index]
                return (
                  <li className="grid gap-0.5" key={week?.fromDate ?? index}>
                    <span className="text-[var(--workbench-muted)]">{week ? formatWeek(week, locale) : ''}</span>
                    <RoleBalance balance={balance} t={t} />
                  </li>
                )
              })}
            </ol>
          </li>
        ))}
      </ul>
    </>
  )
}

/**
 * Role name with its member count and total shortage.
 *
 * @param props - Role and messages.
 * @returns The role heading.
 */
function RoleName({ role, t }: {
  /** Role to describe. */
  role: RoleShortage
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  return (
    <span className="grid">
      <span className="text-app-body font-semibold text-[var(--workbench-text)]">{role.role}</span>
      <span className={`text-app-meta ${role.shortMinutes > 0 ? 'font-semibold text-[var(--workbench-danger)]' : 'text-[var(--workbench-muted)]'}`}>
        {role.shortMinutes > 0
          ? t('workload.team.roles.short').replace('{hours}', formatHours(role.shortMinutes, t))
          : t('workload.team.roles.members').replace('{count}', String(role.memberCount))}
      </span>
    </span>
  )
}

/**
 * One week of a role: the shortage when there is one, otherwise the free time.
 *
 * @param props - Weekly balance and messages.
 * @returns The cell text.
 */
function RoleBalance({ balance, t }: {
  /** Demand and supply of the week. */
  balance: RoleShortage['weeks'][number]
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}) {
  if (balance.shortMinutes > 0) {
    return (
      <span className="font-semibold text-[var(--workbench-danger)]">
        {t('workload.team.roles.weekShort').replace('{hours}', formatHours(balance.shortMinutes, t))}
      </span>
    )
  }
  return (
    <span className="text-[var(--workbench-muted)]">
      {t('workload.team.roles.weekFree').replace('{hours}', formatHours(balance.freeMinutes, t))}
    </span>
  )
}

/**
 * Names the work of an assignment.
 *
 * @param assignment - Assignment to name.
 * @returns Its Work Item, or the assignment id when it has none.
 */
function assignmentLabel(assignment: ResourceAssignment): string {
  return assignment.workItemId ?? assignment.id
}

/**
 * Formats minutes as hours with at most one decimal.
 *
 * @param minutes - Minutes to format.
 * @returns Hours without a unit.
 */
function formatHoursNumber(minutes: number): string {
  return String(Math.round(minutes / 6) / 10)
}

/**
 * Formats minutes as hours with the localized unit.
 *
 * @param minutes - Minutes to format.
 * @param t - Localized message resolver.
 * @returns Text such as `12h`.
 */
function formatHours(minutes: number, t: (key: MessageKey) => string): string {
  return t('workload.team.hours').replace('{hours}', formatHoursNumber(minutes))
}

/**
 * Labels a week by its first day.
 *
 * @param week - Week to label.
 * @param locale - Display locale.
 * @returns Short month and day, such as `12/7`.
 */
function formatWeek(week: CapacityWeek, locale: Locale): string {
  return formatShortDate(week.fromDate, locale)
}

/**
 * Formats an inclusive date range.
 *
 * @param fromDate - First date.
 * @param toDate - Last date.
 * @param locale - Display locale.
 * @returns One date when both match, otherwise `from – to`.
 */
function formatDateRange(fromDate: string, toDate: string, locale: Locale): string {
  return fromDate === toDate
    ? formatShortDate(fromDate, locale)
    : `${formatShortDate(fromDate, locale)} – ${formatShortDate(toDate, locale)}`
}

/**
 * Formats a local date as month and day.
 *
 * @param date - Local `YYYY-MM-DD` date.
 * @param locale - Display locale.
 * @returns Short month and day.
 */
function formatShortDate(date: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`))
}
