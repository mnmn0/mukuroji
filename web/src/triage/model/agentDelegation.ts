import {
  evaluateWorkflowStatusRequirements,
  type AgentSettings,
  type CustomFieldValue,
  type WorkflowStatusDefinition,
  type WorkItemConfiguration,
} from '@mukuroji/contracts'
import { resolveAgentReadyTransition } from '../../work-items/model/agentReadyTransition'
import { isCustomFieldApplicable } from '../../work-items/model/customFields'
import {
  resolveAllowedWorkflowStatuses,
  resolveWorkItemTypeCustomFields,
  resolveWorkItemTypeWorkflow,
} from '../../work-items/model/workItemDisplay'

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
  /** The status a form routed the request to requires a field the draft leaves empty, so creating it fails. */
  | 'startStatusRequirements'
  /** Every Ready status one move away requires a field the new Work Item leaves empty, such as a due date. */
  | 'readyStatusRequirements'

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
  /** Project chosen in the form; it decides which custom fields a status can require. */
  projectId?: string
  /** Whether the new Work Item gets a due date; the server sets one when it converts a form request. */
  hasDueDate?: boolean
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
 * whether the Team accepts new runs. A Ready status reached by a move must also find the fields it
 * requires filled, since the server refuses the move otherwise; only a converted form request starts
 * with a due date.
 * Blockers the operator cannot see are left to the server.
 *
 * @param input - Team settings, configuration, and the form's current values.
 * @returns The delegation outcome.
 */
export function resolveTriageAgentDelegation({
  acceptanceCriteria,
  configuration,
  customFieldValues,
  hasDueDate = false,
  projectId,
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
  // As the server does, a status asks only for the custom fields this Work Item can hold.
  const applicableFieldIds = new Set(resolveWorkItemTypeCustomFields(configuration, workItemTypeId)
    .filter((definition) => isCustomFieldApplicable(definition, projectId))
    .map((definition) => definition.id))
  const state = {
    hasDueDate,
    acceptanceCriteriaCount: acceptanceCriteria.length,
    filledCustomFieldIds: new Set(Object.entries(customFieldValues)
      .filter(([, value]) => value !== null &&
        !(typeof value === 'string' && value.trim() === '') && !(Array.isArray(value) && value.length === 0))
      .map(([fieldId]) => fieldId)),
  }
  /**
   * Returns whether the new Work Item fills every field the status requires.
   *
   * @param status - Status the Work Item would enter.
   * @returns True when nothing the status requires is empty.
   */
  const meetsRequirements = (status: WorkflowStatusDefinition) => evaluateWorkflowStatusRequirements({
    ...status,
    requiredCustomFieldIds: status.requiredCustomFieldIds?.filter((fieldId) => applicableFieldIds.has(fieldId)),
  }, state).length === 0
  // Creating in the type's initial status is not a status change, but a routed status is entered
  // like one, so the server refuses the create when that status requires an empty field.
  if (initialStatus.id !== workflow?.initialStatusId && !meetsRequirements(initialStatus)) {
    reasons.push('startStatusRequirements')
  }
  let readyStatus: WorkflowStatusDefinition | undefined
  if (transition.kind === 'canMove') {
    // Any Ready status one move away will do, so take the first whose required fields the new Work Item fills.
    const readySettingIds = new Set(settings.readyStatusIds)
    readyStatus = resolveAllowedWorkflowStatuses(initialStatus.id, configuration, workItemTypeId).find((status) =>
      status.id !== initialStatus.id &&
      readySettingIds.has(status.id) &&
      (status.category === 'backlog' || status.category === 'unstarted') &&
      meetsRequirements(status))
    if (!readyStatus) reasons.push('readyStatusRequirements')
  }
  if (reasons.length > 0) return { kind: 'blocked', initialStatus, reasons }
  if (readyStatus) return { kind: 'afterMove', initialStatus, readyStatus }
  return { kind: 'ready', initialStatus }
}
