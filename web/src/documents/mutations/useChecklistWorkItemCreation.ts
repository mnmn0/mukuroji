import { useState } from 'react'
import {
  createDefaultDueDateWorkItemSchedule,
  createDefaultUnscheduledWorkItemSchedule,
  type WebCreateWorkItemInput,
} from '@mukuroji/contracts'
import { TeamIssuesApiError } from '../../issues/api/errors'
import { createTeamIssue } from '../../issues/api/workItems'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import { isRecord } from '../../shared/api/jsonValidation'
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
 * A Work Item create whose result is unknown, kept so the retry sends exactly the same request.
 */
export type RetainedChecklistWorkItemCreate = {
  /** Team the request was sent to. */
  teamId: string
  /** Request body as first sent, built from the Team configuration of that time. */
  request: WebCreateWorkItemInput
}

/**
 * Names the create of one checklist item or note, shared by its idempotency context and its
 * retained request.
 *
 * @param source - Checklist item or Whiteboard note.
 * @returns The operation key.
 */
export function checklistWorkItemCreateKey(source: DocumentWorkItemSource) {
  return `issue:create:document-checklist:${createDocumentWorkItemSourceKey(source)}`
}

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
  /**
   * Requests of creates that are unanswered or whose result is unknown, by operation key. A retry
   * or a second attempt while the first is pending sends the kept request
   * instead of building one from the current Team configuration, so a configuration change in
   * between cannot give it a new idempotency key. Without it, each attempt builds its request.
   */
  retainedRequests?: Map<string, RetainedChecklistWorkItemCreate>
}

/**
 * Builds the create request of a checklist item from the Team's current configuration.
 *
 * Like the quick create form, the Work Item is captured into a backlog status when the Team has
 * one, so required custom fields can be filled in later. A configuration failure stops the
 * create, so a transient error cannot turn a supported backlog capture into a required-field
 * rejection; submitting again reads the configuration again.
 *
 * The request names the element, so the server returns the Work Item already made from it,
 * by anyone, instead of creating a second one (ADR 0151).
 *
 * @param accessToken - Workspace API token.
 * @param source - Checklist item or Whiteboard note the Work Item is made from.
 * @param input - Team, Project, title, owner, and optional deadline.
 * @returns The request body.
 */
async function buildRequest(
  accessToken: string,
  source: DocumentWorkItemSource,
  input: ChecklistWorkItemInput,
): Promise<WebCreateWorkItemInput> {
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
  return {
    assignedProjectId: input.projectId,
    assigneeUserId: input.assigneeUserId,
    documentSource: source,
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
  retainedRequests,
}: UseChecklistWorkItemCreationOptions) {
  const [ownRunner] = useState(createMutationRequestRunner)
  const mutationRunner = sharedRunner ?? ownRunner

  /**
   * Creates a Work Item assigned to a Project for one checklist item or note. A create whose
   * result is unknown is sent again exactly as first sent when `retainedRequests` is given.
   *
   * @param source - Checklist item or Whiteboard note the Work Item is created from.
   * @param input - Team, Project, title, owner, and optional deadline.
   * @param shouldSend - Asked after the Team's configuration is read and again right before the
   *   request goes out; when it answers false, such as after a sign-out meanwhile, nothing is
   *   sent.
   * @returns Canonical ID of the created Work Item.
   */
  const createWorkItem = async (
    source: DocumentWorkItemSource,
    input: ChecklistWorkItemInput,
    shouldSend?: () => boolean,
  ): Promise<string> => {
    if (!accessToken) throw new Error(errorMessage)
    const operationKey = checklistWorkItemCreateKey(source)
    const retained = retainedRequests?.get(operationKey)
    const sent = retained ?? {
      request: await buildRequest(accessToken, source, input),
      teamId: input.teamId,
    }
    if (shouldSend && !shouldSend()) throw new Error(errorMessage)
    // Kept before sending, so an attempt made while this one is still unanswered, even from a
    // remounted dialog, sends the same request under the same idempotency key.
    retainedRequests?.set(operationKey, sent)
    const workItemId = await mutationRunner.run(
      operationKey,
      JSON.stringify([sent.teamId, sent.request]),
      async (context) => {
        // The runner sends on a later tick, so a sign-out after the check above still stops it.
        if (shouldSend && !shouldSend()) throw new Error(errorMessage)
        const issue: unknown = await createTeamIssue(sent.teamId, accessToken, sent.request, context)
        // A success whose body cannot be read may still have made the Work Item, so it fails
        // inside the run and keeps both the idempotency key and the request for the retry.
        const id = isRecord(issue) && typeof issue.teamId === 'string' && typeof issue.id === 'string'
          ? createCanonicalWorkItemId(issue.teamId, issue.id)
          : undefined
        if (!id) throw new Error(errorMessage)
        return id
      },
    ).catch((error: unknown) => {
      // A first attempt refused with a 4xx is known to have made nothing. A retry is answered
      // with the Work Item its first send stored before the request is checked again, so a retry
      // refused as invalid (such as for a Work Item Type archived meanwhile) also made nothing,
      // and its request is dropped to be built again from the current settings. Other refusals of
      // a retry, such as an expired sign-in, do not settle it, so its request is kept.
      const refused = error instanceof TeamIssuesApiError && error.status >= 400 && error.status < 500
      const refusedAfterReplayCheck = error instanceof TeamIssuesApiError &&
        (error.status === 400 || error.status === 404 || error.status === 422)
      if (retained ? refusedAfterReplayCheck : refused) retainedRequests?.delete(operationKey)
      throw error
    })
    retainedRequests?.delete(operationKey)
    void revalidateWorkItemKeyPrefixes()
    return workItemId
  }

  return { createWorkItem }
}
