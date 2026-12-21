import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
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
      /** Whether they answer an earlier revision while the current one loads; they cannot be sent then. */
      stale?: boolean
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

/** Where the hand-off sent from this action stands. */
type GitHubAgentDispatchProgress =
  | {
      /** Nothing was sent yet. */
      status: 'idle'
    }
  | {
      /** A request is on its way. */
      status: 'sending'
      /** Repository the request names. */
      repositoryId: string
      /** Whether it sends an unanswered request again, so the action keeps offering only that retry. */
      resending: boolean
    }
  | AgentRunDispatchOutcome

/** Reasons the action explains; a deployment without a GitHub App shows no action at all. */
type ExplainedBlockedReason = Exclude<AgentRunDispatchBlockedReason, 'github-app-not-configured'>

const blockedReasonKeys: Record<ExplainedBlockedReason, MessageKey> = {
  'web-app-origin-not-configured': 'agents.handoff.github.blocked.webAppOriginNotConfigured',
  'no-linked-repository': 'agents.handoff.github.blocked.noLinkedRepository',
  'not-assignee': 'agents.handoff.github.blocked.notAssignee',
  'no-edit-access': 'agents.handoff.github.blocked.noEditAccess',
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
 * Actions page. When no answer arrived, the hand-off may have happened and the options may already
 * report it pending, so the action offers only to send that request again, whatever the options say;
 * the server answers it with the recorded dispatch.
 *
 * @param props - Options read state, the hand-off, the retry, and the translator.
 * @returns The action, or nothing while loading and when GitHub is not configured.
 */
export function GitHubAgentDispatchAction({ options, onDispatch, onRetry, t }: GitHubAgentDispatchActionProps) {
  const titleId = useId()
  const reasonId = useId()
  const radioName = useId()
  const [chosenRepositoryId, setChosenRepositoryId] = useState<string>()
  const [result, setResult] = useState<GitHubAgentDispatchProgress>({ status: 'idle' })
  // The button that had focus is gone after the request, so focus moves to the link or button that
  // replaces it, once per answer: a link that mounts again later (an options refresh moves it to
  // another branch) does not take focus from where the member is.
  const focusPending = useRef(false)
  const focusOnMount = useCallback((node: HTMLElement | null) => {
    if (!node || !focusPending.current) return
    focusPending.current = false
    node.focus()
  }, [])
  // The resend button stays mounted while its request is on its way (only disabled), so its ref does
  // not run again: when the answer is still unanswered, focus returns to it here.
  const resendButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (result.status !== 'unanswered' || !focusPending.current || !resendButton.current) return
    focusPending.current = false
    resendButton.current.focus()
  }, [result])
  const sending = result.status === 'sending'

  /**
   * Sends a request and shows its outcome; does nothing while another one is on its way.
   *
   * @param repositoryId - Repository the request names.
   * @param resending - Whether it sends an unanswered request again.
   */
  async function send(repositoryId: string, resending: boolean) {
    if (sending) return
    setResult({ status: 'sending', repositoryId, resending })
    const outcome = await onDispatch(repositoryId)
    focusPending.current = outcome.status !== 'failed'
    setResult(outcome)
  }

  const unansweredRepositoryId = result.status === 'unanswered' || (result.status === 'sending' && result.resending)
    ? result.repositoryId
    : undefined
  if (unansweredRepositoryId !== undefined) {
    return (
      <GitHubAgentDispatchSection t={t} titleId={titleId}>
        <p className="text-xs leading-5 text-fg-red-700" role="alert">{t('agents.handoff.github.unanswered')}</p>
        <div>
          <button
            className="workbench-button-secondary min-h-[44px] px-3"
            data-testid="github-agent-dispatch-resend"
            disabled={sending}
            onClick={() => void send(unansweredRepositoryId, true)}
            ref={resendButton}
            type="button"
          >
            {t(sending ? 'agents.handoff.github.sending' : 'agents.handoff.github.resend')}
          </button>
        </div>
      </GitHubAgentDispatchSection>
    )
  }

  if (options.status === 'loading') return null
  if (options.status === 'failed') {
    // The options are read again after every hand-off; a failed read must not hide a confirmed one.
    return (
      <GitHubAgentDispatchSection t={t} titleId={titleId}>
        {result.status === 'dispatched' ? (
          <>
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
          </>
        ) : null}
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

  // Once the server allows a new hand-off again (the earlier one expired), the controls come back
  // below the earlier run's Actions link.
  if (result.status === 'dispatched' && !value.available) {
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

  return (
    <GitHubAgentDispatchSection t={t} titleId={titleId}>
      {result.status === 'dispatched' ? (
        <a
          className="w-fit text-sm font-medium text-[var(--workbench-primary-text)] underline underline-offset-2"
          href={result.actionsUrl}
          ref={focusOnMount}
          rel="noopener noreferrer"
          target="_blank"
        >
          {t('agents.handoff.github.openActions')}
        </a>
      ) : null}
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
          disabled={!value.available || !selected || sending || options.stale === true}
          onClick={() => {
            if (selected) void send(selected.repositoryId, false)
          }}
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
