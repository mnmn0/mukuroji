import {
  AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS,
  isFinalAgentRunArtifactStatus,
  isStaleAgentRunArtifactStatus,
  type AgentRunArtifactStatus,
  type WorkItemArtifactStatusesResponse,
} from './agent-run-artifact-statuses'
import type { WorkItemAcceptanceCriterion } from './work-item-acceptance-criteria'

/**
 * How strictly a Team applies one completion Gate condition.
 *
 * - `off`: the condition is not evaluated.
 * - `warn`: the condition is reported but does not block completion.
 * - `required`: the server rejects a move into the `completed` category while the condition is unmet.
 */
export type WorkItemCompletionGateRequirement = 'off' | 'warn' | 'required'

/** Completion Gate requirements in the order settings screens present them. */
export const WORK_ITEM_COMPLETION_GATE_REQUIREMENTS: readonly WorkItemCompletionGateRequirement[] = [
  'off',
  'warn',
  'required',
]

/**
 * One condition a Work Item can be required to meet before it moves into the `completed` category.
 *
 * - `acceptance-criteria`: every acceptance criterion is satisfied. A Work Item without criteria meets it.
 * - `acceptance-criteria-by-person`: every acceptance criterion is satisfied and was last marked met
 *   by a person, not by an agent or an automation. A Work Item without criteria meets it.
 * - `no-pending-approvals`: no approval on the Work Item is pending or has changes requested.
 * - `human-approval`: at least one approval on the Work Item has been approved.
 * - `pull-requests-merged`: no pull request that agents reported is still open, and one was merged
 *   when any was reported. Pull requests closed without merging are left out.
 * - `pull-request-checks`: every reported pull request that is open or merged has successful checks.
 * - `pull-request-reviews`: every reported pull request that is open or merged is approved.
 *
 * The pull request conditions read the states Mukuroji verified through the Workspace's connector
 * (ADR 0103, ADR 0146). A Work Item without reported pull requests meets them.
 */
export type WorkItemCompletionGateConditionId =
  | 'acceptance-criteria'
  | 'acceptance-criteria-by-person'
  | 'no-pending-approvals'
  | 'human-approval'
  | 'pull-requests-merged'
  | 'pull-request-checks'
  | 'pull-request-reviews'

/** Completion Gate conditions in evaluation and display order. */
export const WORK_ITEM_COMPLETION_GATE_CONDITIONS: readonly WorkItemCompletionGateConditionId[] = [
  'acceptance-criteria',
  'acceptance-criteria-by-person',
  'no-pending-approvals',
  'human-approval',
  'pull-requests-merged',
  'pull-request-checks',
  'pull-request-reviews',
]

/** Completion Gate conditions that read the Work Item's reported pull requests. */
const WORK_ITEM_COMPLETION_GATE_PULL_REQUEST_CONDITIONS: readonly WorkItemCompletionGateConditionId[] = [
  'pull-requests-merged',
  'pull-request-checks',
  'pull-request-reviews',
]

/**
 * Team completion Gate: which conditions a Work Item must meet before it is completed.
 *
 * An absent condition means `off`, and an absent policy leaves completion unchanged.
 */
export type WorkItemCompletionGatePolicy = {
  /** Requirement for every acceptance criterion being satisfied. */
  acceptanceCriteria?: WorkItemCompletionGateRequirement
  /** Requirement for every acceptance criterion being marked met by a person. */
  acceptanceCriteriaByPerson?: WorkItemCompletionGateRequirement
  /** Requirement for no pending or changes-requested approval remaining. */
  noPendingApprovals?: WorkItemCompletionGateRequirement
  /** Requirement for at least one approved approval. */
  humanApproval?: WorkItemCompletionGateRequirement
  /** Requirement for every reported pull request being merged. */
  pullRequestsMerged?: WorkItemCompletionGateRequirement
  /** Requirement for successful checks on every reported pull request. */
  pullRequestChecks?: WorkItemCompletionGateRequirement
  /** Requirement for an approved review on every reported pull request. */
  pullRequestReviews?: WorkItemCompletionGateRequirement
}

/**
 * Why a completion Gate condition is not met.
 *
 * - `unmet`: the state was read and does not meet the condition.
 * - `unavailable`: the state needed to evaluate the condition could not be read, so the Gate fails closed.
 */
export type WorkItemCompletionGateFailureReason = 'unmet' | 'unavailable'

/** One completion Gate condition that is not met. */
export type WorkItemCompletionGateUnmetCondition = {
  /** Condition that is not met. */
  condition: WorkItemCompletionGateConditionId
  /** Requirement the Team set for the condition; `off` conditions are never reported. */
  requirement: Exclude<WorkItemCompletionGateRequirement, 'off'>
  /** Whether the condition was evaluated and failed or could not be evaluated. */
  reason: WorkItemCompletionGateFailureReason
  /** Short English explanation suitable for an agent or a log. */
  message: string
}

/**
 * Body returned by the Team Work Item API with `409 WorkItemCompletionGateNotSatisfied`.
 */
export type WorkItemCompletionGateErrorResponse = {
  /** Stable error code. */
  code: 'WorkItemCompletionGateNotSatisfied'
  /** Human-readable summary. */
  message: string
  /** Required conditions that blocked the completion, in display order. */
  unmetConditions: WorkItemCompletionGateUnmetCondition[]
}

/** Longest reason a manager can give when overriding the completion Gate. */
export const WORK_ITEM_COMPLETION_GATE_OVERRIDE_REASON_MAX_LENGTH = 1000

/**
 * Manager override sent with a Team Work Item update that completes the Work Item while a required
 * completion Gate condition is unmet.
 */
export type WorkItemCompletionGateOverrideRequest = {
  /** Why the Work Item is completed without meeting the Gate; required, trimmed, at most 1,000 characters. */
  reason: string
}

/** Manager override recorded on the Work Item update that it allowed. */
export type WorkItemCompletionGateOverrideRecord = {
  /** Reason the manager gave. */
  reason: string
  /** Required conditions that were unmet when the override completed the Work Item. */
  conditions: WorkItemCompletionGateConditionId[]
}

/** Approval counts a completion Gate reads; a subset of the Work Item approval summary. */
export type WorkItemCompletionGateApprovalCounts = {
  /** Approvals waiting for a decision. */
  pendingCount: number
  /** Approvals that have been approved. */
  approvedCount: number
  /** Approvals whose reviewers requested changes. */
  changesRequestedCount: number
}

/** Reported pull requests a completion Gate reads; a subset of the Work Item artifact statuses. */
export type WorkItemCompletionGatePullRequests = {
  /** One verification per reported pull request URL. */
  items: readonly AgentRunArtifactStatus[]
  /**
   * Whether a reported pull request may be missing from `items`: older reports were not scanned, or
   * more pull requests were reported than one read verifies.
   */
  incomplete: boolean
  /**
   * Reported pull request URLs that name no pull request Mukuroji can read, such as one on another
   * host. They are not in `items` and leave every pull request condition unavailable.
   */
  unrecognizedCount: number
}

/**
 * Reads the reported pull requests a completion Gate judges from an artifact status response. A
 * verified status that went stale without being read again, as the display keeps it through a short
 * provider outage, may be out of date, so it counts as unverified (ADR 0146).
 *
 * @param response - Artifact statuses of the Work Item.
 * @param now - Time of the read.
 * @param options - Judging options.
 * @param options.finalStatusesExpire - Counts a stale merged, passing, and approved pull request as
 * unverified too. The server's Gate reads those again, so one it could not read again, such as after
 * the Workspace's last connector was removed, is not judged on an old result.
 * @returns The pull requests to judge.
 */
export function readWorkItemCompletionGatePullRequests(
  response: Pick<WorkItemArtifactStatusesResponse, 'items' | 'incomplete' | 'unrecognizedCount'>,
  now: Date,
  options: { finalStatusesExpire?: boolean } = {},
): WorkItemCompletionGatePullRequests {
  /**
   * Checks whether a verified status is too old to judge.
   *
   * @param item - Verified status.
   * @returns True when the status counts as unverified.
   */
  const expired = (item: AgentRunArtifactStatus): boolean => options.finalStatusesExpire === true
    ? now.getTime() - Date.parse(item.checkedAt) >= AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS
    : isStaleAgentRunArtifactStatus(item, now)
  return {
    items: response.items.map((item) => item.verification === 'verified' && expired(item)
      ? {
          url: item.url,
          provider: item.provider,
          repository: item.repository,
          number: item.number,
          verification: 'unverified' as const,
          unverifiedReason: 'unavailable' as const,
          checkedAt: item.checkedAt,
        }
      : item),
    incomplete: response.incomplete === true,
    unrecognizedCount: response.unrecognizedCount ?? 0,
  }
}

/**
 * Finds when the next verified status that {@link readWorkItemCompletionGatePullRequests} still
 * judges goes stale, so a display that keeps the same response can judge it again at that time.
 *
 * @param response - Artifact statuses of the Work Item.
 * @param now - Time of the read.
 * @param options - Judging options, as passed to {@link readWorkItemCompletionGatePullRequests}.
 * @param options.finalStatusesExpire - Counts merged, passing, and approved pull requests too.
 * @returns Epoch milliseconds of the earliest expiry after `now`, or `undefined` when no status expires.
 */
export function nextWorkItemCompletionGatePullRequestsExpiry(
  response: Pick<WorkItemArtifactStatusesResponse, 'items'>,
  now: Date,
  options: { finalStatusesExpire?: boolean } = {},
): number | undefined {
  let next: number | undefined
  for (const item of response.items) {
    if (item.verification !== 'verified') continue
    if (options.finalStatusesExpire !== true && isFinalAgentRunArtifactStatus(item)) continue
    const expiresAt = Date.parse(item.checkedAt) + AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS
    if (Number.isNaN(expiresAt) || expiresAt <= now.getTime()) continue
    if (next === undefined || expiresAt < next) next = expiresAt
  }
  return next
}

/** State a completion Gate is evaluated against. */
export type WorkItemCompletionGateState = {
  /** Acceptance criteria the Work Item will hold after the change. */
  acceptanceCriteria: readonly WorkItemAcceptanceCriterion[]
  /** Approval counts for the Work Item, or `undefined` when they could not be read. */
  approvalSummary: WorkItemCompletionGateApprovalCounts | undefined
  /**
   * Reported pull requests of the Work Item, or absent when they could not be read; pull request
   * conditions then fail closed.
   */
  pullRequests?: WorkItemCompletionGatePullRequests
}

/** Maps each condition to the policy property that sets its requirement. */
const WORK_ITEM_COMPLETION_GATE_POLICY_KEYS: Readonly<
  Record<WorkItemCompletionGateConditionId, keyof WorkItemCompletionGatePolicy>
> = {
  'acceptance-criteria': 'acceptanceCriteria',
  'acceptance-criteria-by-person': 'acceptanceCriteriaByPerson',
  'no-pending-approvals': 'noPendingApprovals',
  'human-approval': 'humanApproval',
  'pull-requests-merged': 'pullRequestsMerged',
  'pull-request-checks': 'pullRequestChecks',
  'pull-request-reviews': 'pullRequestReviews',
}

/**
 * Returns the policy property that sets one condition's requirement.
 *
 * @param condition - Condition to look up.
 * @returns The property of {@link WorkItemCompletionGatePolicy} for the condition.
 */
export function getWorkItemCompletionGatePolicyKey(
  condition: WorkItemCompletionGateConditionId,
): keyof WorkItemCompletionGatePolicy {
  return WORK_ITEM_COMPLETION_GATE_POLICY_KEYS[condition]
}

/**
 * Returns whether a value names a property of {@link WorkItemCompletionGatePolicy}.
 *
 * @param value - Candidate property name.
 * @returns Whether it sets one condition's requirement.
 */
export function isWorkItemCompletionGatePolicyKey(value: string): value is keyof WorkItemCompletionGatePolicy {
  return Object.values(WORK_ITEM_COMPLETION_GATE_POLICY_KEYS).some((key) => key === value)
}

/**
 * Returns whether a value is a supported completion Gate requirement.
 *
 * @param value - Candidate value.
 * @returns Whether it names one of {@link WORK_ITEM_COMPLETION_GATE_REQUIREMENTS}.
 */
export function isWorkItemCompletionGateRequirement(
  value: unknown,
): value is WorkItemCompletionGateRequirement {
  return value === 'off' || value === 'warn' || value === 'required'
}

/**
 * Reads the requirement a policy sets for one condition.
 *
 * @param policy - Team completion Gate, if any.
 * @param condition - Condition to look up.
 * @returns The requirement, `off` when the policy or the condition is absent.
 */
export function getWorkItemCompletionGateRequirement(
  policy: WorkItemCompletionGatePolicy | undefined,
  condition: WorkItemCompletionGateConditionId,
): WorkItemCompletionGateRequirement {
  return policy?.[WORK_ITEM_COMPLETION_GATE_POLICY_KEYS[condition]] ?? 'off'
}

/**
 * Tells whether a policy evaluates at least one condition, so a caller can skip reading state otherwise.
 *
 * @param policy - Team completion Gate, if any.
 * @returns Whether any condition is `warn` or `required`.
 */
export function hasWorkItemCompletionGateConditions(
  policy: WorkItemCompletionGatePolicy | undefined,
): boolean {
  return WORK_ITEM_COMPLETION_GATE_CONDITIONS.some((condition) =>
    getWorkItemCompletionGateRequirement(policy, condition) !== 'off')
}

/**
 * Tells whether a policy evaluates a condition that needs the Work Item's approval counts.
 *
 * @param policy - Team completion Gate, if any.
 * @returns Whether `no-pending-approvals` or `human-approval` is `warn` or `required`.
 */
export function needsWorkItemCompletionGateApprovals(
  policy: WorkItemCompletionGatePolicy | undefined,
): boolean {
  return getWorkItemCompletionGateRequirement(policy, 'no-pending-approvals') !== 'off' ||
    getWorkItemCompletionGateRequirement(policy, 'human-approval') !== 'off'
}

/**
 * Tells whether a policy evaluates a condition that needs the Work Item's reported pull requests.
 *
 * @param policy - Team completion Gate, if any.
 * @returns Whether a pull request condition is `warn` or `required`.
 */
export function needsWorkItemCompletionGatePullRequests(
  policy: WorkItemCompletionGatePolicy | undefined,
): boolean {
  return WORK_ITEM_COMPLETION_GATE_PULL_REQUEST_CONDITIONS.some((condition) =>
    getWorkItemCompletionGateRequirement(policy, condition) !== 'off')
}

/**
 * Evaluates a completion Gate against a Work Item's state.
 *
 * @param policy - Team completion Gate, if any.
 * @param state - Acceptance criteria and approval counts after the change.
 * @returns Every `warn` or `required` condition that is not met, in display order.
 */
export function evaluateWorkItemCompletionGate(
  policy: WorkItemCompletionGatePolicy | undefined,
  state: WorkItemCompletionGateState,
): WorkItemCompletionGateUnmetCondition[] {
  const unmet: WorkItemCompletionGateUnmetCondition[] = []
  for (const condition of WORK_ITEM_COMPLETION_GATE_CONDITIONS) {
    const requirement = getWorkItemCompletionGateRequirement(policy, condition)
    if (requirement === 'off') continue
    const failure = evaluateWorkItemCompletionGateCondition(condition, state)
    if (failure) unmet.push({ condition, requirement, ...failure })
  }
  return unmet
}

/**
 * State of one completion Gate condition the Team evaluates.
 *
 * - `met`: the condition holds.
 * - `unmet`: the state was read and does not meet the condition.
 * - `unavailable`: the state could not be read, so the condition counts as unmet.
 */
export type WorkItemCompletionGateConditionState = 'met' | WorkItemCompletionGateFailureReason

/** One `warn` or `required` completion Gate condition with whether the Work Item meets it. */
export type WorkItemCompletionGateConditionStatus = {
  /** Condition the Team evaluates. */
  condition: WorkItemCompletionGateConditionId
  /** Requirement the Team set for the condition. */
  requirement: Exclude<WorkItemCompletionGateRequirement, 'off'>
  /** Whether the Work Item meets the condition. */
  state: WorkItemCompletionGateConditionState
  /** Short English explanation of an unmet or unavailable condition; absent when it is met. */
  message?: string
}

/**
 * Lists every condition a completion Gate evaluates with whether the Work Item meets it, for a
 * checklist that shows met conditions as well as unmet ones.
 *
 * @param policy - Team completion Gate, if any.
 * @param state - Acceptance criteria and approval counts of the Work Item.
 * @returns Every `warn` or `required` condition in display order; empty when the Gate is off.
 */
export function describeWorkItemCompletionGate(
  policy: WorkItemCompletionGatePolicy | undefined,
  state: WorkItemCompletionGateState,
): WorkItemCompletionGateConditionStatus[] {
  const statuses: WorkItemCompletionGateConditionStatus[] = []
  for (const condition of WORK_ITEM_COMPLETION_GATE_CONDITIONS) {
    const requirement = getWorkItemCompletionGateRequirement(policy, condition)
    if (requirement === 'off') continue
    const failure = evaluateWorkItemCompletionGateCondition(condition, state)
    statuses.push(failure
      ? { condition, requirement, state: failure.reason, message: failure.message }
      : { condition, requirement, state: 'met' })
  }
  return statuses
}

/**
 * Evaluates one completion Gate condition.
 *
 * @param condition - Condition to evaluate.
 * @param state - Acceptance criteria and approval counts after the change.
 * @returns The failure reason and message, or `undefined` when the condition is met.
 */
function evaluateWorkItemCompletionGateCondition(
  condition: WorkItemCompletionGateConditionId,
  state: WorkItemCompletionGateState,
): Pick<WorkItemCompletionGateUnmetCondition, 'reason' | 'message'> | undefined {
  if (condition === 'acceptance-criteria') {
    const open = state.acceptanceCriteria.filter((criterion) => !criterion.satisfied).length
    return open === 0
      ? undefined
      : { reason: 'unmet', message: `${open} of ${state.acceptanceCriteria.length} acceptance criteria are not satisfied.` }
  }
  if (condition === 'acceptance-criteria-by-person') {
    const unconfirmed = state.acceptanceCriteria
      .filter((criterion) => !criterion.satisfied || criterion.satisfiedBy !== 'person').length
    return unconfirmed === 0
      ? undefined
      : { reason: 'unmet', message: `${unconfirmed} of ${state.acceptanceCriteria.length} acceptance criteria are not marked met by a person.` }
  }
  if (WORK_ITEM_COMPLETION_GATE_PULL_REQUEST_CONDITIONS.includes(condition)) {
    return evaluateWorkItemCompletionGatePullRequestCondition(condition, state.pullRequests)
  }
  const summary = state.approvalSummary
  if (!summary) {
    return { reason: 'unavailable', message: 'Approvals could not be read, so the Gate fails closed.' }
  }
  if (condition === 'no-pending-approvals') {
    const open = summary.pendingCount + summary.changesRequestedCount
    return open === 0
      ? undefined
      : { reason: 'unmet', message: `${open} approval(s) are pending or have changes requested.` }
  }
  return summary.approvedCount > 0
    ? undefined
    : { reason: 'unmet', message: 'No approval has been approved.' }
}

/**
 * Evaluates one pull request condition. Any pull request Mukuroji could not verify, or reports that
 * were not all scanned, leave the condition `unavailable`, so the Gate fails closed.
 *
 * @param condition - Pull request condition to evaluate.
 * @param pullRequests - Reported pull requests, or `undefined` when they could not be read.
 * @returns The failure reason and message, or `undefined` when the condition is met.
 */
function evaluateWorkItemCompletionGatePullRequestCondition(
  condition: WorkItemCompletionGateConditionId,
  pullRequests: WorkItemCompletionGatePullRequests | undefined,
): Pick<WorkItemCompletionGateUnmetCondition, 'reason' | 'message'> | undefined {
  if (!pullRequests) {
    return { reason: 'unavailable', message: 'Reported pull requests could not be read, so the Gate fails closed.' }
  }
  if (pullRequests.incomplete) {
    return { reason: 'unavailable', message: 'Not every report was read, so a reported pull request may be missing.' }
  }
  const unverified = pullRequests.unrecognizedCount +
    pullRequests.items.filter((item) => item.verification !== 'verified' || !item.pullRequest).length
  if (unverified > 0) {
    return { reason: 'unavailable', message: `${unverified} reported pull request(s) could not be verified.` }
  }
  // Every item is verified here; one closed without merging was abandoned and is left out.
  const live = pullRequests.items.flatMap((item) =>
    item.pullRequest && item.pullRequest.state !== 'closed' ? [item.pullRequest] : [])
  if (condition === 'pull-requests-merged') {
    const open = live.filter((pullRequest) => pullRequest.state === 'open').length
    if (open > 0) return { reason: 'unmet', message: `${open} reported pull request(s) are not merged.` }
    return pullRequests.items.length > 0 && live.length === 0
      ? { reason: 'unmet', message: 'Every reported pull request was closed without merging.' }
      : undefined
  }
  if (condition === 'pull-request-checks') {
    const failing = live.filter((pullRequest) => pullRequest.checks !== 'success').length
    return failing === 0
      ? undefined
      : { reason: 'unmet', message: `${failing} of ${live.length} reported pull request(s) do not have successful checks.` }
  }
  const unapproved = live.filter((pullRequest) => pullRequest.review !== 'approved').length
  return unapproved === 0
    ? undefined
    : { reason: 'unmet', message: `${unapproved} of ${live.length} reported pull request(s) are not approved.` }
}
