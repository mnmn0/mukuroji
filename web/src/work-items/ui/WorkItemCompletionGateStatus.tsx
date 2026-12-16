import {
  WORK_ITEM_COMPLETION_GATE_OVERRIDE_REASON_MAX_LENGTH,
  describeWorkItemCompletionGate,
  needsWorkItemCompletionGatePullRequests,
  nextWorkItemCompletionGatePullRequestsExpiry,
  readWorkItemCompletionGatePullRequests,
  type ApprovalSummary,
  type WorkItemAcceptanceCriterion,
  type WorkItemCompletionGateConditionState,
  type WorkItemCompletionGatePolicy,
  type WorkItemCompletionGateRequirement,
  type WorkItemArtifactStatusesResponse,
} from '@mukuroji/contracts'
import { useEffect, useId, useState } from 'react'
import { createTranslator, type Locale, type MessageKey } from '../../shared/i18n/i18n'
import { useWorkItemArtifactStatuses } from '../queries/useWorkItemArtifactStatuses'
import { COMPLETION_GATE_CONDITION_LABEL_KEYS, COMPLETION_GATE_OVERRIDE_REASON_FORM_FIELD } from '../model/completionGateOverride'

/** Label of each evaluated requirement. */
const requirementLabelKeys = {
  warn: 'workItems.configuration.completionGate.requirement.warn',
  required: 'workItems.configuration.completionGate.requirement.required',
} as const satisfies Record<Exclude<WorkItemCompletionGateRequirement, 'off'>, MessageKey>

/** Label of each condition state. */
const stateLabelKeys = {
  met: 'workItems.completionGate.state.met',
  unmet: 'workItems.completionGate.state.unmet',
  unavailable: 'workItems.completionGate.state.unavailable',
} as const satisfies Record<WorkItemCompletionGateConditionState, MessageKey>

/** Props shared by the completion Gate checklist and its pull request reading wrapper. */
type CompletionGateChecklistBaseProps = {
  /** Team completion Gate, if any. */
  policy: WorkItemCompletionGatePolicy | undefined
  /** Acceptance criteria to evaluate: the open draft while one is edited, else the saved list. */
  acceptanceCriteria: readonly WorkItemAcceptanceCriterion[] | undefined
  /**
   * Approval counts of the Work Item. The API leaves the summary out when the Work Item has no
   * approvals, so an absent summary counts as none.
   */
  approvalSummary: ApprovalSummary | undefined
  /** Display locale. */
  locale: Locale
  /**
   * Editor form that submits an override reason with the Work Item's other changes. Pass it only
   * when the viewer manages the Work Item; the reason field is shown while a required condition is
   * unmet.
   */
  overrideFormId?: string
}

/** Props accepted by the completion Gate checklist. */
export type WorkItemCompletionGateStatusProps = CompletionGateChecklistBaseProps & {
  /**
   * Work Item whose reported pull requests the pull request conditions read. Without an access
   * token those conditions show as unavailable, as the server would fail them closed.
   */
  pullRequestSource?: {
    /** Session access token. */
    accessToken: string | undefined
    /** Team that owns the Work Item. */
    teamId: string | undefined
    /** Work Item ID. */
    workItemId: string
  }
}

/** State of the read of the Work Item's reported pull requests. */
export type CompletionGatePullRequestRead = {
  /** Artifact statuses of the Work Item, once read. */
  response?: WorkItemArtifactStatusesResponse
  /** Whether the latest read failed. */
  failed: boolean
  /** Reads the statuses again. */
  onRetry?: () => void
}

/** Props of the completion Gate checklist given the pull request read state. */
export type WorkItemCompletionGateChecklistProps = CompletionGateChecklistBaseProps & {
  /** Read of the reported pull requests; absent when none could be read. */
  pullRequestRead?: CompletionGatePullRequestRead
}

/**
 * Shows the Team's completion Gate as a checklist of the conditions it evaluates and whether the
 * saved Work Item meets each one, reading the Work Item's reported pull requests when the Gate has
 * pull request conditions. The server evaluates the Gate again when the Work Item is completed.
 *
 * @param props - Gate policy and the Work Item state it is evaluated against.
 * @returns The checklist, or nothing when the Team evaluates no condition.
 */
export function WorkItemCompletionGateStatus({ pullRequestSource, ...props }: WorkItemCompletionGateStatusProps) {
  const needsPullRequests = needsWorkItemCompletionGatePullRequests(props.policy)
  const workItemId = pullRequestSource?.workItemId ?? ''
  const { data, error, mutate } = useWorkItemArtifactStatuses(
    needsPullRequests ? pullRequestSource?.accessToken : undefined,
    pullRequestSource?.teamId,
    workItemId,
    needsPullRequests ? 1 : 0,
  )
  return (
    <WorkItemCompletionGateChecklist
      {...props}
      pullRequestRead={{
        // A response kept from another Work Item while this one loads is not this Work Item's.
        ...(data?.workItemId === workItemId ? { response: data } : {}),
        failed: error !== undefined,
        onRetry: () => { void mutate() },
      }}
    />
  )
}

/**
 * Renders the completion Gate checklist from already read pull request statuses. A verified status
 * that goes stale while the same response is shown is judged again when it expires.
 *
 * @param props - Gate policy, the Work Item state, and the pull request read state.
 * @returns The checklist, or nothing when the Team evaluates no condition.
 */
export function WorkItemCompletionGateChecklist({
  acceptanceCriteria,
  approvalSummary,
  locale,
  overrideFormId,
  policy,
  pullRequestRead,
}: WorkItemCompletionGateChecklistProps) {
  const t = createTranslator(locale)
  const headingId = useId()
  const [, setExpiryTick] = useState(0)
  const needsPullRequests = needsWorkItemCompletionGatePullRequests(policy)
  // A failed or not yet finished read leaves the pull request conditions unavailable.
  const response = needsPullRequests && pullRequestRead?.failed !== true ? pullRequestRead?.response : undefined
  const now = new Date()
  // The server's Gate reads merged pull requests again too, so the override field follows their expiry.
  const nextExpiry = response === undefined
    ? undefined
    : nextWorkItemCompletionGatePullRequestsExpiry(response, now, { finalStatusesExpire: true })
  useEffect(() => {
    if (nextExpiry === undefined) return undefined
    // Polling keeps the same response through a provider outage, so a stale status needs its own render.
    const timer = setTimeout(() => setExpiryTick((tick) => tick + 1), Math.max(0, nextExpiry - Date.now()))
    return () => clearTimeout(timer)
  }, [nextExpiry])
  // The server's Gate does not judge a status kept through a provider outage, so neither does this.
  const pullRequests = response === undefined ? undefined : readWorkItemCompletionGatePullRequests(response, now)
  const gateState = {
    acceptanceCriteria: acceptanceCriteria ?? [],
    approvalSummary: approvalSummary ?? { pendingCount: 0, approvedCount: 0, changesRequestedCount: 0 },
  }
  const statuses = describeWorkItemCompletionGate(policy, { ...gateState, ...(pullRequests ? { pullRequests } : {}) })
  // The checklist shows the last read result, but the server reads a merged pull request again when
  // it completes the Work Item and fails closed when it cannot, so the override is offered from then on.
  const serverPullRequests = response === undefined
    ? undefined
    : readWorkItemCompletionGatePullRequests(response, now, { finalStatusesExpire: true })
  const serverStatuses = describeWorkItemCompletionGate(policy, {
    ...gateState,
    ...(serverPullRequests ? { pullRequests: serverPullRequests } : {}),
  })
  const retryPullRequests = needsPullRequests && pullRequestRead?.failed === true ? pullRequestRead.onRetry : undefined
  if (statuses.length === 0) return null
  const met = statuses.filter((status) => status.state === 'met').length
  const blocksCompletion = serverStatuses.some((status) => status.requirement === 'required' && status.state !== 'met')

  return (
    <section
      aria-labelledby={headingId}
      className="workbench-panel-muted grid min-w-0 gap-3 p-3"
      data-testid="work-item-completion-gate"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[var(--workbench-text)]" id={headingId}>
          {t('workItems.completionGate.title')}
        </h3>
        <span className="text-xs text-[var(--workbench-muted)]">
          {t('workItems.completionGate.summary')
            .replace('{met}', String(met))
            .replace('{total}', String(statuses.length))}
        </span>
      </div>
      <p className="text-xs text-[var(--workbench-muted)]">{t('workItems.completionGate.help')}</p>
      <ul className="grid gap-1.5">
        {statuses.map((status) => (
          <li
            className="flex min-w-0 flex-wrap items-start gap-2 text-sm text-[var(--workbench-text)]"
            data-state={status.state}
            key={status.condition}
          >
            <span
              aria-hidden="true"
              className={status.state === 'met' ? 'text-[var(--workbench-success)]' : 'text-[var(--workbench-muted)]'}
            >
              {status.state === 'met' ? '☑' : '☐'}
            </span>
            <span className="min-w-0 flex-1 break-words">
              <span className="sr-only">{t(stateLabelKeys[status.state])}{': '}</span>
              {t(COMPLETION_GATE_CONDITION_LABEL_KEYS[status.condition])}
            </span>
            <span className="text-xs text-[var(--workbench-muted)]">
              {t(requirementLabelKeys[status.requirement])}
              {status.state === 'met' ? null : ` · ${t(stateLabelKeys[status.state])}`}
            </span>
          </li>
        ))}
      </ul>
      {retryPullRequests === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <span className="text-xs text-[var(--workbench-muted)]">{t('workItems.completionGate.pullRequestsReadFailed')}</span>
          <button className="workbench-button-secondary h-7 px-2 text-xs" onClick={retryPullRequests} type="button">
            {t('workItems.completionGate.retryPullRequests')}
          </button>
        </div>
      )}
      {overrideFormId !== undefined && blocksCompletion ? (
        <div className="grid min-w-0 gap-1.5">
          <label className="text-sm font-semibold text-[var(--workbench-text)]" htmlFor={`${headingId}-override`}>
            {t('workItems.completionGate.override.label')}
          </label>
          <textarea
            aria-describedby={`${headingId}-override-help`}
            className="workbench-input min-h-16 w-full min-w-0 px-3 py-2 font-normal"
            form={overrideFormId}
            id={`${headingId}-override`}
            maxLength={WORK_ITEM_COMPLETION_GATE_OVERRIDE_REASON_MAX_LENGTH}
            name={COMPLETION_GATE_OVERRIDE_REASON_FORM_FIELD}
          />
          <span className="text-xs font-medium text-[var(--workbench-muted)]" id={`${headingId}-override-help`}>
            {t('workItems.completionGate.override.help')}
          </span>
        </div>
      ) : null}
    </section>
  )
}
