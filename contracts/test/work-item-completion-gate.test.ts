import { expect, test } from 'bun:test'
import { AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS } from '../src/agent-run-artifact-statuses'
import {
  readWorkItemCompletionGatePullRequests,
  describeWorkItemCompletionGate,
  evaluateWorkItemCompletionGate,
  hasWorkItemCompletionGateConditions,
  needsWorkItemCompletionGateApprovals,
  needsWorkItemCompletionGatePullRequests,
  nextWorkItemCompletionGatePullRequestsExpiry,
} from '../src/work-item-completion-gate'

const noApprovals = { pendingCount: 0, approvedCount: 0, changesRequestedCount: 0 }

test('evaluates nothing when the policy is absent or every condition is off', () => {
  expect(hasWorkItemCompletionGateConditions(undefined)).toBe(false)
  expect(hasWorkItemCompletionGateConditions({ acceptanceCriteria: 'off' })).toBe(false)
  expect(evaluateWorkItemCompletionGate(undefined, {
    acceptanceCriteria: [{ id: 'a', text: 'Open', satisfied: false }],
    approvalSummary: undefined,
  })).toEqual([])
})

test('reads approvals only for approval conditions', () => {
  expect(needsWorkItemCompletionGateApprovals({ acceptanceCriteria: 'required' })).toBe(false)
  expect(needsWorkItemCompletionGateApprovals({ noPendingApprovals: 'warn' })).toBe(true)
  expect(needsWorkItemCompletionGateApprovals({ humanApproval: 'required' })).toBe(true)
})

test('treats a Work Item without acceptance criteria as meeting the criteria condition', () => {
  expect(evaluateWorkItemCompletionGate({ acceptanceCriteria: 'required' }, {
    acceptanceCriteria: [],
    approvalSummary: undefined,
  })).toEqual([])
})

test('reports unmet conditions in display order with their requirement', () => {
  expect(evaluateWorkItemCompletionGate(
    { humanApproval: 'required', noPendingApprovals: 'warn', acceptanceCriteria: 'required' },
    {
      acceptanceCriteria: [{ id: 'a', text: 'Open', satisfied: false }, { id: 'b', text: 'Done', satisfied: true }],
      approvalSummary: { ...noApprovals, changesRequestedCount: 1 },
    },
  )).toEqual([
    { condition: 'acceptance-criteria', requirement: 'required', reason: 'unmet', message: '1 of 2 acceptance criteria are not satisfied.' },
    { condition: 'no-pending-approvals', requirement: 'warn', reason: 'unmet', message: '1 approval(s) are pending or have changes requested.' },
    { condition: 'human-approval', requirement: 'required', reason: 'unmet', message: 'No approval has been approved.' },
  ])
})

test('fails approval conditions closed when approvals are unavailable', () => {
  expect(evaluateWorkItemCompletionGate({ noPendingApprovals: 'required', humanApproval: 'required' }, {
    acceptanceCriteria: [],
    approvalSummary: undefined,
  }).map(({ condition, reason }) => ({ condition, reason }))).toEqual([
    { condition: 'no-pending-approvals', reason: 'unavailable' },
    { condition: 'human-approval', reason: 'unavailable' },
  ])
  expect(evaluateWorkItemCompletionGate({ noPendingApprovals: 'required', humanApproval: 'required' }, {
    acceptanceCriteria: [],
    approvalSummary: { ...noApprovals, approvedCount: 1 },
  })).toEqual([])
})

test('describes met, unmet, and unavailable conditions for a checklist', () => {
  expect(describeWorkItemCompletionGate(undefined, { acceptanceCriteria: [], approvalSummary: undefined })).toEqual([])
  expect(describeWorkItemCompletionGate(
    { acceptanceCriteria: 'required', noPendingApprovals: 'off', humanApproval: 'warn' },
    { acceptanceCriteria: [{ id: 'a', text: 'Done', satisfied: true }], approvalSummary: undefined },
  )).toEqual([
    { condition: 'acceptance-criteria', requirement: 'required', state: 'met' },
    {
      condition: 'human-approval',
      requirement: 'warn',
      state: 'unavailable',
      message: 'Approvals could not be read, so the Gate fails closed.',
    },
  ])
})

/**
 * Builds one reported pull request status for the pull request conditions.
 *
 * @param pullRequest - Provider state overrides; `undefined` makes the status unverified.
 * @param number - Pull request number.
 * @returns A verified status, or an unverified one when `pullRequest` is `undefined`.
 */
function reportedPullRequest(
  pullRequest: Partial<{ state: 'open' | 'closed' | 'merged'; checks: 'success' | 'failure' | 'pending' | 'none'; review: 'approved' | 'changes-requested' | 'none' }> | undefined,
  number = 1,
) {
  const base = {
    url: `https://github.com/org/repo/pull/${number}`,
    provider: 'github',
    repository: 'org/repo',
    number,
    checkedAt: '2026-12-15T00:00:00.000Z',
  } as const
  if (pullRequest === undefined) return { ...base, verification: 'unverified', unverifiedReason: 'no-connector' } as const
  return {
    ...base,
    verification: 'verified',
    pullRequest: { state: 'merged', draft: false, headSha: 'a'.repeat(40), checks: 'success', review: 'approved', ...pullRequest },
  } as const
}

const pullRequestPolicy = { pullRequestsMerged: 'required', pullRequestChecks: 'required', pullRequestReviews: 'required' } as const

test('reads pull requests only for pull request conditions', () => {
  expect(needsWorkItemCompletionGatePullRequests({ humanApproval: 'required' })).toBe(false)
  expect(needsWorkItemCompletionGatePullRequests({ pullRequestChecks: 'warn' })).toBe(true)
})

test('meets the pull request conditions when every reported pull request is merged, green, and approved', () => {
  expect(evaluateWorkItemCompletionGate(pullRequestPolicy, {
    acceptanceCriteria: [],
    approvalSummary: undefined,
    pullRequests: { items: [reportedPullRequest({}), reportedPullRequest({ state: 'closed', checks: 'failure' }, 2)], incomplete: false, unrecognizedCount: 0 },
  })).toEqual([])
  expect(evaluateWorkItemCompletionGate(pullRequestPolicy, {
    acceptanceCriteria: [],
    approvalSummary: undefined,
    pullRequests: { items: [], incomplete: false, unrecognizedCount: 0 },
  })).toEqual([])
})

test('reports open, failing, and unapproved pull requests as unmet', () => {
  expect(evaluateWorkItemCompletionGate(pullRequestPolicy, {
    acceptanceCriteria: [],
    approvalSummary: undefined,
    pullRequests: {
      items: [reportedPullRequest({ state: 'open', checks: 'pending', review: 'none' }), reportedPullRequest({ checks: 'failure' }, 2)],
      incomplete: false,
      unrecognizedCount: 0,
    },
  })).toEqual([
    { condition: 'pull-requests-merged', requirement: 'required', reason: 'unmet', message: '1 reported pull request(s) are not merged.' },
    { condition: 'pull-request-checks', requirement: 'required', reason: 'unmet', message: '2 of 2 reported pull request(s) do not have successful checks.' },
    { condition: 'pull-request-reviews', requirement: 'required', reason: 'unmet', message: '1 of 2 reported pull request(s) are not approved.' },
  ])
  expect(evaluateWorkItemCompletionGate({ pullRequestsMerged: 'required' }, {
    acceptanceCriteria: [],
    approvalSummary: undefined,
    pullRequests: { items: [reportedPullRequest({ state: 'closed' })], incomplete: false, unrecognizedCount: 0 },
  }).map(({ reason, message }) => ({ reason, message }))).toEqual([
    { reason: 'unmet', message: 'Every reported pull request was closed without merging.' },
  ])
})

test('fails pull request conditions closed when a pull request cannot be verified or read', () => {
  /**
   * Evaluates a Gate that requires merged pull requests.
   *
   * @param pullRequests - Reported pull requests, or `undefined` when they could not be read.
   * @returns The reason of each evaluated condition.
   */
  const unavailable = (pullRequests: Parameters<typeof evaluateWorkItemCompletionGate>[1]['pullRequests']) =>
    evaluateWorkItemCompletionGate({ pullRequestsMerged: 'required' }, { acceptanceCriteria: [], approvalSummary: undefined, ...(pullRequests ? { pullRequests } : {}) })
      .map(({ reason }) => reason)
  expect(unavailable(undefined)).toEqual(['unavailable'])
  expect(unavailable({ items: [reportedPullRequest({})], incomplete: true, unrecognizedCount: 0 })).toEqual(['unavailable'])
  expect(unavailable({ items: [reportedPullRequest({}), reportedPullRequest(undefined, 2)], incomplete: false, unrecognizedCount: 0 })).toEqual(['unavailable'])
  expect(unavailable({ items: [], incomplete: false, unrecognizedCount: 1 })).toEqual(['unavailable'])
})

test('requires every acceptance criterion to be marked met by a person for the by-person condition', () => {
  /**
   * Evaluates a Gate that requires the by-person condition for the given acceptance criteria.
   *
   * @param acceptanceCriteria - Criteria the Work Item holds.
   * @returns The conditions the Gate reports as not satisfied.
   */
  const evaluate = (acceptanceCriteria: Parameters<typeof evaluateWorkItemCompletionGate>[1]['acceptanceCriteria']) =>
    evaluateWorkItemCompletionGate({ acceptanceCriteriaByPerson: 'required' }, { acceptanceCriteria, approvalSummary: undefined })
  expect(evaluate([])).toEqual([])
  expect(evaluate([{ id: 'a', text: 'Done', satisfied: true, satisfiedBy: 'person' }])).toEqual([])
  expect(evaluate([
    { id: 'a', text: 'Done', satisfied: true, satisfiedBy: 'person' },
    { id: 'b', text: 'Agent says done', satisfied: true, satisfiedBy: 'agent' },
    { id: 'c', text: 'Open', satisfied: false },
  ])).toEqual([{
    condition: 'acceptance-criteria-by-person',
    requirement: 'required',
    reason: 'unmet',
    message: '2 of 3 acceptance criteria are not marked met by a person.',
  }])
})

test('does not judge a pull request status that went stale without being read again', () => {
  const checkedAt = Date.parse('2026-12-15T00:00:00.000Z')
  const open = reportedPullRequest({ state: 'open' })
  const merged = reportedPullRequest({}, 2)
  const mergedFailing = reportedPullRequest({ checks: 'failure' }, 3)
  const stale = readWorkItemCompletionGatePullRequests(
    { items: [open, merged, mergedFailing], unrecognizedCount: 1 }, new Date(checkedAt + AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS),
  )
  expect(stale.items.map((item) => item.verification)).toEqual(['unverified', 'verified', 'unverified'])
  expect(stale).toMatchObject({ incomplete: false, unrecognizedCount: 1 })
  const fresh = readWorkItemCompletionGatePullRequests({ items: [open], incomplete: true }, new Date(checkedAt + 1_000))
  expect(fresh).toEqual({ items: [open], incomplete: true, unrecognizedCount: 0 })
  // The server's Gate reads final statuses again, so one it could not read again expires too.
  const gate = readWorkItemCompletionGatePullRequests(
    { items: [merged] }, new Date(checkedAt + AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS), { finalStatusesExpire: true },
  )
  expect(gate.items.map((item) => item.verification)).toEqual(['unverified'])
})

test('finds when the next judged pull request status goes stale', () => {
  const checkedAt = Date.parse('2026-12-15T00:00:00.000Z')
  const expiry = checkedAt + AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS
  const items = [reportedPullRequest({ state: 'open' }), reportedPullRequest({}, 2), reportedPullRequest(undefined, 3)]
  expect(nextWorkItemCompletionGatePullRequestsExpiry({ items }, new Date(checkedAt + 1_000))).toBe(expiry)
  // A final status never goes stale, and an expired or unverified one has nothing left to wait for.
  expect(nextWorkItemCompletionGatePullRequestsExpiry({ items }, new Date(expiry))).toBeUndefined()
  expect(nextWorkItemCompletionGatePullRequestsExpiry({ items: items.slice(1) }, new Date(checkedAt))).toBeUndefined()
  // The server's Gate lets final statuses expire too.
  expect(nextWorkItemCompletionGatePullRequestsExpiry({ items: items.slice(1) }, new Date(checkedAt), { finalStatusesExpire: true })).toBe(expiry)
})
