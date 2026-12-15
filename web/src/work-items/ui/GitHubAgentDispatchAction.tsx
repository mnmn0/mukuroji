import { useCallback, useId, useState, type ReactNode } from 'react'
import type { AgentRunDispatchBlockedReason, AgentRunDispatchOptionsResponse } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import type { AgentRunDispatchFailure, AgentRunDispatchOutcome } from '../mutations/useDispatchWorkItemToAgent'

/** Read state of the dispatch options. */
export type GitHubAgentDispatchOptionsState =
  | {
      /** The first read has not answered yet. */
      status: 'loading'
    }
  | {
      /** The read failed. */
      status: 'failed'
    }
  | {
      /** The read answered. */
      status: 'loaded'
      /** Options as the server returned them. */
      value: AgentRunDispatchOptionsResponse
    }

/** Inputs for the hand-off of a Work Item to a GitHub Actions agent. */
export type GitHubAgentDispatchActionProps = {
  /** Read state of whether the member can hand the Work Item off now, and to which repositories. */
  options: GitHubAgentDispatchOptionsState
  /** Hands the Work Item to the chosen repository. */
  onDispatch: (repositoryId: string) => Promise<AgentRunDispatchOutcome>
  /** Reads the options again after a failed read. */
  onRetry: () => void
  /** Resolves localized UI labels. */
  t: (key: MessageKey) => string
}

/** Reasons the action explains; a deployment without a GitHub App shows no action at all. */
type ExplainedBlockedReason = Exclude<AgentRunDispatchBlockedReason, 'github-app-not-configured'>

const blockedReasonKeys: Record<ExplainedBlockedReason, MessageKey> = {
  'no-linked-repository': 'agents.handoff.github.blocked.noLinkedRepository',
  'not-assignee': 'agents.handoff.github.blocked.notAssignee',
  'personal-credentials-disabled': 'agents.handoff.github.blocked.personalCredentialsDisabled',
  'not-accepting-runs': 'agents.handoff.github.blocked.notAcceptingRuns',
  'runtime-not-allowed': 'agents.handoff.github.blocked.runtimeNotAllowed',
  'active-run': 'agents.handoff.github.blocked.activeRun',
  'not-ready': 'agents.handoff.github.blocked.notReady',
  'dispatch-pending': 'agents.handoff.github.blocked.dispatchPending',
}

const failureKeys: Record<AgentRunDispatchFailure, MessageKey> = {
  changed: 'agents.handoff.github.failed.changed',
  'github-rejected': 'agents.handoff.github.failed.githubRejected',
  'github-unavailable': 'agents.handoff.github.failed.githubUnavailable',
  failed: 'agents.handoff.github.failed.failed',
}

/**
 * Offers to hand the Work Item to Claude Code in a GitHub Actions workflow (ADR 0147). With one
 * candidate repository it is one click; with several the member chooses one first. When the server
 * reports a reason, the action stays visible but disabled with that reason, except on a deployment
 * without a GitHub App, where nothing is shown. After the hand-off it links to the repository's
 * Actions page.
 *
 * @param props - Options read state, the hand-off, the retry, and the translator.
 * @returns The action, or nothing while loading and when GitHub is not configured.
 */
export function GitHubAgentDispatchAction({ options, onDispatch, onRetry, t }: GitHubAgentDispatchActionProps) {
  const titleId = useId()
  const reasonId = useId()
  const radioName = useId()
  const [chosenRepositoryId, setChosenRepositoryId] = useState<string>()
  const [result, setResult] = useState<{ status: 'idle' | 'sending' } | AgentRunDispatchOutcome>({ status: 'idle' })
  // The button that had focus is gone after the hand-off, so focus moves to the link that replaces it.
  // A stable callback runs only when the link mounts, so later renders do not take focus again.
  const focusOnMount = useCallback((node: HTMLAnchorElement | null) => node?.focus(), [])

  if (options.status === 'loading') return null
  if (options.status === 'failed') {
    return (
      <GitHubAgentDispatchSection t={t} titleId={titleId}>
        <p className="text-xs leading-5 text-[var(--workbench-muted)]">{t('agents.handoff.github.loadFailed')}</p>
        <div>
          <button className="workbench-button-secondary min-h-[44px] px-3" onClick={onRetry} type="button">
            {t('agents.handoff.github.retry')}
          </button>
        </div>
      </GitHubAgentDispatchSection>
    )
  }
  const { value } = options
  const blockedReason = value.available ? undefined : value.blockedReason
  if (blockedReason === 'github-app-not-configured') return null

  if (result.status === 'dispatched') {
    return (
      <GitHubAgentDispatchSection t={t} titleId={titleId}>
        <p className="text-xs font-medium leading-5 text-[var(--workbench-primary-text)]" role="status">
          {t('agents.handoff.github.dispatched').replace('{repository}', result.repository)}
        </p>
        <a
          className="w-fit text-sm font-medium text-[var(--workbench-primary-text)] underline underline-offset-2"
          href={result.actionsUrl}
          ref={focusOnMount}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t('agents.handoff.github.openActions')}
        </a>
        <p className="text-xs leading-5 text-[var(--workbench-muted)]">{t('agents.handoff.github.notStarting')}</p>
      </GitHubAgentDispatchSection>
    )
  }

  const { repositories } = value
  const selected = repositories.length === 1
    ? repositories[0]
    : repositories.find((repository) => repository.repositoryId === chosenRepositoryId)
  const blockedKey = blockedReason === undefined ? undefined : blockedReasonKeys[blockedReason]
  const sending = result.status === 'sending'

  /** Sends the hand-off once and shows its outcome. */
  async function dispatch() {
    if (!selected || sending) return
    setResult({ status: 'sending' })
    setResult(await onDispatch(selected.repositoryId))
  }

  return (
    <GitHubAgentDispatchSection t={t} titleId={titleId}>
      {value.available && repositories.length === 1 ? (
        <p className="text-xs leading-5 text-[var(--workbench-text)]">
          {t('agents.handoff.github.single').replace('{repository}', repositories[0]?.repository ?? '')}
        </p>
      ) : null}
      {value.available && repositories.length > 1 ? (
        <fieldset className="grid gap-2" disabled={sending}>
          <legend className="mb-1 text-xs font-semibold text-[var(--workbench-text)]">{t('agents.handoff.github.choose')}</legend>
          {repositories.map((repository) => (
            <label
              className={`flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm font-semibold ${
                selected?.repositoryId === repository.repositoryId
                  ? 'border-[var(--workbench-primary)] text-[var(--workbench-primary-text)]'
                  : 'border-[var(--workbench-border)] text-[var(--workbench-text)]'
              }`}
              key={repository.repositoryId}
            >
              <input
                checked={selected?.repositoryId === repository.repositoryId}
                className="accent-[var(--workbench-primary)]"
                name={radioName}
                onChange={() => setChosenRepositoryId(repository.repositoryId)}
                type="radio"
              />
              <span className="min-w-0 break-all">{repository.repository}</span>
            </label>
          ))}
          <p className="text-xs leading-5 text-[var(--workbench-text)]">{t('agents.handoff.github.chooseHelp')}</p>
        </fieldset>
      ) : null}
      {value.available ? (
        <p className="text-xs leading-5 text-[var(--workbench-muted)]">{t('agents.handoff.github.credential')}</p>
      ) : null}
      <div>
        <button
          aria-describedby={blockedKey ? reasonId : undefined}
          className="workbench-button-secondary min-h-[44px] px-3"
          data-testid="github-agent-dispatch-action"
          disabled={!value.available || !selected || sending}
          onClick={() => void dispatch()}
          type="button"
        >
          {t(sending ? 'agents.handoff.github.sending' : 'agents.handoff.github.action')}
        </button>
      </div>
      {blockedKey ? (
        <p className="text-xs leading-5 text-[var(--workbench-muted)]" id={reasonId}>{t(blockedKey)}</p>
      ) : null}
      {result.status === 'failed' ? (
        <p className="text-xs leading-5 text-fg-red-700" role="alert">{t(failureKeys[result.reason])}</p>
      ) : null}
    </GitHubAgentDispatchSection>
  )
}

/** Inputs for the titled hand-off section. */
type GitHubAgentDispatchSectionProps = {
  /** Section content. */
  children: ReactNode
  /** Resolves localized UI labels. */
  t: (key: MessageKey) => string
  /** ID of the heading that names the section. */
  titleId: string
}

/**
 * Wraps the hand-off in a section named by its heading.
 *
 * @param props - Child content, translator, and heading ID.
 * @returns A titled section.
 */
function GitHubAgentDispatchSection({ children, t, titleId }: GitHubAgentDispatchSectionProps) {
  return (
    <section aria-labelledby={titleId} className="grid gap-2 border-b border-[var(--workbench-border)] py-3" data-testid="github-agent-dispatch">
      <h3 className="text-xs font-semibold text-[var(--workbench-text)]" id={titleId}>{t('agents.handoff.github.title')}</h3>
      {children}
    </section>
  )
}
