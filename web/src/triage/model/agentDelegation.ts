import type {
  AgentSettings,
  CustomFieldValue,
  WorkflowStatusDefinition,
  WorkItemConfiguration,
} from '@mukuroji/contracts'
import { resolveAgentReadyTransition } from '../../work-items/model/agentReadyTransition'
import { resolveWorkItemTypeWorkflow } from '../../work-items/model/workItemDisplay'

/** Why a Work Item created from a request cannot go to an agent as it would be created. */
export type TriageAgentBlockReason =
  /** The Team's Agent settings stop agents from starting runs. */
  | 'notAcceptingRuns'
  /** The Team requires acceptance criteria and the draft has none. */
  | 'noAcceptanceCriteria'
  /** The type's initial status is not a backlog or unstarted status. */
  | 'initialStatusNotCandidate'
  /** No workflow transition leads from the initial status to a Ready status. */
  | 'noTransition'

/** Whether the Work Item a 起票 form would create can go to the assignee's agent. */
export type TriageAgentDelegation =
  | {
    /** `get_next_task` offers the new Work Item as soon as it exists. */
    kind: 'ready'
    /** Status the Work Item starts in. */
    initialStatus: WorkflowStatusDefinition
  }
  | {
    /** One status change after creation makes the Work Item a candidate. */
    kind: 'afterMove'
    /** Status the Work Item starts in. */
    initialStatus: WorkflowStatusDefinition
    /** First Ready status the workflow allows from the initial status. */
    readyStatus: WorkflowStatusDefinition
  }
  | {
    /** The Work Item cannot go to an agent without a change to the draft or the Team settings. */
    kind: 'blocked'
    /** Status the Work Item starts in, when the workflow defines it. */
    initialStatus?: WorkflowStatusDefinition
    /** Reasons in display order. */
    reasons: TriageAgentBlockReason[]
  }

/** Inputs for {@link resolveTriageAgentDelegation}. */
export type TriageAgentDelegationInput = {
  /** Team Agent settings. */
  settings: Pick<AgentSettings, 'acceptNewRuns' | 'readyStatusIds' | 'requireAcceptanceCriteria' | 'acceptanceCriteriaFieldId'>
  /** Team Work Item configuration. */
  configuration: WorkItemConfiguration
  /** Work Item Type chosen in the 起票 form. */
  workItemTypeId: string
  /** Status a form routed the request to; used when the type's workflow has it, as the server does. */
  routedWorkflowStatusId?: string
  /** Non-empty criterion texts in the draft. */
  acceptanceCriteria: readonly string[]
  /** Custom field values the form starts with; the Team's criteria field may hold criteria. */
  customFieldValues: Readonly<Record<string, CustomFieldValue | null>>
}

/**
 * Decides whether the Work Item a 起票 form would create can go to an agent, and why not.
 *
 * It applies the `get_next_task` checks that need no hidden data to the Work Item as it would be
 * created: the status it starts in (the form's routed status or the type's initial status), the Team's Ready statuses, required acceptance criteria, and
 * whether the Team accepts new runs. Blockers the operator cannot see are left to the server.
 *
 * @param input - Team settings, configuration, and the form's current values.
 * @returns The delegation outcome.
 */
export function resolveTriageAgentDelegation({
  acceptanceCriteria,
  configuration,
  customFieldValues,
  routedWorkflowStatusId,
  settings,
  workItemTypeId,
}: TriageAgentDelegationInput): TriageAgentDelegation {
  const workflow = resolveWorkItemTypeWorkflow(configuration, workItemTypeId)
  const initialStatus = workflow?.statuses.find((status) => status.id === routedWorkflowStatusId) ??
    workflow?.statuses.find((status) => status.id === workflow.initialStatusId)
  const reasons: TriageAgentBlockReason[] = settings.acceptNewRuns ? [] : ['notAcceptingRuns']
  if (!initialStatus) return { kind: 'blocked', reasons: [...reasons, 'noTransition'] }
  const transition = resolveAgentReadyTransition({
    task: {
      workflowStatusId: initialStatus.id,
      statusCategory: initialStatus.category,
      workItemTypeId,
      acceptanceCriteria: acceptanceCriteria.map((text, index) => ({ id: `draft-${index}`, text, satisfied: false })),
      customFieldValues: Object.fromEntries(
        Object.entries(customFieldValues).filter((entry): entry is [string, CustomFieldValue] => entry[1] !== null),
      ),
    },
    settings,
    configuration,
    hasActiveRun: false,
  })
  if (transition.kind === 'blocked') {
    for (const reason of transition.reasons) {
      if (reason === 'noAcceptanceCriteria' || reason === 'noTransition') reasons.push(reason)
      else if (!reasons.includes('initialStatusNotCandidate')) reasons.push('initialStatusNotCandidate')
    }
  }
  if (reasons.length > 0) return { kind: 'blocked', initialStatus, reasons }
  if (transition.kind === 'canMove') return { kind: 'afterMove', initialStatus, readyStatus: transition.status }
  return { kind: 'ready', initialStatus }
}
