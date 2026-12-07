import type { PlanningUpdateTarget } from '@mukuroji/contracts'
import { useRef, useState } from 'react'
import { createMutationRequestRunner } from '../../shared/api/mutationHeaders'
import { resolvePlanningErrorMessageKey } from '../api/errors'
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
  const [failure, setFailure] = useState<{ scope: string, error: unknown }>()
  const scope = target ? createTargetScope(target) : undefined
  const currentFailure = failure && failure.scope === scope ? failure : undefined
  const publish = canPublish && accessToken && target && scope && expectedRevision !== undefined
    ? async (draft: PlanningStatusUpdateDraft) => {
        const input = { ...draft, expectedRevision, id: createClientId('planning-update'), target }
        setFailure(undefined)
        try {
          await runner.run(
            `planning:update:${scope}:publish:${input.id}`,
            JSON.stringify(input),
            (context) => publishPlanningUpdate(accessToken, input, context),
          )
        } catch (error) {
          setFailure({ scope, error })
          if (resolvePlanningErrorMessageKey(error, 'mutation') === 'planning.conflict') await refresh()
          throw error
        }
        await refresh()
      }
    : undefined
  return {
    publish,
    errorMessageKey: currentFailure ? resolvePlanningErrorMessageKey(currentFailure.error, 'mutation') : undefined,
    error: currentFailure?.error,
  }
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
