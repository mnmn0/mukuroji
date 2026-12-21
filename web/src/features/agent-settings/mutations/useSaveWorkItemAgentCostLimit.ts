import type { UpdateWorkItemAgentCostLimitRequest, WorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import type { KeyedMutator } from 'swr'
import {
  createMutationFingerprint,
  createMutationRequestRunner,
  type MutationRequestRunner,
} from '../../../shared/api/mutationHeaders'
import { AgentSettingsApiError } from '../api/errors'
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
     * Whether the refused save set a limit. Only such a save is refused because the Team sets no
     * limit; a removal conflicts only when the state it was read with changed during the save (the
     * limit revision, the caller's access, or the Work Item's Project or creation).
     */
    setsLimit: boolean
  }
  | {
    /** The Work Item is gone, or the caller can no longer see it. */
    kind: 'not-found'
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
 * @returns Feedback for the failure.
 */
export function readWorkItemAgentCostLimitSaveFailure(
  error: unknown,
  request: UpdateWorkItemAgentCostLimitRequest,
): WorkItemAgentCostLimitSaveFeedback {
  if (error instanceof AgentSettingsApiError && error.status === 404) return { kind: 'not-found' }
  const failure = readAgentSettingsSaveFailure(error)
  return failure.kind === 'conflict' ? { kind: 'conflict', setsLimit: request.limitMicroUsd !== null } : failure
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

  const save = useCallback(async (
    request: UpdateWorkItemAgentCostLimitRequest,
  ): Promise<WorkItemAgentCostLimitSaveFeedback | undefined> => {
    if (savingRef.current) return undefined
    savingRef.current = true
    setIsSaving(true)
    setFeedback(undefined)
    try {
      const fingerprint = await createMutationFingerprint(accessToken, teamId, workItemId, JSON.stringify(request))
      const saved = await runner.run(
        `work-item-agent-cost-limit:${teamId}:${workItemId}`,
        fingerprint,
        (context) => updateWorkItemAgentCostLimit(accessToken, teamId, workItemId, request, context),
        shouldRetainAgentSettingsSaveContext,
      )
      await mutateLimit(saved, { revalidate: false })
      const outcome: WorkItemAgentCostLimitSaveFeedback = { kind: 'saved' }
      setFeedback(outcome)
      return outcome
    } catch (error) {
      const outcome = readWorkItemAgentCostLimitSaveFailure(error, request)
      // A conflict, a lost grant, or a vanished Work Item means the loaded state is stale.
      if (outcome.kind === 'conflict' || outcome.kind === 'forbidden' || outcome.kind === 'not-found') {
        await mutateLimit().catch(() => undefined)
      }
      setFeedback(outcome)
      return outcome
    } finally {
      savingRef.current = false
      setIsSaving(false)
    }
  }, [accessToken, mutateLimit, runner, teamId, workItemId])

  return {
    clearFeedback: () => setFeedback(undefined),
    feedback,
    isSaving,
    save,
  }
}
