import type { AgentRunActivity, AgentRunUsage, AgentRunView, WorkItemAgentCostLimitGeneration } from '@mukuroji/contracts'
import { useMemo, useState, type ReactNode } from 'react'
import { WorkItemAgentCostLimitContainer } from '../../features/agent-settings/ui/WorkItemAgentCostLimitContainer'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import type { Locale } from '../../shared/i18n/i18n'
import { releaseAgentRun } from '../api/agentRuns'
import {
  formatAgentRunCredential,
  readAgentRunDisplayState,
  shortenAgentInstanceHash,
  splitAgentRuns,
  type AgentRunDisplayState,
} from '../model/agentRunDisplay'
import { applyAgentRunToHistory, useWorkItemAgentRuns } from '../queries/useWorkItemAgentRuns'
import { createWorkItemAgentRunsLabels, type WorkItemAgentRunsLabels } from './agentRunLabels'

/** Props of the pure Agent Run panel. */
export type WorkItemAgentRunsPanelProps = {
  /** Runs, newest first. */
  runs: readonly AgentRunView[]
  /** Whether older runs exist beyond the listed ones. */
  hasMore?: boolean
  /** Token usage of the listed runs added together. */
  usageTotal?: AgentRunUsage
  /** Tool time and waits of the listed runs added together. */
  activityTotal?: AgentRunActivity
  /** The Work Item's AI cost limit, shown beside the cost of its runs. */
  costLimit?: ReactNode
  /** Locale-aware text. */
  labels: WorkItemAgentRunsLabels
  /** Whether the first page is loading. */
  isLoading?: boolean
  /** Safe loading failure text. */
  errorMessage?: string
  /** Formats an ISO 8601 timestamp for display. */
  formatDateTime: (value: string) => string
  /** Reloads the runs. */
  onRetry?: () => Promise<void> | void
  /** Releases an active run; omitted when releasing is not wired. */
  onRelease?: (run: AgentRunView) => Promise<void>
}

/** Props of the Agent Run panel connected to the Web API. */
export type WorkItemAgentRunsPanelContainerProps = {
  /** Session access token. */
  accessToken: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
  /** Creation time and key of the Work Item whose detail is on display. */
  displayedWorkItem: WorkItemAgentCostLimitGeneration
  /** Display locale. */
  locale: Locale
}

/** Badge class for each display state. */
const stateBadgeClasses: Record<AgentRunDisplayState, string> = {
  running: 'workbench-badge-primary',
  stalled: 'workbench-badge-warning',
  completed: 'workbench-badge-success',
  paused: 'workbench-badge',
  failed: 'workbench-badge-danger',
  released: 'workbench-badge',
  superseded: 'workbench-badge',
}

/**
 * Shows a Work Item's Agent Runs and lets the assignee or a Team manager release the active run.
 *
 * @param props - Connection inputs.
 * @returns Connected panel.
 */
export function WorkItemAgentRunsPanelContainer({
  accessToken,
  displayedWorkItem,
  locale,
  teamId,
  workItemId,
}: WorkItemAgentRunsPanelContainerProps) {
  const labels = useMemo(() => createWorkItemAgentRunsLabels(locale), [locale])
  const formatDateTime = useMemo(() => {
    const formatter = new Intl.DateTimeFormat(locale === 'ja' ? 'ja-JP' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' })
    return (value: string) => formatter.format(new Date(value))
  }, [locale])
  const mutationRunner = useMemo(() => createMutationRequestRunner(), [])
  const { data, error, isLoading, mutate } = useWorkItemAgentRuns(accessToken, teamId, workItemId)

  return (
    <WorkItemAgentRunsPanel
      errorMessage={!data && error ? labels.loadError : undefined}
      formatDateTime={formatDateTime}
      hasMore={data?.hasMore ?? false}
      isLoading={isLoading}
      labels={labels}
      onRelease={async (run) => {
        const released = await mutationRunner.run(
          `agent-run:release:${teamId}:${run.runId}`,
          run.runId,
          (context) => releaseAgentRun(accessToken, teamId, run.runId, context),
        )
        // The release is committed: show it from the response, and keep a failed refresh from
        // reporting the release as failed.
        await mutate((current) => applyAgentRunToHistory(current, released), { revalidate: false })
        void mutate().catch(() => undefined)
      }}
      onRetry={async () => {
        await mutate()
      }}
      runs={data?.items ?? []}
      usageTotal={data?.usageTotal}
      activityTotal={data?.activityTotal}
      costLimit={(
        <WorkItemAgentCostLimitContainer
          accessToken={accessToken}
          displayedWorkItem={displayedWorkItem}
          locale={locale}
          teamId={teamId}
          workItemId={workItemId}
        />
      )}
    />
  )
}

/**
 * Pure view of a Work Item's Agent Runs.
 *
 * @param props - Runs, text, and actions.
 * @returns Panel.
 */
export function WorkItemAgentRunsPanel({
  errorMessage,
  formatDateTime,
  hasMore = false,
  isLoading,
  labels,
  onRelease,
  onRetry,
  runs,
  usageTotal,
  activityTotal,
  costLimit,
}: WorkItemAgentRunsPanelProps) {
  const [releasingRunId, setReleasingRunId] = useState<string>()
  const [releaseFailed, setReleaseFailed] = useState(false)
  const { active, history } = splitAgentRuns(runs)

  /**
   * Releases a run after the viewer confirms it.
   *
   * @param run - Active run to release.
   */
  const release = async (run: AgentRunView) => {
    if (!onRelease || !window.confirm(labels.releaseConfirm)) return
    setReleasingRunId(run.runId)
    setReleaseFailed(false)
    try {
      await onRelease(run)
    } catch {
      setReleaseFailed(true)
    } finally {
      setReleasingRunId(undefined)
    }
  }

  return (
    <section className="grid min-w-0 gap-3" data-testid="work-item-agent-runs-panel">
      <div className="min-w-0">
        <h3 className="text-sm font-semibold text-[var(--workbench-text)]">{labels.title}</h3>
        <p className="mt-1 text-xs font-medium leading-5 text-[var(--workbench-muted)]">{labels.description}</p>
      </div>

      {errorMessage ? (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
          <span>{errorMessage}</span>
          {onRetry ? (
            <button className="workbench-button-secondary min-h-8 px-3" onClick={() => { void onRetry() }} type="button">
              {labels.retry}
            </button>
          ) : null}
        </div>
      ) : isLoading ? (
        <p className="text-sm font-medium text-[var(--workbench-muted)]" role="status">{labels.loading}</p>
      ) : runs.length === 0 ? (
        <p className="text-sm font-medium text-[var(--workbench-muted)]">{labels.empty}</p>
      ) : null}

      {usageTotal ? <AgentRunUsageSummary labels={labels} usage={usageTotal} /> : null}
      {costLimit}
      {activityTotal || (usageTotal && usageTotal.aiDurationMs > 0)
        ? <AgentRunActivitySummary activity={activityTotal} labels={labels} usage={usageTotal} />
        : null}

      {releaseFailed ? (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
          {labels.releaseError}
        </p>
      ) : null}

      {active ? (
        <article className="grid min-w-0 gap-2 rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] p-3" data-testid="work-item-agent-run-active">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <AgentRunStateBadge labels={labels} run={active} />
              <AgentRunResumedBadge labels={labels} run={active} />
              <span className="truncate text-sm font-semibold text-[var(--workbench-text)]">{active.agentName}</span>
              {active.agentName !== labels.runtimes[active.runtime] ? (
                <span className="workbench-badge">{labels.runtimes[active.runtime]}</span>
              ) : null}
            </div>
            {active.canRelease && onRelease ? (
              <button
                className="workbench-button-secondary min-h-8 px-3"
                disabled={releasingRunId === active.runId}
                onClick={() => { void release(active) }}
                type="button"
              >
                {labels.release}
              </button>
            ) : null}
          </div>
          <dl className="grid grid-cols-3 gap-2 text-xs max-[520px]:grid-cols-1">
            <AgentRunTime label={labels.startedAt} value={formatDateTime(active.startedAt)} />
            <AgentRunTime label={labels.lastActivity} value={formatDateTime(active.lastHeartbeatAt)} />
            <AgentRunTime label={labels.leaseExpiresAt} value={formatDateTime(active.leaseExpiresAt)} />
            {active.startedBy ? (
              <>
                <AgentRunTime label={labels.startedByCredential} value={formatAgentRunCredential(active.startedBy)} wrap />
                <AgentRunTime label={labels.startedByInstance} value={shortenAgentInstanceHash(active.startedBy.instanceIdHash)} />
              </>
            ) : null}
          </dl>
          {active.usage ? (
            <p className="text-xs font-medium text-[var(--workbench-muted)]" data-testid="agent-run-usage">{labels.formatUsageCompact(active.usage)}</p>
          ) : null}
          {active.activity || (active.usage?.aiDurationMs ?? 0) > 0 ? (
            <p className="text-xs font-medium text-[var(--workbench-muted)]" data-testid="agent-run-activity">{labels.formatActivityCompact(active.usage, active.activity)}</p>
          ) : null}
          {active.stalled ? (
            <p className="text-xs font-semibold text-[var(--workbench-muted)]">{labels.stalledHint}</p>
          ) : null}
        </article>
      ) : null}

      {history.length > 0 ? (
        <div className="grid min-w-0 gap-2">
          <h4 className="workbench-eyebrow text-[var(--workbench-muted)]">{labels.history}</h4>
          <ol className="grid min-w-0 gap-1.5">
            {history.map((run) => (
              <li className="flex min-w-0 flex-wrap items-center gap-2 text-xs font-medium text-[var(--workbench-muted)]" key={run.runId}>
                <AgentRunStateBadge labels={labels} run={run} />
                <AgentRunResumedBadge labels={labels} run={run} />
                <span className="truncate font-semibold text-[var(--workbench-text)]">{run.agentName}</span>
                {run.agentName !== labels.runtimes[run.runtime] ? <span>{labels.runtimes[run.runtime]}</span> : null}
                <span className="whitespace-nowrap">
                  {formatDateTime(run.startedAt)}
                  {run.finishedAt ? ` – ${formatDateTime(run.finishedAt)}` : ''}
                </span>
                {run.usage ? <span className="whitespace-nowrap" data-testid="agent-run-usage">{labels.formatUsageCompact(run.usage)}</span> : null}
                {run.activity || (run.usage?.aiDurationMs ?? 0) > 0 ? <span className="min-w-0 [overflow-wrap:anywhere]" data-testid="agent-run-activity">{labels.formatActivityCompact(run.usage, run.activity)}</span> : null}
                {run.startedBy ? (
                  <span className="min-w-0 [overflow-wrap:anywhere]" data-testid="agent-run-started-by" title={run.startedBy.instanceIdHash}>
                    {`${labels.startedByCredential}: ${formatAgentRunCredential(run.startedBy)} · ${labels.startedByInstance}: ${shortenAgentInstanceHash(run.startedBy.instanceIdHash)}`}
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {hasMore ? (
        <p className="text-xs font-medium text-[var(--workbench-muted)]">{labels.historyTruncated}</p>
      ) : null}
    </section>
  )
}

/**
 * Shows the token usage of a Work Item's listed runs.
 *
 * @param props - Usage and text.
 * @returns Summary block.
 */
function AgentRunUsageSummary({ labels, usage }: {
  /** Panel text. */
  labels: WorkItemAgentRunsLabels
  /** Usage added together over the listed runs. */
  usage: AgentRunUsage
}) {
  return (
    <div className="grid min-w-0 gap-1 rounded-md border border-[var(--workbench-border)] px-3 py-2" data-testid="work-item-agent-run-usage">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="workbench-eyebrow text-[var(--workbench-muted)]" title={labels.usageHint}>{labels.usageTotal}</h4>
        <span className="text-xs font-semibold text-[var(--workbench-text)]">{labels.formatUsageDetail(usage)}</span>
      </div>
      <p className="text-xs font-medium leading-5 text-[var(--workbench-text)]">{labels.formatUsageTokens(usage)}</p>
      {usage.byModel.length > 1 ? (
        <div className="grid min-w-0 gap-0.5" data-testid="work-item-agent-run-models">
          <h5 className="text-xs font-semibold text-[var(--workbench-muted)]">{labels.modelsTitle}</h5>
          <ul className="grid min-w-0 gap-0.5">
            {usage.byModel.map((model) => (
              <li className="min-w-0 text-xs font-medium text-[var(--workbench-text)] [overflow-wrap:anywhere]" key={model.model}>{labels.formatModel(model)}</li>
            ))}
          </ul>
        </div>
      ) : usage.models.length > 0 ? (
        <p className="truncate text-xs font-medium text-[var(--workbench-muted)]">{usage.models.join(', ')}</p>
      ) : null}
      {usage.hasMore ? <p className="text-xs font-medium text-[var(--workbench-muted)]">{labels.usagePartial}</p> : null}
    </div>
  )
}

/** Number of tools the time breakdown lists. */
const activityToolsShown = 5

/**
 * Shows where the time of a Work Item's listed runs went: model requests, tools, and waits.
 *
 * @param props - Usage, activity, and text.
 * @returns Summary block.
 */
function AgentRunActivitySummary({ activity, labels, usage }: {
  /** Tool time and waits added together over the listed runs. */
  activity?: AgentRunActivity
  /** Panel text. */
  labels: WorkItemAgentRunsLabels
  /** Usage with the model request time. */
  usage?: AgentRunUsage
}) {
  return (
    <div className="grid min-w-0 gap-1 rounded-md border border-[var(--workbench-border)] px-3 py-2" data-testid="work-item-agent-run-activity">
      <h4 className="workbench-eyebrow text-[var(--workbench-muted)]" title={labels.activityHint}>{labels.activityTitle}</h4>
      <p className="text-xs font-medium leading-5 text-[var(--workbench-text)]">{labels.formatActivityBreakdown(usage?.aiDurationMs ?? 0, activity)}</p>
      {activity && activity.tools.length > 0 ? (
        <ul className="grid min-w-0 gap-0.5">
          {activity.tools.slice(0, activityToolsShown).map((tool) => (
            <li className="min-w-0 text-xs font-medium text-[var(--workbench-muted)] [overflow-wrap:anywhere]" key={`${tool.kind}:${tool.name}`}>{labels.formatTool(tool)}</li>
          ))}
        </ul>
      ) : null}
      {activity?.hasMore ? <p className="text-xs font-medium text-[var(--workbench-muted)]">{labels.activityPartial}</p> : null}
    </div>
  )
}

/**
 * Shows the display state of a run.
 *
 * @param props - Run and text.
 * @returns Badge.
 */
function AgentRunStateBadge({ labels, run }: {
  /** Panel text. */
  labels: WorkItemAgentRunsLabels
  /** Run to describe. */
  run: AgentRunView
}) {
  const state = readAgentRunDisplayState(run)
  return <span className={stateBadgeClasses[state]}>{labels.states[state]}</span>
}

/**
 * Marks a run that resumed an earlier run of the same Work Item.
 *
 * @param props - Run and text.
 * @returns Badge, or nothing for a run that was not resumed.
 */
function AgentRunResumedBadge({ labels, run }: {
  /** Panel text. */
  labels: WorkItemAgentRunsLabels
  /** Run to describe. */
  run: AgentRunView
}) {
  if (run.resumedFromRunId === undefined) return null
  return <span className="workbench-badge" data-testid="agent-run-resumed" title={labels.resumedHint}>{labels.resumed}</span>
}

/**
 * Shows one labeled time of a run.
 *
 * @param props - Label and formatted value.
 * @returns Definition list entry.
 */
function AgentRunTime({ label, value, wrap = false }: {
  /** Field label. */
  label: string
  /** Formatted value. */
  value: string
  /** Wraps a long value instead of cutting it off, so its end stays readable. */
  wrap?: boolean
}) {
  return (
    <div className="grid min-w-0 gap-0.5">
      <dt className="font-semibold text-[var(--workbench-muted)]">{label}</dt>
      <dd className={`${wrap ? '[overflow-wrap:anywhere]' : 'truncate'} font-medium text-[var(--workbench-text)]`}>{value}</dd>
    </div>
  )
}
