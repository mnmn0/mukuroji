import type { PlanningUpdateTarget, PublishPlanningUpdateInput } from '@mukuroji/contracts'
import { useRef, useState } from 'react'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { PlanningApiError, resolvePlanningErrorMessageKey } from '../api/errors'
import { publishPlanningUpdate } from '../api/updates'
import type { PlanningStatusUpdateDraft } from '../model/statusUpdateView'

/** Dependencies of publishing one target's update outside the Planning screen. */
export type UsePublishPlanningUpdateOptions = {
  /** Planning API access token; publishing is off without it. */
  accessToken?: string | undefined
  /** Target the update is published for; publishing is off without it. */
  target?: PlanningUpdateTarget | undefined
  /** Planning revision the draft was written against; publishing is off without it. */
  expectedRevision?: number | undefined
  /** Whether the reader may publish this target's update. */
  canPublish: boolean
  /** Reads the Planning snapshot again after a publish or a revision conflict. */
  refresh: () => Promise<unknown>
}

/** Publish action and the last failure, as the update composer shows them. */
export type PublishPlanningUpdateController = {
  /** Publishes the checked draft and rejects on failure, so the composer keeps it; absent when publishing is off. */
  publish?: ((draft: PlanningStatusUpdateDraft) => Promise<void>) | undefined
  /** Message key of the last failure for the current target, until the next attempt. */
  errorMessageKey?: ReturnType<typeof resolvePlanningErrorMessageKey> | undefined
  /** The last failure itself for the current target, so an expired session can redirect. */
  error?: unknown
  /** Access token the failed request was sent with, so a failure from a replaced session can be ignored. */
  errorAccessToken?: string | undefined
}

/**
 * Publishes a Planning update for one target and turns failures into screen state: the failure
 * stays with its target, and a revision conflict reads the plan again so the next attempt can pass.
 *
 * @param options - Token, target, revision, permission, and the snapshot refresh.
 * @returns The publish action and the last failure.
 */
export function usePublishPlanningUpdate({
  accessToken,
  canPublish,
  expectedRevision,
  refresh,
  target,
}: UsePublishPlanningUpdateOptions): PublishPlanningUpdateController {
  const runner = useRef(createMutationRequestRunner()).current
  const [failure, setFailure] = useState<{ scope: string, error: unknown, accessToken: string }>()
  // After a failure with no server answer the update may have been saved, so publishing the same
  // draft again reuses its ID and request, and the server replays the first result. Each target
  // keeps its own attempt, so a publish for one Project never drops another Project's attempt.
  const uncertainAttempts = useRef(new Map<string, UncertainPublishAttempt>()).current
  const scope = target ? createTargetScope(target) : undefined
  const currentFailure = failure && failure.scope === scope ? failure : undefined
  const publish = canPublish && accessToken && target && scope && expectedRevision !== undefined
    ? async (draft: PlanningStatusUpdateDraft) => {
        const draftJson = JSON.stringify(draft)
        const previous = uncertainAttempts.get(scope)
        const input = selectPublishPlanningUpdateInput(
          previous,
          scope,
          draftJson,
          () => ({ ...draft, expectedRevision, id: createClientId('planning-update'), target }),
        )
        setFailure(undefined)
        try {
          await runner.run(
            `planning:update:${scope}:publish:${input.id}`,
            JSON.stringify(input),
            (context) => publishPlanningUpdate(accessToken, input, context),
          )
          uncertainAttempts.delete(scope)
        } catch (error) {
          if (isPublishRejected(error, input === previous?.input)) uncertainAttempts.delete(scope)
          else uncertainAttempts.set(scope, { scope, draftJson, input })
          setFailure({ scope, error, accessToken })
          if (resolvePlanningErrorMessageKey(error, 'mutation') === 'planning.conflict') await refresh()
          throw error
        }
        await refreshAfterPublish(refresh)
      }
    : undefined
  return {
    publish,
    errorMessageKey: currentFailure ? resolvePlanningErrorMessageKey(currentFailure.error, 'mutation') : undefined,
    error: currentFailure?.error,
    errorAccessToken: currentFailure?.accessToken,
  }
}

/** Error code the server returns while the first request with the same ID is still being saved. */
const publishInProgressCode = 'PlanningUpdatePublishIdempotencyInProgress'

/**
 * Tells whether the server answered that it did not save the update. A server error, an answer
 * that the same request is still in progress, a 409 whose code cannot be read, a success whose
 * body could not be read, or no answer at all leaves the outcome unknown, so the next publish of
 * the same draft must reuse the request. A retry of a request whose outcome is unknown is also
 * left unknown on 401, 403, or 404: the server checks the session and access before it replays
 * a saved result, so those answers do not say whether the first request was saved.
 *
 * @param error - The publish failure.
 * @param isRetry - Whether the request repeated an earlier request whose outcome is unknown.
 * @returns Whether the update is known not to be saved.
 */
export function isPublishRejected(error: unknown, isRetry = false): boolean {
  if (!(error instanceof PlanningApiError) || error.status < 400 || error.status >= 500) return false
  if (isRetry && (error.status === 401 || error.status === 403 || error.status === 404)) return false
  // A 409 without a readable code may be the in-progress answer, so only a named conflict counts.
  if (error.status === 409) return error.code !== undefined && error.code !== publishInProgressCode
  return true
}

/**
 * Keeps a publish failure for session handling only while it came from the signed-in session, so a
 * late authentication failure of a replaced session does not sign the new session out.
 *
 * @param error - The publish failure, if any.
 * @param requestAccessToken - Access token the failed request was sent with.
 * @param currentAccessToken - Access token of the session signed in now.
 * @param isSameSession - Tells whether two tokens stand for the same session.
 * @returns The failure when it belongs to the current session, otherwise undefined.
 */
export function selectCurrentSessionPublishError(
  error: unknown,
  requestAccessToken: string | undefined,
  currentAccessToken: string | undefined,
  isSameSession: (left: string | undefined, right: string | undefined) => boolean,
): unknown {
  return error !== undefined && isSameSession(currentAccessToken, requestAccessToken) ? error : undefined
}

/**
 * Reads the plan again after a saved publish. The update is already saved, so a failed read must
 * not reject the publish: the composer would keep the draft and invite a second, duplicate update.
 * The read failure stays on the Planning query, where the screen shows it with a retry.
 *
 * @param refresh - Reads the Planning snapshot again.
 * @returns Resolves once the read settles, whether it succeeded or not.
 */
export async function refreshAfterPublish(refresh: () => Promise<unknown>): Promise<void> {
  try {
    await refresh()
  } catch {
    // The Planning query keeps its own error state and retry; the publish itself succeeded.
  }
}

/** A publish that failed without a server answer, so it may have been saved. */
export type UncertainPublishAttempt = {
  /** Target scope the attempt was for. */
  scope: string
  /** The draft as it was sent, serialized. */
  draftJson: string
  /** The request body, ID included. */
  input: PublishPlanningUpdateInput
}

/**
 * Chooses the body of the next publish: the same body as an unanswered attempt when the reader
 * publishes the same draft for the same target again, so the server replays the first result
 * instead of saving a second update; a new body otherwise.
 *
 * @param previous - The last unanswered attempt, if any.
 * @param scope - Target scope of this publish.
 * @param draftJson - The draft being published, serialized.
 * @param createInput - Builds a new body with a new ID.
 * @returns The body to send.
 */
export function selectPublishPlanningUpdateInput(
  previous: UncertainPublishAttempt | undefined,
  scope: string,
  draftJson: string,
  createInput: () => PublishPlanningUpdateInput,
): PublishPlanningUpdateInput {
  return previous && previous.scope === scope && previous.draftJson === draftJson ? previous.input : createInput()
}

/**
 * Names a target so a failure is shown only while the same target is open.
 *
 * @param target - Update target.
 * @returns A stable scope string.
 */
function createTargetScope(target: PlanningUpdateTarget): string {
  return JSON.stringify(target)
}

/**
 * Creates an ID for a new update, unique to this client.
 *
 * @param prefix - Kind of record.
 * @returns The ID.
 */
function createClientId(prefix: string): string {
  const suffix = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `${prefix}-${suffix}`
}
