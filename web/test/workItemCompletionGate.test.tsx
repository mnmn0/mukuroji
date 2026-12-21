import { expect, test } from 'bun:test'
import { AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS, type WorkItemArtifactStatusesResponse } from '@mukuroji/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { TeamIssuesApiError } from '../src/issues/api/errors'
import { describeWorkflowRuleRejection } from '../src/issues/model/workflowRuleErrors'
import { createTranslator } from '../src/shared/i18n/i18n'
import { workspaceWorkItemConfigurationFixture } from '../src/work-items/fixtures'
import { readCompletionGateOverrideSubmission } from '../src/work-items/model/completionGateOverride'
import { CompletionGateConfigurationSection } from '../src/work-items/ui/CompletionGateConfigurationSection'
import { WorkItemCompletionGateChecklist, WorkItemCompletionGateStatus } from '../src/work-items/ui/WorkItemCompletionGateStatus'

test('shows nothing when the Team evaluates no completion Gate condition', () => {
  expect(renderToStaticMarkup(
    <WorkItemCompletionGateStatus
      acceptanceCriteria={[{ id: 'a', text: 'Open', satisfied: false }]}
      approvalSummary={undefined}
      locale="en"
      policy={{ acceptanceCriteria: 'off' }}
    />,
  )).toBe('')
})

test('lists met and unmet conditions with their requirement', () => {
  const markup = renderToStaticMarkup(
    <WorkItemCompletionGateStatus
      acceptanceCriteria={[{ id: 'a', text: 'Done', satisfied: true }]}
      approvalSummary={undefined}
      locale="en"
      policy={{ acceptanceCriteria: 'required', humanApproval: 'warn' }}
    />,
  )

  expect(markup).toContain('1 of 2 met')
  expect(markup).toContain('data-state="met"')
  // No approval summary means the Work Item has no approvals, so the approval condition is unmet.
  expect(markup).toContain('data-state="unmet"')
  expect(markup).toContain('At least one approval is approved')
  expect(markup).toContain('Warn · Not met')
})

test('counts approvals from the Work Item summary', () => {
  const markup = renderToStaticMarkup(
    <WorkItemCompletionGateStatus
      acceptanceCriteria={[]}
      approvalSummary={{ pendingCount: 1, overdueCount: 0, approvedCount: 1, changesRequestedCount: 0 }}
      locale="en"
      policy={{ noPendingApprovals: 'required', humanApproval: 'required' }}
    />,
  )

  expect(markup).toContain('1 of 2 met')
  expect(markup).toContain('Required · Not met')
})

test('shows each saved Gate requirement in the configuration section', () => {
  const markup = renderToStaticMarkup(
    <CompletionGateConfigurationSection
      configuration={{ ...workspaceWorkItemConfigurationFixture, completionGate: { humanApproval: 'required' } }}
      locale="en"
      onChange={() => {}}
    />,
  )

  expect(markup).toContain('Completion Gate')
  expect(markup.match(/<option value="required" selected="">/g)?.length).toBe(1)
  expect(markup.match(/<option value="off" selected="">/g)?.length).toBe(5)
  expect(markup).toContain('Every reported pull request is merged')
})

test('shows pull request conditions as unavailable until the reported pull requests are read', () => {
  const markup = renderToStaticMarkup(
    <WorkItemCompletionGateStatus
      acceptanceCriteria={[]}
      approvalSummary={undefined}
      locale="en"
      policy={{ pullRequestsMerged: 'required', pullRequestChecks: 'warn' }}
      pullRequestSource={{ accessToken: undefined, teamId: 'team', workItemId: 'item' }}
    />,
  )

  expect(markup).toContain('Every reported pull request is merged')
  expect(markup).toContain('Every reported pull request has passing checks')
  expect(markup.match(/data-state="unavailable"/g)?.length).toBe(2)
})

test('offers a manager the override reason only while a required condition is unmet', () => {
  const blocked = renderToStaticMarkup(
    <WorkItemCompletionGateStatus
      acceptanceCriteria={[{ id: 'a', text: 'Open', satisfied: false }]}
      approvalSummary={undefined}
      locale="en"
      overrideFormId="editor"
      policy={{ acceptanceCriteria: 'required' }}
    />,
  )
  expect(blocked).toContain('name="completionGateOverrideReason"')
  expect(blocked).toContain('form="editor"')
  expect(blocked).toContain('maxLength="1000"')

  const warnOnly = renderToStaticMarkup(
    <WorkItemCompletionGateStatus
      acceptanceCriteria={[{ id: 'a', text: 'Open', satisfied: false }]}
      approvalSummary={undefined}
      locale="en"
      overrideFormId="editor"
      policy={{ acceptanceCriteria: 'warn' }}
    />,
  )
  expect(warnOnly).not.toContain('completionGateOverrideReason')

  const member = renderToStaticMarkup(
    <WorkItemCompletionGateStatus
      acceptanceCriteria={[{ id: 'a', text: 'Open', satisfied: false }]}
      approvalSummary={undefined}
      locale="en"
      policy={{ acceptanceCriteria: 'required' }}
    />,
  )
  expect(member).not.toContain('completionGateOverrideReason')
})

/**
 * Builds artifact statuses with one merged pull request whose checks passed and review was approved.
 *
 * @param ageMs - How long ago the status was read.
 * @returns The artifact statuses response.
 */
function mergedPullRequestStatuses(ageMs: number): WorkItemArtifactStatusesResponse {
  return {
    teamId: 'team',
    workItemId: 'item',
    items: [{
      url: 'https://github.com/org/repo/pull/7',
      provider: 'github',
      repository: 'org/repo',
      number: 7,
      verification: 'verified',
      checkedAt: new Date(Date.now() - ageMs).toISOString(),
      pullRequest: { state: 'merged', draft: false, headSha: 'a'.repeat(40), checks: 'success', review: 'approved' },
    }],
  }
}

test('offers the override once a merged pull request status is stale, as the server reads it again', () => {
  /**
   * Renders the checklist for a manager with a merged pull request read some time ago.
   *
   * @param ageMs - How long ago the status was read.
   * @returns The rendered markup.
   */
  const render = (ageMs: number) => renderToStaticMarkup(
    <WorkItemCompletionGateChecklist
      acceptanceCriteria={[]}
      approvalSummary={undefined}
      locale="en"
      overrideFormId="editor"
      policy={{ pullRequestsMerged: 'required' }}
      pullRequestRead={{ response: mergedPullRequestStatuses(ageMs), failed: false }}
    />,
  )

  const fresh = render(0)
  expect(fresh).toContain('data-state="met"')
  expect(fresh).not.toContain('completionGateOverrideReason')

  const stale = render(AGENT_RUN_ARTIFACT_STATUS_STALE_AFTER_MS + 1000)
  expect(stale).toContain('data-state="met"')
  expect(stale).toContain('name="completionGateOverrideReason"')
})

test('reads a typed override reason from the editor form', () => {
  const formData = new FormData()
  expect(readCompletionGateOverrideSubmission(formData)).toBeUndefined()
  formData.set('completionGateOverrideReason', '   ')
  expect(readCompletionGateOverrideSubmission(formData)).toBeUndefined()
  formData.set('completionGateOverrideReason', '  Accepted in review  ')
  expect(readCompletionGateOverrideSubmission(formData)).toEqual({ reason: 'Accepted in review' })
})

test('explains a completion Gate rejection', () => {
  const t = createTranslator('en')
  const error = new TeamIssuesApiError(409, 'Gate', 'WorkItemCompletionGateNotSatisfied')
  expect(describeWorkflowRuleRejection(error, t)).toContain('completion Gate is not met')
  expect(describeWorkflowRuleRejection(new Error('wrapped', { cause: error }), t)).toContain('completion Gate is not met')
  expect(describeWorkflowRuleRejection(new TeamIssuesApiError(409, 'Other', 'WorkItemRevisionConflict'), t)).toBeUndefined()
})
