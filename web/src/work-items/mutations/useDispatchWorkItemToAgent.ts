import { useCallback, useMemo } from 'react'
import { createMutationRequestRunner, type MutationRequestRunner } from '../../shared/api/mutationHeaders'
import { createAgentRunDispatch } from '../api/agentRuns'
import { WorkItemConfigurationApiError } from '../api/errors'

/**
 * Why a hand-off to a GitHub Actions agent did not happen, as the action shows it.
 *
 * - `changed`: the Work Item, its settings, or the repository link changed, and the options were read again.
 * - `github-rejected`: GitHub refused the event, usually because the GitHub App lacks Contents write.
 * - `github-unavailable`: GitHub could not be reached.
 * - `failed`: any other answer from the server, or no session to send with.
 */
export type AgentRunDispatchFailure = 'changed' | 'github-rejected' | 'github-unavailable' | 'failed'

/** Outcome of handing a Work Item to a GitHub Actions agent. */
export type AgentRunDispatchOutcome =
  | {
      /** GitHub took the event. */
      status: 'dispatched'
      /** `owner/repo` the event went to. */
      repository: string
      /** GitHub Actions page of the repository. */
      actionsUrl: string
    }
  | {
      /**
       * No answer arrived (a lost connection or a server error), so the hand-off may have happened.
       * Sending the same repository again reuses the Idempotency-Key: the server returns the recorded
       * dispatch, or hands the Work Item off now if the request never arrived.
       */
      status: 'unanswered'
      /** Repository of the unanswered request. */
      repositoryId: string
    }
  | {
      /** The hand-off did not happen. */
      status: 'failed'
      /** Why. */
      reason: AgentRunDispatchFailure
    }

/** Inputs of the hand-off mutation. */
export type DispatchWorkItemToAgentInput = {
  /** Session access token; nothing is sent without it. */
  accessToken?: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
  /** Creation time of the Work Item the screen shows; the server refuses another one created under the ID since. */
  workItemCreatedAt: string
  /** Key of the Work Item the screen shows, or null for one without a key. */
  workItemKey: string | null
  /** Reads the dispatch options again, so the action shows the state the hand-off left. */
  refreshOptions: () => Promise<unknown>
}

/** Codes with which the server refuses a hand-off because something it checked has changed. */
const changedCodes = new Set(['AgentDispatchBlocked', 'AgentDispatchRepositoryNotLinked', 'AgentDispatchWorkItemChanged'])

/**
 * Reports whether the server answered the request, so a retry needs a new Idempotency-Key. GitHub's
 * refusals mark the dispatch failed, and the server refuses its key from then on. A conflict is not
 * an answer: the dispatch may still be on its way to GitHub, and only the same key learns how it
 * ended without sending a second event.
 *
 * @param error - Thrown value.
 * @returns Whether the request's key must not be reused.
 */
function isDefinitiveAnswer(error: unknown): boolean {
  return error instanceof WorkItemConfigurationApiError && error.code !== 'AgentDispatchConflict' &&
    (error.status < 500 || error.code === 'AgentDispatchGitHubRejected' || error.code === 'AgentDispatchGitHubUnavailable')
}

/**
 * Converts a failed hand-off to the reason the action shows.
 *
 * @param error - Thrown value.
 * @returns Reason.
 */
function readDispatchFailure(error: unknown): AgentRunDispatchFailure {
  if (!(error instanceof WorkItemConfigurationApiError)) return 'failed'
  if (error.status === 409 && error.code !== undefined && changedCodes.has(error.code)) return 'changed'
  if (error.code === 'AgentDispatchGitHubRejected') return 'github-rejected'
  if (error.code === 'AgentDispatchGitHubUnavailable') return 'github-unavailable'
  return 'failed'
}

/**
 * Hands a Work Item to a coding agent on GitHub Actions. When no answer arrives, the outcome is
 * `unanswered` and the Idempotency-Key is kept: sending the same repository again returns the
 * recorded dispatch instead of sending a second event. Any answer from the server ends the key. The
 * options are read again either way.
 *
 * @param runner - Keeps the request's Idempotency-Key for retries.
 * @param input - Session, Work Item, and the options refresh.
 * @param repositoryId - Repository whose workflow runs the agent.
 * @returns The outcome.
 */
export async function dispatchWorkItemToAgent(
  runner: MutationRequestRunner,
  { accessToken, refreshOptions, teamId, workItemCreatedAt, workItemId, workItemKey }: DispatchWorkItemToAgentInput,
  repositoryId: string,
): Promise<AgentRunDispatchOutcome> {
  if (!accessToken) return { status: 'failed', reason: 'failed' }
  try {
    const { actionsUrl, dispatch } = await runner.run(
      `agent-run:dispatch:${teamId}:${workItemId}`,
      // The key is reused only for the same request: the repository and the Work Item it names.
      JSON.stringify([repositoryId, workItemCreatedAt, workItemKey]),
      (context) => createAgentRunDispatch(
        accessToken, teamId, workItemId,
        { repositoryId, expectedCreatedAt: workItemCreatedAt, expectedKey: workItemKey },
        context,
      ),
      (error) => !isDefinitiveAnswer(error),
    )
    return { status: 'dispatched', repository: dispatch.repository, actionsUrl }
  } catch (error) {
    if (!isDefinitiveAnswer(error)) return { status: 'unanswered', repositoryId }
    return { status: 'failed', reason: readDispatchFailure(error) }
  } finally {
    // A failed refresh must not change the outcome the server gave.
    void refreshOptions().catch(() => undefined)
  }
}

/** Hands a Work Item off, sending an unanswered request again exactly as it was first sent. */
export type AgentDispatcher = (input: DispatchWorkItemToAgentInput, repositoryId: string) => Promise<AgentRunDispatchOutcome>

/**
 * Creates the hand-off that remembers its unanswered request. Sending the same Work Item ID to the
 * same repository again after `unanswered` names the Work Item the first request named, with the same
 * Idempotency-Key, even when the screen has since shown another Work Item created under the ID: the
 * server then returns the recorded dispatch, or refuses the request as `changed` instead of handing
 * off a Work Item the assignee never chose.
 *
 * @param runner - Keeps the request's Idempotency-Key for retries.
 * @returns The hand-off.
 */
export function createAgentDispatcher(runner: MutationRequestRunner): AgentDispatcher {
  let unanswered: Pick<DispatchWorkItemToAgentInput, 'teamId' | 'workItemId' | 'workItemCreatedAt' | 'workItemKey'> & { repositoryId: string } | undefined
  return async (input, repositoryId) => {
    // The screen can switch to another Work Item while keeping this hand-off, so only a resend for the
    // same Team, Work Item ID, and repository reuses the remembered generation.
    const resend = unanswered !== undefined && unanswered.repositoryId === repositoryId
      && unanswered.teamId === input.teamId && unanswered.workItemId === input.workItemId
    const generation = resend && unanswered !== undefined
      ? { workItemCreatedAt: unanswered.workItemCreatedAt, workItemKey: unanswered.workItemKey }
      : { workItemCreatedAt: input.workItemCreatedAt, workItemKey: input.workItemKey }
    const outcome = await dispatchWorkItemToAgent(runner, { ...input, ...generation }, repositoryId)
    unanswered = outcome.status === 'unanswered'
      ? { teamId: input.teamId, workItemId: input.workItemId, repositoryId, ...generation }
      : undefined
    return outcome
  }
}

/**
 * Returns the hand-off of one Work Item to a GitHub Actions agent.
 *
 * @param input - Session, Work Item, and the options refresh.
 * @returns Function that hands the Work Item to the chosen repository and resolves to the outcome.
 */
export function useDispatchWorkItemToAgent(input: DispatchWorkItemToAgentInput): (repositoryId: string) => Promise<AgentRunDispatchOutcome> {
  const dispatcher = useMemo(() => createAgentDispatcher(createMutationRequestRunner()), [])
  const { accessToken, refreshOptions, teamId, workItemCreatedAt, workItemId, workItemKey } = input
  return useCallback(
    (repositoryId: string) => dispatcher(
      { accessToken, refreshOptions, teamId, workItemCreatedAt, workItemId, workItemKey }, repositoryId,
    ),
    [accessToken, dispatcher, refreshOptions, teamId, workItemCreatedAt, workItemId, workItemKey],
  )
}
