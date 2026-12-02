import { useId } from 'react'
import type { AgentRunRuntime } from '@mukuroji/contracts'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { getHomeAgentRunMinutes, type HomeAgentRun } from '../model/homeAgentRuns'

/** Product names of the agent runtimes; "other" is localized. */
const runtimeNames: Readonly<Record<Exclude<AgentRunRuntime, 'other'>, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  kiro: 'Kiro',
}

/** Props of {@link HomeAgentRuns}. */
export type HomeAgentRunsProps = {
  /** Active runs on the member's Work Items, in display order. */
  runs: readonly HomeAgentRun[]
  /** Whether the boards are being read for the first time. */
  isLoading: boolean
  /** Whether some board could not be read. */
  hasLoadError: boolean
  /** Whether some board left active runs unread. */
  incomplete: boolean
  /** Reads the boards again. */
  onRetry: () => void
  /** Opens the Work Item an agent works on. */
  onOpenRun: (run: HomeAgentRun) => void
  /** Localized message resolver. */
  t: (key: MessageKey) => string
}

/**
 * The "agents at work" group of Home: active agent runs on Work Items the member is responsible
 * for. Runs waiting for a decision and stalled runs come first. While the boards are read for the
 * first time the group says so. Afterwards it is left out while no run is active, nothing failed
 * to load, and every board was read in full. Each run's elapsed minutes are measured up to the
 * time its own board was read.
 *
 * @param props - Runs, load state, and the open action.
 * @returns The group, or nothing.
 */
export function HomeAgentRuns({ hasLoadError, incomplete, isLoading, onOpenRun, onRetry, runs, t }: HomeAgentRunsProps) {
  const titleId = useId()
  const showLoading = isLoading && runs.length === 0 && !hasLoadError
  if (runs.length === 0 && !hasLoadError && !incomplete && !showLoading) return null
  return (
    <section aria-labelledby={titleId} className="grid gap-2" data-testid="home-group-agents">
      <h2 className="flex items-center gap-2 text-app-body font-semibold text-[var(--workbench-text)]" id={titleId}>
        <span aria-hidden="true" className="size-2 rounded-full bg-[var(--workbench-agent)]" />
        {t('workspace.home.group.agents')}
        <span className="text-app-meta font-semibold tabular-nums text-[var(--workbench-muted)]">{runs.length}</span>
      </h2>
      {showLoading ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="home-agents-loading" role="status">
          {t('workspace.home.agents.loading')}
        </p>
      ) : null}
      {hasLoadError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 text-app-meta text-[var(--workbench-muted)]"
          data-testid="home-agents-error"
          role="status"
        >
          <span>{t('workspace.home.agents.loadError')}</span>
          <button
            className="min-h-[44px] rounded-md px-3 font-semibold text-[var(--workbench-primary-text)] hover:bg-[var(--workbench-surface-muted)]"
            onClick={onRetry}
            type="button"
          >
            {t('workspace.home.agents.retry')}
          </button>
        </div>
      ) : null}
      {incomplete ? (
        <p className="text-app-meta text-[var(--workbench-muted)]" data-testid="home-agents-incomplete" role="status">
          {t('workspace.home.agents.incomplete')}
        </p>
      ) : null}
      {runs.length > 0 ? (
        <ul className="divide-y divide-[var(--workbench-border)] overflow-hidden rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface)]">
          {runs.map((run) => (
            <li data-testid={`home-agent-${run.teamId}-${run.workItem.id}`} key={run.id}>
              <button
                className="grid w-full gap-0.5 px-4 py-3 text-left hover:bg-[var(--workbench-surface-muted)]"
                onClick={() => onOpenRun(run)}
                type="button"
              >
                <span className={`text-app-caption font-semibold ${run.lane === 'processing' ? 'text-[var(--workbench-agent-text)]' : 'text-[var(--workbench-danger)]'}`}>
                  {t(`factoryBoard.lane.${run.lane}`)}
                </span>
                <span className="truncate text-app-body font-semibold text-[var(--workbench-text)]">{run.workItem.title}</span>
                <span className="text-app-caption text-[var(--workbench-muted)]">
                  {t('workspace.home.agents.elapsed')
                    .replace('{runtime}', run.run.runtime === 'other'
                      ? run.run.agentName || t('workItems.agentRuns.runtime.other')
                      : runtimeNames[run.run.runtime])
                    .replace('{minutes}', String(getHomeAgentRunMinutes(run.run, new Date(run.readAt))))}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
