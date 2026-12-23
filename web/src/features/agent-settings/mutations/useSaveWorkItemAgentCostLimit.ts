import type { UpdateWorkItemAgentCostLimitRequest, WorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import type { KeyedMutator } from 'swr'
import {
  createMutationFingerprint,
  createMutationRequestRunner,
  type MutationRequestRunner,
} from '../../../shared/api/mutationHeaders'
import { AgentSettingsApiError, isArchivedScopeError } from '../api/errors'
import { updateWorkItemAgentCostLimit } from '../api/workItemAgentCostLimit'
import {
  readAgentSettingsSaveFailure,
  shouldRetainAgentSettingsSaveContext,
  type AgentSettingsSaveFeedback,
} from './useSaveTeamAgentSettings'

/** Outcome of the latest save of a Work Item's AI cost limit. */
export type WorkItemAgentCostLimitSaveFeedback =
  | Exclude<AgentSettingsSaveFeedback, { kind: 'conflict' }>
  | {
    /** The server refused the save for its current state, which the block reloads. */
    kind: 'conflict'
    /**
     * Whether the refused save set a limit. Only such a save is refused because the Team sets no limit,
     * or because the Team Agent settings it read that limit from changed; a removal conflicts only when
     * the limit revision it was read with changed, when the caller's access or the Work Item's Project
     * or creation changed, or when the Work Item's Team or Project was archived while the save ran.
     */
    setsLimit: boolean
  }
  | {
    /**
     * The Work Item is gone, or the caller can no longer see it. An archive of its Team or Project
     * is reported as `scope-archived` instead, which the server names with its own code.
     */
    kind: 'not-found'
  }
  | {
    /**
     * The Work Item's Team or Project is archived, so no save of its limit commits. The limit the Work
     * Item already has keeps applying; only changing it is refused, until that Team or Project is restored.
     */
    kind: 'scope-archived'
  }

/** Inputs of the Work Item AI cost limit save controller. */
export type UseSaveWorkItemAgentCostLimitOptions = {
  /** Session access token of the manager. */
  accessToken: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
  /** Mutator of the Work Item's AI cost limit query, which receives the saved state. */
  mutateLimit: KeyedMutator<WorkItemAgentCostLimitResponse>
}

/** Save action and its state for one Work Item's AI cost limit. */
export type WorkItemAgentCostLimitSave = {
  /** Whether a save is in flight. */
  isSaving: boolean
  /** Outcome of the latest save, if any. */
  feedback?: WorkItemAgentCostLimitSaveFeedback
  /** Clears the outcome after the manager edits again. */
  clearFeedback: () => void
  /** Saves the limit and resolves with its outcome, or undefined when a save is already in flight. */
  save: (request: UpdateWorkItemAgentCostLimitRequest) => Promise<WorkItemAgentCostLimitSaveFeedback | undefined>
}

/**
 * Converts a failed save to the feedback the manager sees.
 *
 * @param error - Failure of the save request.
 * @param request - The refused save.
 * @param refusedForArchive - Whether the save before this one was refused because the Team or Project is archived.
 * @returns Feedback for the failure.
 */
export function readWorkItemAgentCostLimitSaveFailure(
  error: unknown,
  request: UpdateWorkItemAgentCostLimitRequest,
  refusedForArchive = false,
): WorkItemAgentCostLimitSaveFeedback {
  if (isArchivedScopeError(error, refusedForArchive)) return { kind: 'scope-archived' }
  if (error instanceof AgentSettingsApiError && error.status === 404) return { kind: 'not-found' }
  const failure = readAgentSettingsSaveFailure(error)
  return failure.kind === 'conflict' ? { kind: 'conflict', setsLimit: request.limitMicroUsd !== null } : failure
}

/**
 * Sends one save of a Work Item's AI cost limit. A retry of the same change after a failure that may
 * have reached the server carries the same Idempotency-Key, so the server replays the committed save.
 * The change alone decides that: the access token may be refreshed between the two sends, and the
 * server binds the key to the member itself.
 *
 * @param runner - Keeps the Idempotency-Key of a failed save for its retry.
 * @param accessToken - Session access token of the manager.
 * @param teamId - Team that owns the Work Item.
 * @param workItemId - Work Item ID.
 * @param request - The change to save.
 * @returns The Work Item's state after the save.
 */
export async function sendWorkItemAgentCostLimitSave(
  runner: MutationRequestRunner,
  accessToken: string,
  teamId: string,
  workItemId: string,
  request: UpdateWorkItemAgentCostLimitRequest,
): Promise<WorkItemAgentCostLimitResponse> {
  const fingerprint = await createMutationFingerprint(teamId, workItemId, JSON.stringify(request))
  return await runner.run(
    `work-item-agent-cost-limit:${teamId}:${workItemId}`,
    fingerprint,
    (context) => updateWorkItemAgentCostLimit(accessToken, teamId, workItemId, request, context),
    shouldRetainAgentSettingsSaveContext,
  )
}

/**
 * Owns the revision-fenced save of one Work Item's AI cost limit. Each new body gets a fresh
 * Idempotency-Key; retrying the identical body after a network failure reuses the previous one. A
 * refusal that depends on the server's state reloads it, so the block shows what changed.
 *
 * @param options - Authentication, Work Item, and the limit query's mutator.
 * @returns Save action, pending state, and feedback.
 */
export function useSaveWorkItemAgentCostLimit({
  accessToken,
  mutateLimit,
  teamId,
  workItemId,
}: UseSaveWorkItemAgentCostLimitOptions): WorkItemAgentCostLimitSave {
  const runnerRef = useRef<MutationRequestRunner | null>(null)
  if (runnerRef.current === null) runnerRef.current = createMutationRequestRunner()
  const runner = runnerRef.current
  const savingRef = useRef(false)
  const [isSaving, setIsSaving] = useState(false)
  const [feedback, setFeedback] = useState<WorkItemAgentCostLimitSaveFeedback>()
  const refusedForArchive = feedback?.kind === 'scope-archived'

  const save = useCallback(async (
    request: UpdateWorkItemAgentCostLimitRequest,
  ): Promise<WorkItemAgentCostLimitSaveFeedback | undefined> => {
    if (savingRef.current) return undefined
    savingRef.current = true
    setIsSaving(true)
    // Until the save answers, an archive that refused the one before still explains a failed read.
    if (!refusedForArchive) setFeedback(undefined)
    try {
      const saved = await sendWorkItemAgentCostLimitSave(runner, accessToken, teamId, workItemId, request)
      await mutateLimit(saved, { revalidate: false })
      const outcome: WorkItemAgentCostLimitSaveFeedback = { kind: 'saved' }
      setFeedback(outcome)
      return outcome
    } catch (error) {
      const outcome = readWorkItemAgentCostLimitSaveFailure(error, request, refusedForArchive)
      // A conflict, a lost grant, or a vanished Work Item means the loaded state is stale. An archived
      // Team or Project is not read again, because the read cannot help: after a Project archive it answers
      // a system administrator with the same values and `canManage: true`, and after a Team archive it is
      // refused with `TeamNotFound` for everyone. Keeping the editor keeps the typed amount for a retry.
      if (outcome.kind === 'conflict' || outcome.kind === 'forbidden' || outcome.kind === 'not-found') {
        await mutateLimit().catch(() => undefined)
      }
      setFeedback(outcome)
      return outcome
    } finally {
      savingRef.current = false
      setIsSaving(false)
    }
  }, [accessToken, mutateLimit, refusedForArchive, runner, teamId, workItemId])

  return {
    clearFeedback: () => setFeedback(undefined),
    feedback,
    isSaving,
    save,
  }
}
