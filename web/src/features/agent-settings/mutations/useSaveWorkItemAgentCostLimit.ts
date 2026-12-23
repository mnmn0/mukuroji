import type { UpdateWorkItemAgentCostLimitRequest, UpdateWorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import {
  createMutationFingerprint,
  createMutationRequestRunner,
  type MutationRequestRunner,
} from '../../../shared/api/mutationHeaders'
import { AgentSettingsApiError, isArchivedScopeError } from '../api/errors'
import { updateWorkItemAgentCostLimit } from '../api/workItemAgentCostLimit'
import { isWorkItemAgentCostLimitChangedSinceSave } from '../model/workItemAgentCostLimit'
import { reloadWorkItemAgentCostLimit, type MutateWorkItemAgentCostLimit } from '../queries/useWorkItemAgentCostLimit'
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
     * or creation changed, or when the Work Item's Team or Project was archived while the save ran and
     * the reload did not show it; an archive the reload confirms is reported as `scope-archived`.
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
  | {
    /**
     * The save committed, but for a Work Item that was deleted and created again under the same ID
     * since. The Work Item on the page is another one, whose limit is read again.
     */
    kind: 'saved-to-replaced'
  }
  | {
    /**
     * The save committed, but the limit was saved again since, so the limit shown and in effect is that
     * later one. It happens mostly when a save whose answer was lost is sent again.
     */
    kind: 'saved-then-changed'
  }

/** Inputs of the Work Item AI cost limit save controller. */
export type UseSaveWorkItemAgentCostLimitOptions = {
  /** Session access token of the manager. */
  accessToken: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
  /** Mutator of the Work Item's AI cost limit query, which receives the saved or reloaded state. */
  mutateLimit: MutateWorkItemAgentCostLimit
}

/** Save action and its state for one Work Item's AI cost limit. */
export type WorkItemAgentCostLimitSave = {
  /** Whether a save is in flight. */
  isSaving: boolean
  /** Outcome of the latest save, if any. */
  feedback?: WorkItemAgentCostLimitSaveFeedback
  /**
   * The latest save while its outcome is unknown: it failed in a way that may have reached the server.
   * Sending the same request again reuses its Idempotency-Key, so the answer tells whether it committed.
   */
  unconfirmed?: UpdateWorkItemAgentCostLimitRequest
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
 * Reloads the limit after a refusal that means the loaded state is stale: a conflict, a lost grant, or a
 * vanished Work Item. An archive that commits while a save runs refuses it as an ordinary conflict, so
 * when the reload names an archived Team or Project, that is what refused the save.
 *
 * An archive the save already reported is not read again, because the read cannot help: after a Project
 * archive it answers a system administrator with the same values and `canManage: true`, and after a Team
 * archive it is refused with `TeamNotFound` for everyone.
 *
 * @param refusal - Feedback of the refused save.
 * @param reloadLimit - Reads the limit again and resolves with the read's error, if any.
 * @param refusedForArchive - Whether the save before this one was refused because the Team or Project is archived.
 * @returns `scope-archived` when the reload confirmed the archive, otherwise the refusal as it was.
 */
export async function reloadAfterRefusedWorkItemAgentCostLimitSave(
  refusal: WorkItemAgentCostLimitSaveFeedback,
  reloadLimit: () => Promise<unknown>,
  refusedForArchive = false,
): Promise<WorkItemAgentCostLimitSaveFeedback> {
  if (refusal.kind !== 'conflict' && refusal.kind !== 'forbidden' && refusal.kind !== 'not-found') return refusal
  const reloadError = await reloadLimit()
  return isArchivedScopeError(reloadError, refusedForArchive) ? { kind: 'scope-archived' } : refusal
}

/**
 * Tells whether the typed amount stays after a save, so the manager can send it again as typed. An
 * archived Team or Project refuses the save against state a reload does not change, so the amount saves
 * once that Team or Project is restored; after any other refusal the edit starts from the reloaded state.
 *
 * @param outcome - Outcome of the save.
 * @returns Whether the typed amount is kept.
 */
export function keepsWorkItemAgentCostLimitDraft(outcome: WorkItemAgentCostLimitSaveFeedback): boolean {
  return outcome.kind === 'error' || outcome.kind === 'invalid' || outcome.kind === 'scope-archived'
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
 * @returns The Work Item's state after the save, or only what the save committed when its Work Item was
 * created again since.
 */
export async function sendWorkItemAgentCostLimitSave(
  runner: MutationRequestRunner,
  accessToken: string,
  teamId: string,
  workItemId: string,
  request: UpdateWorkItemAgentCostLimitRequest,
): Promise<UpdateWorkItemAgentCostLimitResponse> {
  const fingerprint = await createMutationFingerprint(teamId, workItemId, JSON.stringify(request))
  return await runner.run(
    `work-item-agent-cost-limit:${teamId}:${workItemId}`,
    fingerprint,
    (context) => updateWorkItemAgentCostLimit(accessToken, teamId, workItemId, request, context),
    shouldRetainAgentSettingsSaveContext,
  )
}

/**
 * Shows the result of a committed save. An answer for a Work Item that was created again since is not
 * the state of the one on the page, so it is not shown as such: the limit is read again instead. An
 * answer that already holds a later save is shown, but not reported as the limit that was saved.
 *
 * @param request - The save that committed.
 * @param saved - Answer to the save.
 * @param mutateLimit - Mutator of the Work Item's AI cost limit query.
 * @returns Feedback for the save.
 */
export async function showSavedWorkItemAgentCostLimit(
  request: UpdateWorkItemAgentCostLimitRequest,
  saved: UpdateWorkItemAgentCostLimitResponse,
  mutateLimit: MutateWorkItemAgentCostLimit,
): Promise<WorkItemAgentCostLimitSaveFeedback> {
  if ('workItemReplaced' in saved) {
    await mutateLimit()
    return { kind: 'saved-to-replaced' }
  }
  await mutateLimit(saved, { revalidate: false })
  return { kind: isWorkItemAgentCostLimitChangedSinceSave(request, saved) ? 'saved-then-changed' : 'saved' }
}

/**
 * Owns the revision-fenced save of one Work Item's AI cost limit. Each new body gets a fresh
 * Idempotency-Key; retrying the identical body after a network failure reuses the previous one. A
 * refusal that depends on the server's state reloads it, so the block shows what changed.
 *
 * @param options - Authentication, Work Item, and the limit query's mutator.
 * @returns Save action, pending state, feedback, and the save still to confirm.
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
  const [unconfirmed, setUnconfirmed] = useState<UpdateWorkItemAgentCostLimitRequest>()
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
      const outcome = await showSavedWorkItemAgentCostLimit(request, saved, mutateLimit)
      setUnconfirmed(undefined)
      setFeedback(outcome)
      return outcome
    } catch (error) {
      const refusal = readWorkItemAgentCostLimitSaveFailure(error, request, refusedForArchive)
      const outcome = await reloadAfterRefusedWorkItemAgentCostLimitSave(
        refusal, () => reloadWorkItemAgentCostLimit(accessToken, teamId, workItemId, mutateLimit), refusedForArchive,
      )
      setUnconfirmed(shouldRetainAgentSettingsSaveContext(error) ? request : undefined)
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
    unconfirmed,
  }
}
