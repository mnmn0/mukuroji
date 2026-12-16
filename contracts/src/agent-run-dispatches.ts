import { GITHUB_REPOSITORY_ID_PATTERN } from './github-pull-requests'

/**
 * Why a member cannot hand a Work Item to a coding agent on GitHub Actions now (ADR 0147), in the
 * order the server checks them; the first that applies is reported.
 *
 * - `github-app-not-configured`: this deployment has no GitHub App.
 * - `web-app-origin-not-configured`: this deployment does not name its Web application origin
 *   (`WEB_APP_ORIGINS`), which the workflow needs to exchange the dispatch for a credential.
 * - `no-linked-repository`: no repository is linked to the Work Item's Team, either for every
 *   Project or for the Work Item's Project.
 * - `not-assignee`: only the Work Item's assignee can hand it to an agent, because the agent acts
 *   with the assignee's personal credential.
 * - `no-edit-access`: the caller cannot edit the Work Item.
 * - `personal-credentials-disabled`: the caller cannot issue personal API keys, which the agent
 *   needs.
 * - `not-accepting-runs`: a Team manager stopped new Agent Runs.
 * - `runtime-not-allowed`: the Work Item's Project does not allow the `claude-code` runtime
 *   (ADR 0137).
 * - `active-run`: an agent already holds the Work Item.
 * - `not-ready`: the Work Item is archived, or not in a status an Agent Run may start from.
 * - `dispatch-pending`: a dispatch of the Work Item started less than 30 minutes ago.
 */
export const AGENT_RUN_DISPATCH_BLOCKED_REASONS = [
  'github-app-not-configured',
  'web-app-origin-not-configured',
  'no-linked-repository',
  'not-assignee',
  'no-edit-access',
  'personal-credentials-disabled',
  'not-accepting-runs',
  'runtime-not-allowed',
  'active-run',
  'not-ready',
  'dispatch-pending',
] as const

/** Reason a Work Item cannot be handed to a GitHub Actions agent now. */
export type AgentRunDispatchBlockedReason = (typeof AGENT_RUN_DISPATCH_BLOCKED_REASONS)[number]

/**
 * States of a dispatch: recorded before GitHub confirmed it, sent to GitHub, refused by GitHub (or
 * never confirmed), or exchanged once by the workflow for the agent's credential.
 */
export const AGENT_RUN_DISPATCH_STATES = ['sending', 'dispatched', 'failed', 'exchanged'] as const

/** State of a dispatch. */
export type AgentRunDispatchState = (typeof AGENT_RUN_DISPATCH_STATES)[number]

/** Repository a Work Item can be handed to. */
export type AgentRunDispatchRepository = {
  /** GitHub's numeric repository ID, as a decimal string. */
  repositoryId: string
  /** `owner/repo`. */
  repository: string
}

/** Response of `GET /api/teams/:teamId/work-items/:workItemId/agent-runs/dispatch-options`. */
export type AgentRunDispatchOptionsResponse =
  | {
      /** The caller can hand the Work Item to an agent now. */
      available: true
      /** Repositories linked to the Work Item's Team and Project; never empty. */
      repositories: AgentRunDispatchRepository[]
    }
  | {
      /** The caller cannot hand the Work Item to an agent now. */
      available: false
      /** First reason that applies. */
      blockedReason: AgentRunDispatchBlockedReason
      /** Repositories linked to the Work Item's Team and Project; may be empty. */
      repositories: AgentRunDispatchRepository[]
    }

/** Body of `POST /api/teams/:teamId/work-items/:workItemId/agent-runs/dispatches`. */
export type CreateAgentRunDispatchRequest = {
  /** Repository whose workflow runs the agent; one of the dispatch options. */
  repositoryId: string
}

/** One hand-off of a Work Item to a GitHub Actions agent. */
export type AgentRunDispatch = {
  /** Dispatch ID, `dsp_` followed by 32 hex characters. */
  dispatchId: string
  /** `owner/repo` the event was sent to. */
  repository: string
  /** Current state. */
  state: AgentRunDispatchState
  /** UTC ISO 8601 time the dispatch was recorded. */
  createdAt: string
}

/** Response of a created or replayed dispatch. */
export type CreateAgentRunDispatchResponse = {
  /** The dispatch. */
  dispatch: AgentRunDispatch
  /** GitHub Actions page of the repository, where the workflow run appears. */
  actionsUrl: string
}

/**
 * Reports whether a value is an object that is not an array.
 *
 * @param value - Untrusted value.
 * @returns Whether the value is a plain record.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses the body of a dispatch request.
 *
 * @param value - Parsed JSON body.
 * @returns The request.
 * @throws TypeError when the body is not `{ repositoryId }` with a GitHub repository ID.
 */
export function parseCreateAgentRunDispatchRequest(value: unknown): CreateAgentRunDispatchRequest {
  if (!isRecord(value)) throw new TypeError('A dispatch body is required.')
  const unknownField = Object.keys(value).find((key) => key !== 'repositoryId')
  if (unknownField !== undefined) throw new TypeError(`The dispatch does not accept field "${unknownField}".`)
  const repositoryId = value.repositoryId
  if (typeof repositoryId !== 'string' || !GITHUB_REPOSITORY_ID_PATTERN.test(repositoryId)) {
    throw new TypeError('repositoryId must be a GitHub repository ID.')
  }
  return { repositoryId }
}
