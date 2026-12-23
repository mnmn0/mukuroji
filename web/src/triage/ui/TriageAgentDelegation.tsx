import type { WorkflowTransitionActorRole } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'
import type { TriageAgentBlockReason, TriageAgentDelegation } from '../model/agentDelegation'

/** Read state of the delegation shown in the 起票 form. */
export type TriageAgentDelegationState =
  | {
    /** Agent settings or the Work Item configuration are still loading. */
    kind: 'loading'
  }
  | {
    /** Agent settings or the Work Item configuration could not be read. */
    kind: 'unavailable'
  }
  | {
    /** The outcome for the form's current values. */
    kind: 'resolved'
    /** Delegation outcome. */
    delegation: TriageAgentDelegation
  }

/** Props accepted by {@link TriageAgentDelegationNotice}. */
export type TriageAgentDelegationNoticeProps = {
  /** Delegation read state. */
  readonly state: TriageAgentDelegationState
  /** Localized message resolver. */
  readonly t: (key: MessageKey) => string
  /** Reads the Agent settings again after a failed read. */
  readonly onRetry?: () => void
}

/** Label for each workflow transition role. */
const actorRoleKeys: Record<WorkflowTransitionActorRole, MessageKey> = {
  'project-manager': 'workItems.configuration.rules.actor.project-manager',
  assignee: 'workItems.configuration.rules.actor.assignee',
}

/** Props accepted by {@link RoleNote}. */
type RoleNoteProps = {
  /** Sentence that names the roles. */
  readonly children: string
}

/**
 * Shows who may make a step that a workflow restricts to some roles.
 *
 * @param props - The note text.
 * @returns The note paragraph.
 */
function RoleNote({ children }: RoleNoteProps) {
  return <p className="text-xs leading-5 text-[var(--workbench-muted)]">{children}</p>
}

/** Message for each block reason. */
const blockReasonKeys: Record<TriageAgentBlockReason, MessageKey> = {
  notAcceptingRuns: 'triage.agent.blocked.notAcceptingRuns',
  noAcceptanceCriteria: 'triage.agent.blocked.noAcceptanceCriteria',
  originUnreviewed: 'triage.agent.blocked.originUnreviewed',
  initialStatusNotCandidate: 'triage.agent.blocked.initialStatusNotCandidate',
  noTransition: 'triage.agent.blocked.noTransition',
  startStatusRestricted: 'triage.agent.blocked.startStatusRestricted',
  startStatusRequirements: 'triage.agent.blocked.startStatusRequirements',
  readyStatusRequirements: 'triage.agent.blocked.readyStatusRequirements',
}

/**
 * Tells the operator, before creating the Work Item, whether the assignee's agent can take it and
 * what stops it otherwise.
 *
 * @param props - Delegation state and the message resolver.
 * @returns The delegation section of the 起票 form.
 */
export function TriageAgentDelegationNotice({ onRetry, state, t }: TriageAgentDelegationNoticeProps) {
  return (
    <section
      aria-label={t('triage.agent.title')}
      className="grid gap-1.5 rounded-md border border-[var(--workbench-border)] border-l-4 border-l-[var(--workbench-agent)] bg-surface p-3"
      data-testid="triage-agent-delegation"
    >
      <h4 className="text-sm font-semibold text-[var(--workbench-text)]">{t('triage.agent.title')}</h4>
      <TriageAgentDelegationBody onRetry={onRetry} state={state} t={t} />
    </section>
  )
}

/**
 * Renders the sentences of one delegation state.
 *
 * @param props - Delegation state and the message resolver.
 * @returns The state's sentences.
 */
function TriageAgentDelegationBody({ onRetry, state, t }: TriageAgentDelegationNoticeProps) {
  if (state.kind === 'loading') {
    return <p className="text-sm text-[var(--workbench-muted)]" role="status">{t('triage.agent.loading')}</p>
  }
  if (state.kind === 'unavailable') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm text-[var(--workbench-muted)]">{t('triage.agent.unavailable')}</p>
        {onRetry ? (
          <button className="workbench-button-secondary min-h-10 px-3 text-sm" onClick={onRetry} type="button">
            {t('triage.agent.retry')}
          </button>
        ) : null}
      </div>
    )
  }
  const { delegation } = state
  const initialName = delegation.initialStatus?.name ?? ''
  if (delegation.kind === 'ready') {
    return (
      <>
        <p className="text-sm font-medium text-[var(--workbench-text)]">
          {t('triage.agent.ready').replace('{status}', initialName)}
        </p>
        {delegation.createRoles ? <RoleNote>{t('triage.agent.createRoles')}</RoleNote> : null}
        <p className="text-xs leading-5 text-[var(--workbench-muted)]">{t('triage.agent.blockedByNote')}</p>
      </>
    )
  }
  if (delegation.kind === 'afterMove') {
    return (
      <>
        <p className="text-sm font-medium text-[var(--workbench-text)]">
          {t('triage.agent.afterMove')
            .replace('{status}', delegation.readyStatus.name)
            .replace('{initial}', initialName)}
        </p>
        {delegation.createRoles ? <RoleNote>{t('triage.agent.createRoles')}</RoleNote> : null}
        {delegation.moveRoles ? (
          <RoleNote>
            {t('triage.agent.moveRoles')
              .replace('{status}', delegation.readyStatus.name)
              .replace('{roles}', delegation.moveRoles.map((role) => t(actorRoleKeys[role])).join(' / '))}
          </RoleNote>
        ) : null}
      </>
    )
  }
  return (
    <>
      <p className="text-sm font-semibold text-[var(--workbench-text)]">{t('triage.agent.blocked')}</p>
      <ul className="grid list-disc gap-1 pl-5 text-sm text-[var(--workbench-text)]">
        {delegation.reasons.map((reason) => (
          <li key={reason}>{t(blockReasonKeys[reason]).replace('{initial}', initialName)}</li>
        ))}
      </ul>
    </>
  )
}
