import { useState } from 'react'
import {
  createDefaultDueDateWorkItemSchedule,
  createDefaultUnscheduledWorkItemSchedule,
  type CreateWorkItemInput,
} from '@mukuroji/contracts'
import { createTeamIssue } from '../../issues/api/workItems'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import { getWorkItemConfiguration } from '../../work-items/api/configuration'
import {
  resolveCreatableWorkItemTypeId,
  resolveCreateWorkflowStatuses,
  resolveWorkItemTypes,
} from '../../work-items/model/workItemDisplay'
import {
  createDocumentWorkItemSourceKey,
  type ChecklistWorkItemInput,
  type DocumentWorkItemSource,
} from '../model/checklistWorkItems'
import { createCanonicalWorkItemId } from '../model/relations'
import { revalidateWorkItemKeyPrefixes } from '../../issues/queries/workItemKeyPrefixesCache'

/**
 * Options for creating Work Items from Document checklist items.
 */
export type UseChecklistWorkItemCreationOptions = {
  /** Workspace API token; omission makes every create fail. */
  accessToken?: string
  /** Localized message thrown when the Work Item cannot be created. */
  errorMessage: string
  /**
   * Runner that keeps the idempotency context of an unanswered create. Without one, the hook keeps
   * its own for as long as it is mounted.
   */
  mutationRunner?: MutationRequestRunner
}

/**
 * Creates Work Items from Document checklist items and Whiteboard notes.
 *
 * Retries share an idempotency context only for the same source element, so a
 * lost response is recovered for that item and never reused by another item
 * with the same values.
 *
 * @param options - API token and the failure message.
 * @returns The create action.
 */
export function useChecklistWorkItemCreation({
  accessToken,
  errorMessage,
  mutationRunner: sharedRunner,
}: UseChecklistWorkItemCreationOptions) {
  const [ownRunner] = useState(createMutationRequestRunner)
  const mutationRunner = sharedRunner ?? ownRunner

  /**
   * Creates a Work Item assigned to a Project for one checklist item or note.
   *
   * Like the quick create form, the Work Item is captured into a backlog
   * status when the Team has one, so required custom fields can be filled in
   * later.
   *
   * @param source - Checklist item or Whiteboard note the Work Item is created from.
   * @param input - Team, Project, title, owner, and optional deadline.
   * @returns Canonical ID of the created Work Item.
   */
  const createWorkItem = async (
    source: DocumentWorkItemSource,
    input: ChecklistWorkItemInput,
  ): Promise<string> => {
    if (!accessToken) throw new Error(errorMessage)
    // A configuration failure stops the create, so a transient error cannot
    // turn a supported backlog capture into a required-field rejection.
    // Submitting again reads the configuration again.
    const configuration = await getWorkItemConfiguration(accessToken, {
      kind: 'team',
      teamId: input.teamId,
    })
    const workItemTypeId = resolveCreatableWorkItemTypeId(
      resolveWorkItemTypes(configuration),
    )
    const backlogStatus = resolveCreateWorkflowStatuses(
      configuration,
      workItemTypeId,
    ).find((status) => status.category === 'backlog')
    const request: CreateWorkItemInput = {
      assignedProjectId: input.projectId,
      assigneeUserId: input.assigneeUserId,
      priority: 'medium',
      schedule: input.dueDate
        ? createDefaultDueDateWorkItemSchedule(input.dueDate)
        : createDefaultUnscheduledWorkItemSchedule(),
      title: input.title,
      workItemTypeId,
      ...(backlogStatus
        ? { quickCapture: true, workflowStatusId: backlogStatus.id }
        : {}),
    }
    const issue = await mutationRunner.run(
      `issue:create:document-checklist:${createDocumentWorkItemSourceKey(source)}`,
      JSON.stringify([input.teamId, request]),
      (context) => createTeamIssue(input.teamId, accessToken, request, context),
    )
    void revalidateWorkItemKeyPrefixes()
    const workItemId = createCanonicalWorkItemId(issue.teamId, issue.id)
    if (!workItemId) throw new Error(errorMessage)
    return workItemId
  }

  return { createWorkItem }
}
