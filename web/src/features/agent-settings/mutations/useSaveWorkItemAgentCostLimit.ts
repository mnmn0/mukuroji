import type { UpdateWorkItemAgentCostLimitRequest, UpdateWorkItemAgentCostLimitResponse } from '@mukuroji/contracts'
import { useRef, useState } from 'react'
import { createMutationRequestContext, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import { AgentSettingsApiError, isArchivedScopeError } from '../api/errors'
import { runWithDeadline } from '../api/requestDeadline'
import { getWorkItemAgentCostLimit, updateWorkItemAgentCostLimit } from '../api/workItemAgentCostLimit'
import { isWorkItemAgentCostLimitChangedSinceSave } from '../model/workItemAgentCostLimit'
import type { RefreshWorkItemAgentCostLimit } from '../queries/useWorkItemAgentCostLimit'
import {
  readAgentSettingsSaveFailure,
  shouldRetainAgentSettingsSaveContext,
  type AgentSettingsSaveFeedback,
} from './useSaveTeamAgentSettings'

/**
 * Time one send of a save may take, response body included. No other action on the limit is possible until
 * the send ends, so one that never answers would block them all. It is longer than the 20 seconds after
 * which the Web API itself gives up, so a slow answer still arrives.
 */
const saveTimeoutMilliseconds = 30_000

/**
 * Time the read that looks for an archive behind a refused save may take. The save stays in flight until
 * that read ends, so a stalled one would block confirming and discarding a pending save.
 */
const archiveReadTimeoutMilliseconds = 5_000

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
     * The server refused, for its current state, to commit a pending save that was sent again. The first
     * send may still be running and commit after that refusal, so unlike a `conflict` this never means that
     * nothing was saved (ADR 0149).
     */
    kind: 'resend-conflict'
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
    /**
     * Set when the server refused, for its current state, a pending save that was sent again. As with
     * `resend-conflict`, the first send may have committed since, or may commit once the Team or Project is
     * restored, so this never means that nothing was saved (ADR 0149).
     */
    afterResendConflict?: true
  }
  | {
    /**
     * The save committed, but for a Work Item that was deleted since. Another Work Item may hold its ID
     * now, or none.
     */
    kind: 'saved-to-replaced'
  }
  | {
    /**
     * The save committed, but the limit was saved again since, so that later limit is the one in effect.
     * It happens mostly when a save whose answer was lost is sent again.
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
  /**
   * Starts reading the Work Item's AI cost limit on display again. A save waits for it only when its
   * outcome is explained by what that read finds.
   */
  refreshLimit: RefreshWorkItemAgentCostLimit
}

/** One save of the limit as it is sent, and sent again to confirm it. */
export type WorkItemAgentCostLimitSaveAttempt = {
  /** The change to save, with the revision and the Work Item creation it was started from. */
  request: UpdateWorkItemAgentCostLimitRequest
  /** Idempotency-Key and correlation ID of every send of this save. */
  context: MutationRequestContext
}

/** What is known after a save was sent. */
export type WorkItemAgentCostLimitSaveResult = {
  /** What the manager is told. */
  feedback: WorkItemAgentCostLimitSaveFeedback
  /** The save itself while nothing tells yet whether it committed. */
  pending?: WorkItemAgentCostLimitSaveAttempt
}

/** Save action and its state for one Work Item's AI cost limit. */
export type WorkItemAgentCostLimitSave = {
  /** Whether a save is in flight. */
  isSaving: boolean
  /** Outcome of the latest save, if any. */
  feedback?: WorkItemAgentCostLimitSaveFeedback
  /**
   * The save whose outcome is unknown, because it failed in a way that may have reached the server and no
   * resend settled it. No other save starts until it is confirmed or discarded.
   */
  pending?: UpdateWorkItemAgentCostLimitRequest
  /** Clears the outcome after the manager edits again. */
  clearFeedback: () => void
  /** Saves the limit and resolves with what it leaves, or undefined when a save is in flight or pending. */
  save: (request: UpdateWorkItemAgentCostLimitRequest) => Promise<WorkItemAgentCostLimitSaveResult | undefined>
  /**
   * Sends the pending save again exactly as it was, with its Idempotency-Key, and resolves with what it
   * leaves, or undefined when there is nothing to send.
   */
  confirmPending: () => Promise<WorkItemAgentCostLimitSaveResult | undefined>
  /** Forgets the pending save and its Idempotency-Key without learning whether it committed. */
  discardPending: () => void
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
 * Tells whether an archive explains a refused save. An archive that commits while a save runs refuses it
 * as an ordinary conflict, so after a refusal that means the loaded state is stale (a conflict, a lost
 * grant, or a vanished Work Item) the limit is read once, and only the read's error is used. The read is
 * made with the save's own access token instead of being taken from the query's state: the query moves to
 * another key when the token is refreshed, and may still hold the error of a read made long before.
 *
 * The read is aborted after {@link archiveReadTimeoutMilliseconds}. Like any other read that failed
 * without naming an archive, it then leaves the refusal as it was.
 *
 * @param refusal - Feedback of the refused save.
 * @param readLimit - Reads the limit with the access token of the save, until the signal aborts it.
 * @param refusedForArchive - Whether the save before this one was refused because the Team or Project is archived.
 * @returns `scope-archived` when the read confirmed the archive, otherwise the refusal as it was.
 */
export async function classifyRefusedWorkItemAgentCostLimitSave(
  refusal: WorkItemAgentCostLimitSaveFeedback,
  readLimit: (signal: AbortSignal) => Promise<unknown>,
  refusedForArchive = false,
): Promise<WorkItemAgentCostLimitSaveFeedback> {
  if (refusal.kind !== 'conflict' && refusal.kind !== 'forbidden' && refusal.kind !== 'not-found') return refusal
  try {
    await runWithDeadline(archiveReadTimeoutMilliseconds, readLimit)
    return refusal
  } catch (error) {
    return isArchivedScopeError(error, refusedForArchive) ? { kind: 'scope-archived' } : refusal
  }
}

/**
 * Tells whether the typed amount stays after a save, so the manager can send it again as typed. An
 * archived Team or Project refuses the save against state a reload does not change, so the amount saves
 * once that Team or Project is restored; after any other refusal the edit starts from the state read again.
 *
 * @param outcome - Outcome of the save.
 * @returns Whether the typed amount is kept.
 */
export function keepsWorkItemAgentCostLimitDraft(outcome: WorkItemAgentCostLimitSaveFeedback): boolean {
  return outcome.kind === 'error' || outcome.kind === 'invalid' || outcome.kind === 'scope-archived'
}

/**
 * Reads what a committed save means for the manager. The answer decides the message alone and is never
 * put on display.
 *
 * @param request - The save that committed.
 * @param answer - Answer to the save.
 * @returns Feedback for the save.
 */
export function readWorkItemAgentCostLimitSaved(
  request: UpdateWorkItemAgentCostLimitRequest,
  answer: UpdateWorkItemAgentCostLimitResponse,
): WorkItemAgentCostLimitSaveFeedback {
  if ('workItemReplaced' in answer) return { kind: 'saved-to-replaced' }
  return { kind: isWorkItemAgentCostLimitChangedSinceSave(request, answer) ? 'saved-then-changed' : 'saved' }
}

/**
 * Tells whether the refusal of a resend ends the pending save. The server reads the receipt of the first
 * send before it answers a `409`, so that send had not committed by then, and sending it again tells
 * nothing more. It may still commit afterwards, which only the limit read later shows. A `403` or a `404`,
 * which also names an archived Team or Project, may be answered before the receipt counts. A `400` is
 * answered before it too, and does not prove that the first send was refused: an API rolled back in between
 * can refuse a body that the version before it saved. Any other failure, such as an expired session, never
 * reaches the receipt. None of these tells whether the save before committed (ADR 0149).
 *
 * @param error - Failure of the resend.
 * @returns Whether the save had not committed when the resend was refused, so it is no longer pending.
 */
function settlesResentWorkItemAgentCostLimitSave(error: unknown): boolean {
  return error instanceof AgentSettingsApiError && error.status === 409
}

/**
 * Tells whether the message of an outcome speaks of the limit on display after the save. A conflict says
 * that the latest values are loaded, that loading them failed, or that the Team sets no limit; a save that
 * was followed by another one, or that went to a deleted Work Item, asks to check the current limit. Over
 * the values from before the save, each of these would be wrong.
 *
 * @param outcome - Outcome of the save.
 * @returns Whether the outcome is reported only once the display was read again.
 */
function describesReloadedWorkItemAgentCostLimit(outcome: WorkItemAgentCostLimitSaveFeedback): boolean {
  return outcome.kind === 'conflict' || outcome.kind === 'resend-conflict'
    || outcome.kind === 'saved-then-changed' || outcome.kind === 'saved-to-replaced'
}

/**
 * Sends one save of a Work Item's AI cost limit and tells what is known afterwards. Whatever the
 * outcome, a new read of the limit on display is started before the outcome is reported. An outcome whose
 * message speaks of the reloaded limit (see {@link describesReloadedWorkItemAgentCostLimit}) is reported
 * once that read succeeded or failed, and never leaves the save pending; the read fails by its own
 * deadline, so the save always ends. Any other outcome does not wait: a slow read would hold back the
 * message and the actions on a pending save (ADR 0149).
 *
 * A first send leaves the save pending when it failed in a way that may have reached the server, which
 * includes one that did not answer within {@link saveTimeoutMilliseconds}. A
 * resend settles it with a commit or with a refusal made after the server looked for the earlier commit
 * (see {@link settlesResentWorkItemAgentCostLimitSave}); after any other failure the save stays pending,
 * and the feedback tells why it could not be confirmed. A refusal that settles a resend is reported as
 * `resend-conflict`, or as `scope-archived` with `afterResendConflict` when a read after it finds an
 * archive, since the first send may still commit in both cases. A `409` to a first send is reported as
 * `scope-archived` when a read after it finds an archive. The archive may commit only after the read that
 * looks for it, so the new read of the limit on display, which these outcomes wait for, counts too.
 *
 * @param attempt - The save, with the Idempotency-Key its resends share.
 * @param target - Access token, Work Item, and how to read the limit on display again.
 * @param history - Whether the same save was sent before, and whether the save before was refused for an archive.
 * @returns The outcome, with the save itself while it stays pending.
 */
export async function sendWorkItemAgentCostLimitSave(
  attempt: WorkItemAgentCostLimitSaveAttempt,
  { accessToken, refreshLimit, teamId, workItemId }: UseSaveWorkItemAgentCostLimitOptions,
  { refusedForArchive, resent }: {
    /** Whether this is a resend of a pending save. */
    resent: boolean
    /** Whether the save before this one was refused because the Team or Project is archived. */
    refusedForArchive: boolean
  },
): Promise<WorkItemAgentCostLimitSaveResult> {
  let result: WorkItemAgentCostLimitSaveResult
  try {
    const answer = await runWithDeadline(
      saveTimeoutMilliseconds,
      (signal) => updateWorkItemAgentCostLimit(accessToken, teamId, workItemId, attempt.request, attempt.context, signal),
    )
    result = { feedback: readWorkItemAgentCostLimitSaved(attempt.request, answer) }
  } catch (error) {
    const refusal = await classifyRefusedWorkItemAgentCostLimitSave(
      readWorkItemAgentCostLimitSaveFailure(error, attempt.request, refusedForArchive),
      (signal) => getWorkItemAgentCostLimit(accessToken, teamId, workItemId, signal),
      refusedForArchive,
    )
    // The status decides, not the feedback: a `409` that a read explains with an archive still settles the save.
    if (resent && settlesResentWorkItemAgentCostLimitSave(error)) {
      result = {
        feedback: refusal.kind === 'scope-archived' ? { ...refusal, afterResendConflict: true } : { kind: 'resend-conflict' },
      }
    } else {
      const unsettled = resent || shouldRetainAgentSettingsSaveContext(error)
      result = unsettled ? { feedback: refusal, pending: attempt } : { feedback: refusal }
    }
  }
  // Starting the read already discards any older one still in flight. The query shows a failure of its own.
  const rereadFindsArchive = refreshLimit().then(() => false, (error: unknown) => isArchivedScopeError(error, refusedForArchive))
  if (!describesReloadedWorkItemAgentCostLimit(result.feedback)) return result
  const archived = await rereadFindsArchive
  if (!archived) return result
  // A refusal is explained by the archive the reread found, like one the read after the refusal found.
  if (result.feedback.kind === 'resend-conflict') return { feedback: { kind: 'scope-archived', afterResendConflict: true } }
  if (result.feedback.kind === 'conflict') return { feedback: { kind: 'scope-archived' } }
  return result
}

/**
 * Owns the revision-fenced save of one Work Item's AI cost limit. A save whose outcome is unknown stays
 * pending, and the manager either sends that same save again or discards it.
 *
 * @param options - Authentication, Work Item, and how to read the limit on display again.
 * @returns Save, confirm, and discard actions with the state they leave.
 */
export function useSaveWorkItemAgentCostLimit(options: UseSaveWorkItemAgentCostLimitOptions): WorkItemAgentCostLimitSave {
  const savingRef = useRef(false)
  const [isSaving, setIsSaving] = useState(false)
  const [feedback, setFeedback] = useState<WorkItemAgentCostLimitSaveFeedback>()
  const [pending, setPending] = useState<WorkItemAgentCostLimitSaveAttempt>()
  const refusedForArchive = feedback?.kind === 'scope-archived'

  /**
   * Sends a save unless one is already in flight, and keeps what it leaves.
   *
   * @param attempt - The save to send.
   * @param resent - Whether it is the pending save.
   * @returns What the save leaves, or undefined when another one is in flight.
   */
  const send = async (
    attempt: WorkItemAgentCostLimitSaveAttempt,
    resent: boolean,
  ): Promise<WorkItemAgentCostLimitSaveResult | undefined> => {
    if (savingRef.current) return undefined
    savingRef.current = true
    setIsSaving(true)
    // Until the save answers, an archive that refused the one before still explains a failed read.
    if (!refusedForArchive) setFeedback(undefined)
    try {
      const result = await sendWorkItemAgentCostLimitSave(attempt, options, { resent, refusedForArchive })
      setPending(result.pending)
      setFeedback(result.feedback)
      return result
    } finally {
      savingRef.current = false
      setIsSaving(false)
    }
  }

  return {
    clearFeedback: () => setFeedback(undefined),
    confirmPending: async () => pending && send(pending, true),
    discardPending: () => {
      if (savingRef.current) return
      setPending(undefined)
      setFeedback(undefined)
    },
    feedback,
    isSaving,
    ...(pending ? { pending: pending.request } : {}),
    save: async (request) => pending ? undefined : send({ request, context: createMutationRequestContext() }, false),
  }
}
