import {
  FACTORY_BOARD_LANES,
  type FactoryBoardLane,
  type PlanningHealth,
  type PlanningUpdateState,
  type PlanningUpdateTargetSummary,
  type PlanningUpdateTemplateSettings,
  type ProjectLinkedCustomer,
} from '@mukuroji/contracts'
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { formatPlanningUpdateDate } from '../../planning/model/date'
import type { PlanningStatusUpdateDraft } from '../../planning/model/statusUpdateView'
import {
  PlanningStatusUpdateComposer,
  type PlanningUpdateLabels,
  type PlanningUpdateTemplateLoadState,
} from '../../planning/ui/PlanningUpdatePrimitives'
import type { Locale, MessageKey } from '../../shared/i18n/i18n'
import {
  createPlanningPath,
  createPlanningProjectUpdatePath,
  createProjectTabPath,
  createTeamViewPath,
} from '../../shared/routing/paths'
import { ProgressBar } from '../../shared/ui/WorkbenchPrimitives'
import type { ProjectDirectoryProject, ProjectDirectoryTeam } from '../api/directory'
import { PROJECT_ATTENTION_BUDGET_PERCENT, PROJECT_ATTENTION_DELAY_DAYS } from '../model/projectAttention'
import {
  estimatePublishedProgressPercent,
  type ProjectOverviewAgentRuns,
  type ProjectOverviewRaid,
  type ProjectOverviewSchedule,
  type ProjectOverviewWorkItemSummary,
} from '../model/projectOverview'
import {
  draftProjectOverviewUpdate,
  isProjectOverviewThresholdProblem,
  listProjectOverviewProblems,
  type ProjectOverviewActivity,
  type ProjectOverviewDraftPhrases,
  type ProjectOverviewProblem,
  type ProjectOverviewProblemTarget,
} from '../model/projectOverviewStatus'

/** Why the Project's Work Item counts are not shown. */
export type ProjectOverviewWorkItemsError = 'load' | 'limit'

/** Why the Agent Run lane counts could not be shown: a failed read, or a role that may not read the board. */
export type ProjectOverviewAgentRunsError = 'load' | 'denied'

/** Why the Project log could not be shown: a failed read, or a role that may not read it. */
export type ProjectOverviewRaidError = 'load' | 'denied'

/** What the overview needs to let a manager check and publish this week's drafted update. */
export type ProjectOverviewUpdateComposer = {
  /** Planning labels the composer is written in. */
  labels: PlanningUpdateLabels
  /** Publishes the checked update; absent when the reader may not publish. */
  onPublish?: ((draft: PlanningStatusUpdateDraft) => Promise<void>) | undefined
  /** Workspace required fields and starting text. */
  template?: PlanningUpdateTemplateSettings | undefined
  /** Load state of the Workspace template, when it is not ready. */
  templateLoadState?: PlanningUpdateTemplateLoadState | undefined
  /** Why the last publish failed, shown above the composer until the next attempt. */
  errorMessage?: string | undefined
  /** Every Phase, Milestone, and Release of the Project, so the next action is not cut by the display limit. */
  draftSchedule?: ProjectOverviewSchedule | undefined
  /** Whether the Project has an update schedule; without one nobody can publish until it is set up. */
  hasCadence?: boolean | undefined
  /** Set when the reader's Project role could not be read, so whether they may publish is unknown. */
  permissionError?: { onRetry: () => void } | undefined
}

/** Props for the pure Project overview view. */
export type ProjectOverviewViewProps = {
  /** Actions shown at the top of the overview, such as opening the status report. */
  headerActions?: ReactNode
  /** The charter and lifecycle controls, shown under the profile. */
  charterPanel?: ReactNode
  /** Locale used to format dates. */
  locale: Locale
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
  /** Team that owns the Project, when the route names a readable one. */
  team?: ProjectDirectoryTeam
  /** Project shown by the overview, when the viewer can read it. */
  project?: ProjectDirectoryProject
  /** Work Item counts, absent while loading or after a failed read. */
  workItemSummary?: ProjectOverviewWorkItemSummary
  /** Why the Work Item counts are missing, when they failed. */
  workItemsError?: ProjectOverviewWorkItemsError
  /** Whether the Work Item counts are still loading. */
  isWorkItemsLoading: boolean
  /** In-progress Work Items, absent while loading or after a failed read. */
  activity?: ProjectOverviewActivity
  /** The Project's update target from the Planning snapshot. */
  updateTarget?: PlanningUpdateTargetSummary
  /** The Project's Phases, Milestones, and Releases, absent while loading or after a failure. */
  schedule?: ProjectOverviewSchedule
  /** Whether the Planning snapshot failed to load. */
  isPlanningError: boolean
  /** Whether the Planning snapshot is still loading. */
  isPlanningLoading: boolean
  /** Largest delay of an open Work Item against the schedule baseline, in days. */
  maxDelayDays?: number
  /** Whether the Team portfolio, which carries the delay and budget, is still loading. */
  isPortfolioLoading?: boolean
  /** Whether the Team portfolio failed to load, so the delay and budget are unknown. */
  isPortfolioError?: boolean
  /** Whether the portfolio was read but left this Project out (the reader may not read its Work Items). */
  isPortfolioUnchecked?: boolean
  /** Whether the Project has an active schedule baseline; false means the delay cannot be measured. */
  hasScheduleBaseline?: boolean
  /** Whether costs in other currencies were left out of the budget consumption. */
  budgetHasOtherCurrencyCost?: boolean
  /** Reads the Team portfolio again after a failure. */
  onRetryPortfolio?: () => void
  /** Budget consumed so far, in percent; absent unless the reader manages the Project's costs. */
  budgetPercent?: number
  /** Whether to show the Agent Run lane counts, which only Software factory deployments serve. */
  showAgentRuns?: boolean
  /** Agent Run lane counts of the Project, absent while loading or after a failure. */
  agentRuns?: ProjectOverviewAgentRuns
  /** Why the Agent Run lane counts could not be shown, absent when they loaded or are loading. */
  agentRunsError?: ProjectOverviewAgentRunsError
  /** Whether the Team's Factory board is still loading. */
  isAgentRunsLoading?: boolean
  /** Open risks, issues, and recent decisions of the Project log, absent while loading or after a failure. */
  raid?: ProjectOverviewRaid
  /** Why the Project log could not be shown, absent when it loaded or is loading. */
  raidError?: ProjectOverviewRaidError
  /** Whether the Project log is still loading. */
  isRaidLoading?: boolean
  /** Phrases this week's update is drafted in. */
  draftPhrases: ProjectOverviewDraftPhrases
  /** Composer of this week's update; absent while the Planning snapshot is not ready. */
  updateComposer?: ProjectOverviewUpdateComposer
  /** Reads the Project Work Items again after a failure. */
  onRetryWorkItems?: () => void
  /** Reads the Project log again after a failure. */
  onRetryRaid?: () => void
  /** Reads the Planning snapshot again after a failure. */
  onRetryPlanning?: () => void
  /** Reads the Team's Factory board again after a failure. */
  onRetryAgentRuns?: () => void
  /**
   * Customers linked to the Project by Customer Requests. Absent when the viewer may not read
   * Customers or the links have not loaded, which hides the profile entry.
   */
  linkedCustomers?: readonly ProjectLinkedCustomer[]
  /** Whether reading the Customer links failed; the profile then offers a retry. */
  linkedCustomersError?: boolean
  /** Reads the Customer links again after a failure. */
  onRetryLinkedCustomers?: () => void
}

/** Badge tokens for reported Project health. */
const healthClassNames: Record<PlanningHealth, string> = {
  unknown: 'border-slate-200 bg-slate-50 text-fg-slate-600',
  'on-track': 'border-emerald-200 bg-emerald-50 text-fg-emerald-700',
  'at-risk': 'border-amber-200 bg-amber-50 text-fg-amber-800',
  'off-track': 'border-red-200 bg-red-50 text-fg-red-700',
}

/** Badge tokens for Project update freshness. */
const updateStateClassNames: Record<PlanningUpdateState, string> = {
  'not-configured': 'border-slate-200 bg-slate-50 text-fg-slate-600',
  missing: 'border-slate-300 bg-surface text-fg-slate-700',
  current: 'border-emerald-200 bg-emerald-50 text-fg-emerald-700',
  stale: 'border-amber-200 bg-amber-50 text-fg-amber-800',
  overdue: 'border-red-200 bg-red-50 text-fg-red-700',
}

const linkClassName =
  'inline-flex min-h-9 items-center text-sm font-semibold text-[var(--workbench-primary-text)] underline-offset-4 hover:underline focus-visible:underline'

/**
 * Renders one Project's overview: the profile, the overall state, the problems collected from the
 * Project's records, the work under way, and this week's update drafted from those records. Work
 * Item lists, the Project log, Documents, and members live on their own tabs.
 *
 * @param props - Data already read for the Project, its load states, and labels.
 * @returns The pure Project overview.
 */
export function ProjectOverviewView({
  activity,
  agentRuns,
  agentRunsError,
  budgetPercent,
  charterPanel,
  draftPhrases,
  headerActions,
  isAgentRunsLoading = false,
  isRaidLoading = false,
  isPlanningError,
  isPlanningLoading,
  isPortfolioError = false,
  isPortfolioLoading = false,
  isPortfolioUnchecked = false,
  hasScheduleBaseline,
  budgetHasOtherCurrencyCost = false,
  isWorkItemsLoading,
  linkedCustomers,
  linkedCustomersError = false,
  onRetryLinkedCustomers,
  locale,
  maxDelayDays,
  onRetryAgentRuns,
  onRetryPlanning,
  onRetryPortfolio,
  onRetryRaid,
  onRetryWorkItems,
  project,
  raid,
  raidError,
  schedule,
  showAgentRuns = true,
  t,
  team,
  updateComposer,
  updateTarget,
  workItemSummary,
  workItemsError,
}: ProjectOverviewViewProps) {
  if (!team || !project) {
    return (
      <p
        className="workbench-panel px-5 py-4 text-sm font-semibold text-[var(--workbench-muted)]"
        data-testid="project-overview-missing"
        role="status"
      >
        {t(team ? 'projects.overview.missing' : 'projects.overview.teamMissing')}
      </p>
    )
  }

  const charter = project.charter
  const lifecycleState = project.lifecycleState ?? 'active'
  const period = charter?.plannedStartDate || charter?.plannedEndDate
    ? `${charter.plannedStartDate ?? '—'} – ${charter.plannedEndDate ?? '—'}`
    : t('projects.overview.profile.periodUnset')
  // After a failed read the list hook keeps the previous Work Items, so their counts are not
  // current and stay out of the problems until a read succeeds.
  const currentWorkItemSummary = workItemsError === undefined ? workItemSummary : undefined
  const problems = listProjectOverviewProblems({
    maxDelayDays,
    budgetPercent,
    updateState: updateTarget?.updateState,
    workItems: currentWorkItemSummary,
    raid,
    agentRuns: showAgentRuns ? agentRuns : undefined,
  })
  const problemSourcesLoading = isPlanningLoading || isPortfolioLoading || isWorkItemsLoading || isRaidLoading ||
    (showAgentRuns && isAgentRunsLoading)
  const failedSources: FailedProblemSource[] = []
  if (isPlanningError) failedSources.push({ messageKey: 'projects.overview.problems.failed.planning', onRetry: onRetryPlanning })
  if (isPortfolioError) {
    failedSources.push({ messageKey: 'projects.overview.problems.failed.portfolio', onRetry: onRetryPortfolio })
  } else if (isPortfolioUnchecked) {
    failedSources.push({ messageKey: 'projects.overview.problems.unchecked.portfolio' })
  }
  // A denied read or a list over the read limit is unchecked too, but reading again does not help.
  if (workItemsError === 'load') {
    failedSources.push({ messageKey: 'projects.overview.problems.failed.workItems', onRetry: onRetryWorkItems })
  } else if (workItemsError === 'limit') {
    failedSources.push({ messageKey: 'projects.overview.problems.unchecked.workItemsLimit' })
  }
  if (raidError === 'load') failedSources.push({ messageKey: 'projects.overview.problems.failed.raid', onRetry: onRetryRaid })
  else if (raidError === 'denied') failedSources.push({ messageKey: 'projects.overview.problems.unchecked.raidDenied' })
  if (showAgentRuns && agentRunsError === 'load') {
    failedSources.push({ messageKey: 'projects.overview.problems.failed.agentRuns', onRetry: onRetryAgentRuns })
  } else if (showAgentRuns && agentRunsError === 'denied') {
    failedSources.push({ messageKey: 'projects.overview.problems.unchecked.agentRunsDenied' })
  } else if (showAgentRuns && agentRuns?.isIncomplete === true) {
    failedSources.push({ messageKey: 'projects.overview.problems.unchecked.agentRunsLimit' })
  }
  /**
   * Builds the link of a problem: the Team's Factory screen, or a tab of this Project.
   *
   * @param target - Where the problem is handled.
   * @returns Path of that screen or tab.
   */
  const createProblemHref = (target: ProjectOverviewProblemTarget) =>
    target === 'factory' ? createTeamViewPath(team.id, 'factory') : createProjectTabPath(project.id, team.id, target)

  return (
    <div className="grid gap-5" data-testid="project-overview">
      <section className="workbench-panel grid gap-4 px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <dl className="grid min-w-0 flex-1 grid-cols-1 gap-3 text-sm min-[600px]:grid-cols-2 min-[1000px]:grid-cols-4">
            <ProfileItem label={t('projects.overview.profile.code')}>
              {charter?.code ?? '—'}
            </ProfileItem>
            <ProfileItem label={t('projects.overview.profile.owner')}>
              {charter?.owner?.displayName ?? t('projects.overview.profile.ownerUnset')}
            </ProfileItem>
            <ProfileItem label={t('projects.overview.profile.period')}>{period}</ProfileItem>
            <ProfileItem label={t('projects.overview.profile.lifecycle')}>
              {t(`projects.lifecycle.${lifecycleState}`)}
            </ProfileItem>
            {linkedCustomersError ? (
              <ProfileItem label={t('projects.overview.profile.customers')}>
                <span className="flex flex-wrap items-center gap-2" data-testid="project-overview-customers-error">
                  <span role="alert">{t('projects.directory.customerLinksError')}</span>
                  {onRetryLinkedCustomers ? (
                    <button className={linkClassName} onClick={onRetryLinkedCustomers} type="button">
                      {t('workspace.error.retry')}
                    </button>
                  ) : null}
                </span>
              </ProfileItem>
            ) : linkedCustomers ? (
              <ProfileItem label={t('projects.overview.profile.customers')}>
                {linkedCustomers.length > 0 ? (
                  <span className="flex flex-wrap gap-x-3" data-testid="project-overview-customers">
                    {linkedCustomers.map((customer) => (
                      <Link
                        className={linkClassName}
                        key={customer.customerId}
                        to={`/customers/${encodeURIComponent(customer.customerId)}`}
                      >
                        {customer.name}
                      </Link>
                    ))}
                  </span>
                ) : t('projects.overview.profile.customersUnset')}
              </ProfileItem>
            ) : null}
          </dl>
          {headerActions}
        </div>
      </section>

      {charterPanel}

      <OverviewSection testId="project-overview-state" title={t('projects.overview.state.title')}>
        <div className="grid gap-5 min-[1000px]:grid-cols-2">
          <div className="grid content-start gap-3">
            <HealthContent
              isError={isPlanningError}
              isLoading={isPlanningLoading}
              locale={locale}
              onRetry={onRetryPlanning}
              t={t}
              updateTarget={updateTarget}
            />
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <StateValue
                label={t('projects.overview.state.delay')}
                strong={maxDelayDays !== undefined && maxDelayDays >= PROJECT_ATTENTION_DELAY_DAYS}
                testId="project-overview-state-delay"
                value={isPortfolioError
                  ? t('projects.overview.state.unknown')
                  : isPortfolioLoading
                    ? t('projects.overview.loading')
                    : isPortfolioUnchecked
                      ? t('projects.overview.state.unchecked')
                      : hasScheduleBaseline === false
                        ? t('projects.overview.schedule.noBaseline')
                        : maxDelayDays === undefined || maxDelayDays <= 0
                          ? t('projects.overview.schedule.onTime')
                          : t('projects.list.days').replace('{count}', String(maxDelayDays))}
              />
              {budgetPercent === undefined ? null : (
                <StateValue
                  label={t('projects.overview.state.budget')}
                  strong={budgetPercent >= PROJECT_ATTENTION_BUDGET_PERCENT}
                  testId="project-overview-state-budget"
                  value={`${budgetPercent}%`}
                  {...(budgetHasOtherCurrencyCost ? { note: t('projects.list.budgetOtherCurrency') } : {})}
                />
              )}
            </dl>
          </div>
          <div className="grid content-start gap-3" data-testid="project-overview-progress">
            <ProgressContent
              error={workItemsError}
              isLoading={isWorkItemsLoading}
              onRetry={onRetryWorkItems}
              projectName={project.name}
              summary={workItemSummary}
              t={t}
            />
          </div>
        </div>
        <div className="grid gap-2" data-testid="project-overview-schedule">
          <h4 className="text-sm font-semibold text-[var(--workbench-text)]">{t('projects.overview.schedule.title')}</h4>
          <ScheduleContent
            isError={isPlanningError}
            isLoading={isPlanningLoading}
            onRetry={onRetryPlanning}
            schedule={schedule}
            t={t}
          />
        </div>
      </OverviewSection>

      <div className="grid gap-5 min-[1000px]:grid-cols-2">
        <OverviewSection
          meta={problems.length > 0
            ? t('projects.overview.problems.total').replace('{count}', String(problems.length))
            : undefined}
          testId="project-overview-problems"
          title={t('projects.overview.problems.title')}
        >
          {failedSources.map((source) => (
            <StatusText isError key={source.messageKey} onRetry={source.onRetry} t={t}>
              {t(source.messageKey)}
            </StatusText>
          ))}
          {problems.length > 0 ? (
            <ul className="grid gap-2">
              {problems.map((problem) => (
                <li key={problem.kind}>
                  <ProblemLink
                    className={`flex min-h-11 items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm font-semibold underline-offset-4 hover:underline focus-visible:underline ${
                      isProjectOverviewThresholdProblem(problem)
                        ? 'border-red-200 bg-red-50 text-fg-red-700'
                        : 'border-[var(--workbench-border)] text-[var(--workbench-text)]'
                    }`}
                    data-testid={`project-overview-problem-${problem.kind}`}
                    to={problem.tab === 'overview' ? `#${draftSectionId}` : createProblemHref(problem.tab)}
                  >
                    <span className="min-w-0 break-words">{formatProblem(problem, t)}</span>
                    <span className="flex-none text-xs font-semibold text-[var(--workbench-muted)]">
                      {t(problemTargetLabelKeys[problem.tab])}
                    </span>
                  </ProblemLink>
                </li>
              ))}
            </ul>
          ) : problemSourcesLoading ? (
            <StatusText>{t('projects.overview.loading')}</StatusText>
          ) : failedSources.length === 0 ? (
            <StatusText>{t('projects.overview.problems.empty')}</StatusText>
          ) : null}
        </OverviewSection>

        <OverviewSection testId="project-overview-activity" title={t('projects.overview.activity.title')}>
          <ActivityContent
            activity={activity}
            error={workItemsError}
            isLoading={isWorkItemsLoading}
            locale={locale}
            onRetry={onRetryWorkItems}
            projectId={project.id}
            t={t}
            teamId={team.id}
          />
          {showAgentRuns ? (
            <div className="grid gap-2" data-testid="project-overview-agent-runs">
              <h4 className="text-sm font-semibold text-[var(--workbench-text)]">{t('projects.overview.agentRuns.title')}</h4>
              <AgentRunsContent
                agentRuns={agentRuns}
                error={agentRunsError}
                isLoading={isAgentRunsLoading}
                onRetry={onRetryAgentRuns}
                t={t}
              />
              <Link className={linkClassName} to={createTeamViewPath(team.id, 'factory')}>
                {t('projects.overview.agentRuns.openFactory')}
              </Link>
            </div>
          ) : null}
        </OverviewSection>
      </div>

      <OverviewSection testId={draftSectionId} title={t('projects.overview.draft.title')}>
        <UpdateDraftContent
          key={`${team.id}/${project.id}`}
          composer={updateComposer}
          draftPhrases={draftPhrases}
          isIncomplete={showAgentRuns && agentRuns?.isIncomplete === true}
          isLoading={problemSourcesLoading}
          canRetry={failedSources.some((source) => source.onRetry !== undefined)}
          isUnavailable={isPlanningError || isPortfolioError || isPortfolioUnchecked || workItemsError !== undefined ||
            raidError !== undefined || (showAgentRuns && agentRunsError !== undefined)}
          problems={problems}
          raid={raid}
          schedule={schedule}
          scopeKey={`${team.id}/${project.id}`}
          t={t}
          workItemSummary={workItemSummary}
          isWorkItemsStale={workItemsError !== undefined}
        />
        <Link className={linkClassName} to={createPlanningProjectUpdatePath(team.id, project.id)}>
          {t('projects.overview.health.openUpdate')}
        </Link>
      </OverviewSection>
    </div>
  )
}

/** Props for one labeled profile value. */
type ProfileItemProps = {
  /** Visible label. */
  label: string
  /** Value shown under the label. */
  children: ReactNode
}

/**
 * Renders one profile label and value.
 *
 * @param props - Label and value.
 * @returns A description list entry.
 */
function ProfileItem({ children, label }: ProfileItemProps) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-[var(--workbench-muted)]">{label}</dt>
      <dd className="mt-1 break-words font-semibold text-[var(--workbench-text)]">{children}</dd>
    </div>
  )
}

/** Element ID of the draft section, which the stale-update problem links to on the same page. */
const draftSectionId = 'project-overview-draft'

/** Props for one problem row link. */
type ProblemLinkProps = {
  /** Row content. */
  children: ReactNode
  /** Row classes. */
  className: string
  /** Stable test identifier. */
  'data-testid': string
  /** A path to another screen, or `#id` of a section on this page. */
  to: string
}

/**
 * Links a problem row to its screen, or with a plain anchor to a section of this page so the
 * browser scrolls to it.
 *
 * @param props - Destination and content.
 * @returns The link.
 */
function ProblemLink({ children, className, 'data-testid': testId, to }: ProblemLinkProps) {
  return to.startsWith('#')
    ? <a className={className} data-testid={testId} href={to}>{children}</a>
    : <Link className={className} data-testid={testId} to={to}>{children}</Link>
}

/** Props for one overview widget. */
type OverviewSectionProps = {
  /** Widget content. */
  children: ReactNode
  /** Optional supporting text beside the title. */
  meta?: string
  /** Stable test identifier. */
  testId: string
  /** Widget heading. */
  title: string
}

/**
 * Renders one titled overview widget.
 *
 * @param props - Title, optional meta text, and content.
 * @returns A labeled section.
 */
function OverviewSection({ children, meta, testId, title }: OverviewSectionProps) {
  const headingId = `${testId}-heading`
  return (
    <section
      aria-labelledby={headingId}
      className="workbench-panel grid min-w-0 content-start gap-3 px-5 py-4"
      data-testid={testId}
      id={testId}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold text-[var(--workbench-text)]" id={headingId}>{title}</h3>
        {meta ? <p className="text-sm font-medium text-[var(--workbench-muted)]">{meta}</p> : null}
      </div>
      {children}
    </section>
  )
}

/** Props for a loading or error message inside a widget. */
type StatusTextProps = {
  /** Message text. */
  children: ReactNode
  /** Whether the message reports a failure. */
  isError?: boolean
  /** Reads the failed data again, when the failure is retryable. */
  onRetry?: () => void
  /** Resolves localized labels, required with `onRetry`. */
  t?: (key: MessageKey) => string
}

/**
 * Renders a loading, empty, or failure message inside a widget.
 *
 * @param props - Message and whether it is a failure.
 * @returns A status paragraph.
 */
function StatusText({ children, isError = false, onRetry, t }: StatusTextProps) {
  return (
    <div
      className={isError
        ? 'flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-fg-amber-800'
        : 'text-sm font-medium text-[var(--workbench-muted)]'}
      role={isError ? 'alert' : undefined}
    >
      <p>{children}</p>
      {isError && onRetry && t ? (
        <button
          className="workbench-button-secondary inline-flex h-9 items-center px-3 text-sm"
          onClick={onRetry}
          type="button"
        >
          {t('workspace.error.retry')}
        </button>
      ) : null}
    </div>
  )
}

/** Props for the health widget content. */
type HealthContentProps = {
  /** Whether the Planning snapshot failed. */
  isError: boolean
  /** Whether the Planning snapshot is loading. */
  isLoading: boolean
  /** Locale used to format dates. */
  locale: Locale
  /** Reads the Planning snapshot again after a failure. */
  onRetry?: () => void
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
  /** The Project's update target. */
  updateTarget?: PlanningUpdateTargetSummary
}

/**
 * Renders the latest reported health, freshness, summary, and next due date.
 *
 * @param props - Update target and load state.
 * @returns Health widget content.
 */
function HealthContent({ isError, isLoading, locale, onRetry, t, updateTarget }: HealthContentProps) {
  if (isError) {
    return <StatusText isError onRetry={onRetry} t={t}>{t('projects.overview.error.planning')}</StatusText>
  }
  if (isLoading) return <StatusText>{t('projects.overview.loading')}</StatusText>

  const latest = updateTarget?.latestUpdate
  const health = latest?.health ?? 'unknown'
  const updateState = updateTarget?.updateState ?? 'not-configured'
  const nextDueAt = updateTarget?.cadence?.nextDueAt
  const timeZone = updateTarget?.cadence?.timeZone

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${healthClassNames[health]}`}
          data-testid="project-overview-health-badge"
        >
          {t(`planning.health.${health}`)}
        </span>
        <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${updateStateClassNames[updateState]}`}>
          {t(`planning.updateState.${updateState}`)}
        </span>
        {latest ? (
          <span className="text-xs font-semibold text-[var(--workbench-muted)]">
            {t('projects.overview.health.risk')}: {t(`planning.risk.${latest.risk}`)}
          </span>
        ) : null}
      </div>
      <p className="break-words text-sm font-medium text-[var(--workbench-text)]">
        {latest?.summary || t('planning.updateState.neverUpdated')}
      </p>
      <p className="text-xs font-medium text-[var(--workbench-muted)]">
        {nextDueAt
          ? t('planning.updateState.dueMeta').replace(
              '{date}',
              formatPlanningUpdateDate(nextDueAt, timeZone, locale),
            )
          : t('planning.updateState.noDueDate')}
      </p>
    </div>
  )
}

/** Props for the progress widget content. */
type ProgressContentProps = {
  /** Why the counts are missing, when they failed. */
  error?: ProjectOverviewWorkItemsError
  /** Whether the counts are loading. */
  isLoading: boolean
  /** Reads the Work Items again after a retryable failure. */
  onRetry?: () => void
  /** Project name used in the progress bar label. */
  projectName: string
  /** Work Item counts. */
  summary?: ProjectOverviewWorkItemSummary
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
}

/**
 * Renders completion and Work Item counts, including attention counts.
 *
 * @param props - Counts and load state.
 * @returns Progress widget content.
 */
function ProgressContent({ error, isLoading, onRetry, projectName, summary, t }: ProgressContentProps) {
  if (error) {
    // Reading again cannot fix a list over the read limit, so only a load failure offers it.
    return (
      <StatusText isError onRetry={error === 'load' ? onRetry : undefined} t={t}>
        {t(error === 'limit' ? 'projects.overview.error.workItemsLimit' : 'projects.overview.error.workItems')}
      </StatusText>
    )
  }
  if (isLoading || !summary) return <StatusText>{t('projects.overview.loading')}</StatusText>

  const counts: ReadonlyArray<readonly [MessageKey, number, string]> = [
    ['projects.overview.progress.total', summary.totalCount, 'total'],
    ['projects.overview.progress.open', summary.openCount, 'open'],
    ['projects.overview.progress.inProgress', summary.inProgressCount, 'in-progress'],
    ['projects.overview.progress.done', summary.doneCount, 'done'],
    ['projects.overview.progress.overdue', summary.overdueCount, 'overdue'],
    ['projects.overview.progress.highPriority', summary.highPriorityOpenCount, 'high-priority'],
    ['projects.overview.progress.blocked', summary.blockedCount, 'blocked'],
  ]

  return (
    <div className="grid gap-3">
      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-3 text-sm font-semibold">
          <span className="text-[var(--workbench-muted)]">{t('projects.overview.progress.completion')}</span>
          <span className="tabular-nums text-[var(--workbench-text)]">{summary.completionRate}%</span>
        </div>
        <ProgressBar
          label={`${projectName} ${t('projects.overview.progress.completion')}`}
          value={summary.completionRate}
        />
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm min-[600px]:grid-cols-3">
        {counts.map(([labelKey, value, token]) => (
          <div className="min-w-0" data-testid={`project-overview-count-${token}`} key={token}>
            <dt className="text-xs font-medium text-[var(--workbench-muted)]">{t(labelKey)}</dt>
            <dd
              className={`text-lg font-semibold tabular-nums ${
                attentionCountTokens.has(token) && value > 0
                  ? 'text-fg-red-700'
                  : 'text-[var(--workbench-text)]'
              }`}
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** Progress counts whose non-zero value asks for attention. */
const attentionCountTokens: ReadonlySet<string> = new Set(['overdue', 'high-priority', 'blocked'])

/** Props for the schedule widget content. */
type ScheduleContentProps = {
  /** Whether the Planning snapshot failed. */
  isError: boolean
  /** Whether the Planning snapshot is loading. */
  isLoading: boolean
  /** Reads the Planning snapshot again after a failure. */
  onRetry?: () => void
  /** The Project's bounded schedule. */
  schedule?: ProjectOverviewSchedule
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
}

/**
 * Renders the Project's Phases, Milestones, and Releases with their forecast variance.
 *
 * @param props - Bounded schedule and load state.
 * @returns Schedule widget content.
 */
function ScheduleContent({ isError, isLoading, onRetry, schedule, t }: ScheduleContentProps) {
  if (isError) {
    return <StatusText isError onRetry={onRetry} t={t}>{t('projects.overview.error.planning')}</StatusText>
  }
  if (isLoading || !schedule) return <StatusText>{t('projects.overview.loading')}</StatusText>
  if (schedule.items.length === 0) return <StatusText>{t('projects.overview.schedule.empty')}</StatusText>

  return (
    <div className="grid gap-2">
      <ul className="grid gap-2">
        {schedule.items.map((item) => {
          const variance = item.delayDays > 0
            ? t('projects.overview.schedule.late').replace('{days}', String(item.delayDays))
            : item.delayDays < 0
              ? t('projects.overview.schedule.early').replace('{days}', String(-item.delayDays))
              : t('projects.overview.schedule.onTime')
          return (
            <li
              className="grid gap-1 rounded-md border border-[var(--workbench-border)] px-3 py-2"
              data-testid={`project-overview-schedule-${item.id}`}
              key={item.id}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Link
                  className="min-w-0 break-words text-sm font-semibold text-[var(--workbench-text)] underline-offset-4 hover:underline focus-visible:underline"
                  to={createPlanningPath('timeline', item.id)}
                >
                  {item.title}
                </Link>
                <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${healthClassNames[item.health]}`}>
                  {t(`planning.health.${item.health}`)}
                </span>
              </div>
              <p className="flex flex-wrap gap-x-3 text-xs font-medium text-[var(--workbench-muted)]">
                <span>{t(`planning.type.${item.type}`)}</span>
                <span>{t('projects.overview.schedule.due').replace('{date}', item.forecastEndDate)}</span>
                <span className={item.delayDays > 0 ? 'font-semibold text-fg-red-700' : undefined}>
                  {variance}
                </span>
                <span className="tabular-nums">{item.progress}%</span>
              </p>
            </li>
          )
        })}
      </ul>
      {schedule.hiddenCount > 0 ? (
        <StatusText>
          {t('projects.overview.schedule.hidden').replace('{count}', String(schedule.hiddenCount))}
        </StatusText>
      ) : null}
    </div>
  )
}

/** Lanes whose non-zero count asks for a person's attention. */
const attentionLanes: ReadonlySet<FactoryBoardLane> = new Set<FactoryBoardLane>(['decision', 'stalled', 'failed'])

/** Props for the Agent Run widget content. */
type AgentRunsContentProps = {
  /** Lane counts of the Project. */
  agentRuns?: ProjectOverviewAgentRuns
  /** Why the counts could not be shown. */
  error?: ProjectOverviewAgentRunsError
  /** Whether the board is loading. */
  isLoading: boolean
  /** Reads the board again after a failure. */
  onRetry?: () => void
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
}

/**
 * Renders how many of the Project's Work Items are in each Factory board lane.
 *
 * @param props - Lane counts and load state.
 * @returns Agent Run widget content.
 */
function AgentRunsContent({ agentRuns, error, isLoading, onRetry, t }: AgentRunsContentProps) {
  if (error === 'denied') return <StatusText>{t('projects.overview.error.agentRunsDenied')}</StatusText>
  if (error) {
    return <StatusText isError onRetry={onRetry} t={t}>{t('projects.overview.error.agentRuns')}</StatusText>
  }
  if (isLoading || !agentRuns) return <StatusText>{t('projects.overview.loading')}</StatusText>

  return (
    <div className="grid gap-3">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm min-[600px]:grid-cols-3">
        {FACTORY_BOARD_LANES.map((lane) => {
          const value = agentRuns.laneCounts[lane]
          return (
            <div className="min-w-0" data-testid={`project-overview-agent-lane-${lane}`} key={lane}>
              <dt className="text-xs font-medium text-[var(--workbench-muted)]">{t(`factoryBoard.lane.${lane}`)}</dt>
              <dd
                className={`text-lg font-semibold tabular-nums ${
                  attentionLanes.has(lane) && value > 0 ? 'text-fg-red-700' : 'text-[var(--workbench-text)]'
                }`}
              >
                {value}
              </dd>
            </div>
          )
        })}
      </dl>
      {agentRuns.isIncomplete ? (
        <StatusText>{t('projects.overview.agentRuns.incomplete')}</StatusText>
      ) : null}
    </div>
  )
}

/**
 * Formats an ISO timestamp as a calendar date in the viewer's time zone.
 *
 * @param value - ISO timestamp.
 * @param locale - Locale used to format the date.
 * @returns The formatted date, or a dash for an invalid timestamp.
 */
function formatOverviewDate(value: string, locale: Locale) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '—'
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(date)
}

/** A source of problems that could not be read, so its problems are unchecked. */
type FailedProblemSource = {
  /** Message that names what could not be checked. */
  messageKey: MessageKey
  /** Reads the source again. */
  onRetry?: (() => void) | undefined
}

/** Label of each place a problem opens. */
const problemTargetLabelKeys: Record<ProjectOverviewProblemTarget, MessageKey> = {
  overview: 'projects.overview.problems.target.draft',
  plan: 'projects.tabs.plan',
  records: 'projects.tabs.records',
  documents: 'projects.tabs.documents',
  'weekly-report': 'projects.tabs.weeklyReport',
  budget: 'projects.tabs.budget',
  deliverables: 'projects.tabs.deliverables',
  members: 'projects.tabs.members',
  factory: 'projects.overview.problems.target.factory',
}

/**
 * Says one problem in a few words.
 *
 * @param problem - Problem to describe.
 * @param t - Translator.
 * @returns The phrase.
 */
function formatProblem(problem: ProjectOverviewProblem, t: (key: MessageKey) => string): string {
  switch (problem.kind) {
    case 'delay':
      return t('projects.list.reason.delay').replace('{count}', String(problem.days))
    case 'budget':
      return t('projects.list.reason.budget').replace('{percent}', String(problem.percent))
    case 'update':
      return t(`projects.list.reason.update.${problem.state}`)
    case 'overdue':
      return t('projects.list.reason.overdue').replace('{count}', String(problem.count))
    case 'blocked':
      return t('projects.overview.problems.blocked').replace('{count}', String(problem.count))
    case 'risk':
      return t(`projects.overview.problems.risk.${problem.severity}`).replace('{count}', String(problem.count))
    case 'decision':
      return t('projects.overview.problems.decision').replace('{count}', String(problem.count))
    case 'review':
      return t('projects.overview.problems.review').replace('{count}', String(problem.count))
    case 'agent':
      return t('projects.overview.problems.agent')
        .replace('{failed}', String(problem.failed))
        .replace('{stalled}', String(problem.stalled))
  }
}

/** Props for one value of the state section. */
type StateValueProps = {
  /** Visible label. */
  label: string
  /** Formatted value. */
  value: string
  /** Whether the value crosses one of the list's thresholds. */
  strong: boolean
  /** Stable test identifier. */
  testId: string
  /** Qualification shown under the value, such as what the figure leaves out. */
  note?: string
}

/**
 * Renders one labeled value, strongly when it crosses a threshold.
 *
 * @param props - Label, value, and emphasis.
 * @returns A description list entry.
 */
function StateValue({ label, note, strong, testId, value }: StateValueProps) {
  return (
    <div className="min-w-0" data-testid={testId}>
      <dt className="text-xs font-medium text-[var(--workbench-muted)]">{label}</dt>
      <dd className={`text-lg tabular-nums ${strong ? 'font-bold text-fg-red-700' : 'font-semibold text-[var(--workbench-text)]'}`}>
        {value}
      </dd>
      {note ? <dd className="text-xs font-medium text-[var(--workbench-muted)]">{note}</dd> : null}
    </div>
  )
}

/** Props for the current activity content. */
type ActivityContentProps = {
  /** In-progress Work Items. */
  activity?: ProjectOverviewActivity | undefined
  /** Why the Work Items are missing, when they failed. */
  error?: ProjectOverviewWorkItemsError | undefined
  /** Whether the Work Items are loading. */
  isLoading: boolean
  /** Locale used to format dates. */
  locale: Locale
  /** Reads the Work Items again after a retryable failure. */
  onRetry?: (() => void) | undefined
  /** Project whose plan tab opens a Work Item. */
  projectId: string
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
  /** Team that owns the Project. */
  teamId: string
}

/**
 * Lists the Work Items being worked on now, each opening on the plan tab.
 *
 * @param props - Activity and load state.
 * @returns Activity content.
 */
function ActivityContent({ activity, error, isLoading, locale, onRetry, projectId, t, teamId }: ActivityContentProps) {
  if (error) {
    return (
      <StatusText isError onRetry={error === 'load' ? onRetry : undefined} t={t}>
        {t(error === 'limit' ? 'projects.overview.error.workItemsLimit' : 'projects.overview.error.workItems')}
      </StatusText>
    )
  }
  if (isLoading || !activity) return <StatusText>{t('projects.overview.loading')}</StatusText>
  if (activity.items.length === 0) return <StatusText>{t('projects.overview.activity.empty')}</StatusText>
  return (
    <div className="grid gap-2">
      <ul className="grid gap-1">
        {activity.items.map((item) => (
          <li key={item.id}>
            <Link
              className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-1.5 text-sm hover:bg-[var(--workbench-surface-muted)]"
              data-testid={`project-overview-activity-${item.id}`}
              to={`${createProjectTabPath(projectId, teamId, 'plan')}&issueId=${encodeURIComponent(item.id)}`}
            >
              {item.key ? <span className="text-xs font-semibold text-[var(--workbench-muted)]">{item.key}</span> : null}
              <span className="min-w-0 flex-1 break-words font-semibold text-[var(--workbench-text)]">{item.title}</span>
              <span className="text-xs font-medium text-[var(--workbench-muted)]">
                {[item.assigneeName, formatOverviewDate(item.updatedAt, locale)].filter(Boolean).join(' · ')}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {activity.hiddenCount > 0 ? (
        <StatusText>{t('projects.overview.activity.hidden').replace('{count}', String(activity.hiddenCount))}</StatusText>
      ) : null}
    </div>
  )
}

/** Props for this week's drafted update. */
type UpdateDraftContentProps = {
  /** Composer settings, absent while the Planning snapshot is not ready. */
  composer?: ProjectOverviewUpdateComposer | undefined
  /** Phrases the draft is written in. */
  draftPhrases: ProjectOverviewDraftPhrases
  /** Whether a source of the draft is still loading. */
  isLoading: boolean
  /** Whether a source of the draft failed or is not readable, so the draft would assert unknown facts. */
  isUnavailable: boolean
  /** Whether a source that failed can be read again from the problems section. */
  canRetry: boolean
  /** Whether a source was read only in part, so the draft does not propose on track. */
  isIncomplete: boolean
  /** Team and Project the draft is for, so another Project starts a fresh composer. */
  scopeKey: string
  /** Problems collected for the overview. */
  problems: readonly ProjectOverviewProblem[]
  /** Project log summary. */
  raid?: ProjectOverviewRaid | undefined
  /** Phases, Milestones, and Releases. */
  schedule?: ProjectOverviewSchedule | undefined
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
  /** Work Item counts. */
  workItemSummary?: ProjectOverviewWorkItemSummary | undefined
  /** Whether the last Work Item read failed, so the counts are from an earlier read. */
  isWorkItemsStale: boolean
}

/**
 * Shows this week's update drafted from the Project's records in the update composer, so a
 * manager only checks it and publishes. The draft is written once its sources have loaded.
 *
 * @param props - Sources of the draft and the composer.
 * @returns Draft content.
 */
function UpdateDraftContent({
  canRetry,
  composer,
  draftPhrases,
  isIncomplete,
  isLoading,
  isUnavailable,
  problems,
  raid,
  schedule,
  scopeKey,
  t,
  workItemSummary,
  isWorkItemsStale,
}: UpdateDraftContentProps) {
  // The draft is written once, when every source is in. After that the composer stays, so a
  // failed background read never throws away what the manager has edited.
  const [hasStarted, setHasStarted] = useState(false)
  const canStart = !isUnavailable && !isLoading && composer !== undefined
  if (canStart && !hasStarted) setHasStarted(true)
  // A published update is not offered again: the composer would keep the text and send it as a
  // second update. The manager starts the next draft on purpose, which writes it afresh.
  const [publishedCount, setPublishedCount] = useState(0)
  const [isPublished, setIsPublished] = useState(false)
  if (!composer || (!hasStarted && !canStart)) {
    return isUnavailable
      ? (
          <StatusText isError>
            {t(canRetry ? 'projects.overview.draft.unavailable' : 'projects.overview.draft.unavailableManual')}
          </StatusText>
        )
      : <StatusText>{t('projects.overview.loading')}</StatusText>
  }
  const publish = composer.onPublish
  const draft = draftProjectOverviewUpdate({
    isIncomplete,
    phrases: draftPhrases,
    problems,
    raid,
    schedule: composer.draftSchedule ?? schedule,
    workItems: workItemSummary,
  })
  return (
    <div className="grid gap-3">
      <p className="text-sm font-medium text-[var(--workbench-muted)]">
        {t(composer.onPublish
          ? 'projects.overview.draft.hint'
          : composer.hasCadence === false
            ? 'projects.overview.draft.noCadence'
            : 'projects.overview.draft.readOnly')}
      </p>
      {composer.permissionError ? (
        <StatusText isError onRetry={composer.permissionError.onRetry} t={t}>
          {t('projects.overview.draft.permissionFailed')}
        </StatusText>
      ) : null}
      {composer.errorMessage ? (
        <p className="text-sm font-semibold text-fg-red-700" data-testid="project-overview-draft-error" role="alert">
          {composer.errorMessage}
        </p>
      ) : null}
      {isWorkItemsStale && !isPublished ? (
        <StatusText isError>{t('projects.overview.draft.progressStale')}</StatusText>
      ) : null}
      {isPublished ? (
        <div className="flex flex-wrap items-center gap-3" data-testid="project-overview-draft-published" role="status">
          <span className="text-sm font-semibold text-[var(--workbench-text)]">
            {t('projects.overview.draft.published')}
          </span>
          <button
            className="workbench-button-secondary min-h-9 px-3"
            onClick={() => {
              // The next draft is written afresh, so its sources are checked again like the first one.
              setHasStarted(false)
              setIsPublished(false)
            }}
            type="button"
          >
            {t('projects.overview.draft.startNext')}
          </button>
        </div>
      ) : (
        <PlanningStatusUpdateComposer
          key={`${scopeKey}/${publishedCount}`}
          health={draft.health}
          initialDraft={draft}
          labels={composer.labels}
          onPublish={publish ? async (update) => {
            await publish(update)
            setPublishedCount((count) => count + 1)
            setIsPublished(true)
          } : undefined}
          progress={workItemSummary ? estimatePublishedProgressPercent(workItemSummary) : 0}
          template={composer.template}
          templateLoadState={composer.templateLoadState}
        />
      )}
    </div>
  )
}

