import type { ProjectAgentPolicyResponse, UpdateProjectAgentPolicyRequest } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import type { KeyedMutator } from 'swr'
import {
  createMutationFingerprint,
  createMutationRequestRunner,
  type MutationRequestRunner,
} from '../../../shared/api/mutationHeaders'
import { updateProjectAgentPolicy } from '../api/projectAgentPolicy'
import { ProjectAgentPolicyApiError } from '../api/errors'

/** Outcome of the latest policy save, shown beside the save action. */
export type ProjectAgentPolicySaveFeedback =
  | {
    /** The policy was saved. */
    kind: 'saved'
  }
  | {
    /** The policy changed since it was loaded; the operator must reload it. */
    kind: 'conflict'
  }
  | {
    /** The operator is not a manager of the Project. */
    kind: 'forbidden'
  }
  | {
    /** The server rejected a value. */
    kind: 'invalid'
    /** Server message that names the rejected value. */
    message: string
  }
  | {
    /** The save failed for another reason and can be retried. */
    kind: 'error'
  }

/** Inputs of the Project agent policy save controller. */
export type UseSaveProjectAgentPolicyOptions = {
  /** Session access token of the operator. */
  accessToken: string
  /** Team that owns the Project. */
  teamId: string
  /** Project whose policy is saved. */
  projectId: string
  /** Mutator of the Project's policy query, which receives the saved policy. */
  mutatePolicy: KeyedMutator<ProjectAgentPolicyResponse>
  /** Reports session failures to the Workspace session guard. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
}

/** Save action and its state for one Project's agent policy. */
export type ProjectAgentPolicySave = {
  /** Whether a save is in flight. */
  isSaving: boolean
  /** Outcome of the latest save, if any. */
  feedback?: ProjectAgentPolicySaveFeedback
  /** Clears the outcome after the operator edits again. */
  clearFeedback: () => void
  /** Saves a full replacement and resolves with its outcome, or undefined when a save is already in flight. */
  save: (request: UpdateProjectAgentPolicyRequest) => Promise<ProjectAgentPolicySaveFeedback | undefined>
}

/**
 * Converts a failed save to the feedback the operator sees.
 *
 * @param error - Failure of the save request.
 * @returns Feedback for the failure.
 */
export function readProjectAgentPolicySaveFailure(error: unknown): ProjectAgentPolicySaveFeedback {
  if (!(error instanceof ProjectAgentPolicyApiError)) return { kind: 'error' }
  if (error.status === 409) return { kind: 'conflict' }
  if (error.status === 403) return { kind: 'forbidden' }
  if (error.status === 400) return { kind: 'invalid', message: error.message }
  return { kind: 'error' }
}

/**
 * Returns whether a failed save may have reached the server, so a retry of the same body must reuse
 * its Idempotency-Key and replay the committed save instead of failing the revision check.
 *
 * @param error - Failure of the save request.
 * @returns Whether to keep the request context for a retry.
 */
export function shouldRetainProjectAgentPolicySaveContext(error: unknown): boolean {
  return !(error instanceof ProjectAgentPolicyApiError) || error.status >= 500
}

/**
 * Owns the revision-fenced save of one Project's agent policy. Each new body gets a fresh
 * Idempotency-Key; retrying the identical body after a network failure reuses the previous one.
 *
 * @param options - Authentication, Project, the policy query's mutator, and the session guard.
 * @returns Save action, pending state, and feedback.
 */
export function useSaveProjectAgentPolicy({
  accessToken,
  guardEnterpriseSession,
  mutatePolicy,
  projectId,
  teamId,
}: UseSaveProjectAgentPolicyOptions): ProjectAgentPolicySave {
  const runnerRef = useRef<MutationRequestRunner | null>(null)
  if (runnerRef.current === null) runnerRef.current = createMutationRequestRunner()
  const runner = runnerRef.current
  const savingRef = useRef(false)
  const [isSaving, setIsSaving] = useState(false)
  const [feedback, setFeedback] = useState<ProjectAgentPolicySaveFeedback>()

  const save = useCallback(async (
    request: UpdateProjectAgentPolicyRequest,
  ): Promise<ProjectAgentPolicySaveFeedback | undefined> => {
    if (savingRef.current) return undefined
    savingRef.current = true
    setIsSaving(true)
    setFeedback(undefined)
    try {
      const fingerprint = await createMutationFingerprint(accessToken, `${teamId}/${projectId}`, JSON.stringify(request))
      const saved = await runner.run(
        `project-agent-policy:${teamId}/${projectId}`,
        fingerprint,
        (context) => guardEnterpriseSession(updateProjectAgentPolicy(accessToken, teamId, projectId, request, context)),
        shouldRetainProjectAgentPolicySaveContext,
      )
      await mutatePolicy(saved, { revalidate: false })
      const outcome: ProjectAgentPolicySaveFeedback = { kind: 'saved' }
      setFeedback(outcome)
      return outcome
    } catch (error) {
      const outcome = readProjectAgentPolicySaveFailure(error)
      setFeedback(outcome)
      return outcome
    } finally {
      savingRef.current = false
      setIsSaving(false)
    }
  }, [accessToken, guardEnterpriseSession, mutatePolicy, projectId, runner, teamId])

  return {
    clearFeedback: () => setFeedback(undefined),
    feedback,
    isSaving,
    save,
  }
}
