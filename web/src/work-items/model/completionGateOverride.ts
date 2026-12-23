import type { WorkItemCompletionGateConditionId, WorkItemCompletionGateOverrideRequest } from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'

/** Name of the editor form field that carries a manager's completion Gate override reason. */
export const COMPLETION_GATE_OVERRIDE_REASON_FORM_FIELD = 'completionGateOverrideReason'

/**
 * Reads the completion Gate override a manager typed into the editor form.
 *
 * @param formData - Submitted editor form.
 * @returns The override to send with the update, or undefined when no reason was typed.
 */
export function readCompletionGateOverrideSubmission(
  formData: FormData,
): WorkItemCompletionGateOverrideRequest | undefined {
  const value = formData.get(COMPLETION_GATE_OVERRIDE_REASON_FORM_FIELD)
  const reason = typeof value === 'string' ? value.trim() : ''
  return reason.length > 0 ? { reason } : undefined
}

/** Label of each completion Gate condition, shared by the Team settings and the Work Item checklist. */
export const COMPLETION_GATE_CONDITION_LABEL_KEYS = {
  'acceptance-criteria': 'workItems.configuration.completionGate.condition.acceptance-criteria',
  'acceptance-criteria-by-person': 'workItems.configuration.completionGate.condition.acceptance-criteria-by-person',
  'no-pending-approvals': 'workItems.configuration.completionGate.condition.no-pending-approvals',
  'human-approval': 'workItems.configuration.completionGate.condition.human-approval',
  'pull-requests-merged': 'workItems.configuration.completionGate.condition.pull-requests-merged',
  'pull-request-checks': 'workItems.configuration.completionGate.condition.pull-request-checks',
  'pull-request-reviews': 'workItems.configuration.completionGate.condition.pull-request-reviews',
} as const satisfies Record<WorkItemCompletionGateConditionId, MessageKey>
