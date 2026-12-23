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
  /**
   * Creation time of the Work Item the assignee chose to hand off, as the screen showed it. The
   * server refuses with `409 AgentDispatchWorkItemChanged` when the Work Item under the ID was
   * created again since, so a hand-off never reaches a Work Item the assignee did not see.
   */
  expectedCreatedAt: string
  /** Key of that Work Item, or null for one without a key; checked together with `expectedCreatedAt`. */
  expectedKey: string | null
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

/** Shape of a dispatch ID: `dsp_` followed by 32 lowercase hex characters. */
export const AGENT_RUN_DISPATCH_ID_PATTERN = /^dsp_[0-9a-f]{32}$/u

/** Longest Team ID an exchange request may name. */
const EXCHANGE_TEAM_ID_MAX_LENGTH = 128

/**
 * Body of `POST /api/integrations/github/agent-token`, which a GitHub Actions workflow sends with
 * its OIDC token to exchange a dispatch for the agent's credential once (ADR 0147).
 */
export type ExchangeAgentRunDispatchRequest = {
  /** Team of the dispatched Work Item, from the event's `client_payload`. */
  teamId: string
  /** Dispatch ID, from the event's `client_payload`. */
  dispatchId: string
}

/**
 * Why an exchange whose dispatch was consumed did not issue a credential, in the order the server
 * checks them. The dispatch stays exchanged, so the member dispatches the Work Item again.
 *
 * - `member-inactive`: the dispatcher is no longer an active Workspace member.
 * - `not-assignee`: the dispatcher is no longer the Work Item's assignee, the Work Item is gone or
 *   was created again under the same ID, or it moved to another Project since the dispatch.
 * - `personal-credentials-disabled`: the dispatcher may no longer issue personal API keys.
 */
export const AGENT_RUN_DISPATCH_EXCHANGE_FORBIDDEN_REASONS = [
  'member-inactive',
  'not-assignee',
  'personal-credentials-disabled',
] as const

/** Reason a consumed dispatch issued no credential. */
export type AgentRunDispatchExchangeForbiddenReason = (typeof AGENT_RUN_DISPATCH_EXCHANGE_FORBIDDEN_REASONS)[number]

/** Settings the workflow passes to the coding agent MCP as its `MUKUROJI_MCP_*` environment. */
export type AgentRunDispatchMcpEnvironment = {
  /** Mukuroji origin (`MUKUROJI_MCP_URL`). */
  url: string
  /** Team of the Work Item (`MUKUROJI_MCP_TEAM_ID`). */
  teamId: string
  /** Dispatcher, whose credential the agent uses (`MUKUROJI_MCP_ASSIGNEE_ID`). */
  assigneeId: string
  /** Project of the Work Item, if any (`MUKUROJI_MCP_PROJECT_ID`). */
  projectId?: string
  /** Agent runtime (`MUKUROJI_MCP_RUNTIME`). */
  runtime: 'claude-code'
  /** Agent name shown on the Run (`MUKUROJI_MCP_AGENT_NAME`). */
  agentName: 'github-actions'
  /** Agent instance, the dispatch ID (`MUKUROJI_MCP_INSTANCE_ID`). */
  instanceId: string
}

/** Response of a successful exchange. Sent with `Cache-Control: no-store`. */
export type ExchangeAgentRunDispatchResponse = {
  /** Personal API key of the dispatcher (`MUKUROJI_MCP_TOKEN`), shown only in this response. */
  token: string
  /** UTC ISO 8601 time the key expires. */
  expiresAt: string
  /** MCP environment of the agent. */
  mcp: AgentRunDispatchMcpEnvironment
  /** Dispatched Work Item. */
  workItem: {
    /** Work Item ID. */
    id: string
    /** Work Item key such as `ABC-123`, when it has one. Keys are never reused. */
    key?: string
    /**
     * Creation time of the dispatched Work Item. A Work Item that `get_task` returns with another
     * key or creation time was created again under the same ID, and is not the one handed off.
     */
    createdAt: string
    /**
     * Revision the exchange checked and fenced the credential on. The agent starts the task with
     * it, so a change after the exchange (such as a move to another Project) fails the start.
     */
    revision: number
  }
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
 * @throws TypeError when the body is not `{ repositoryId, expectedCreatedAt, expectedKey }` with a GitHub
 *   repository ID, a canonical UTC time, and a Work Item key or null.
 */
export function parseCreateAgentRunDispatchRequest(value: unknown): CreateAgentRunDispatchRequest {
  if (!isRecord(value)) throw new TypeError('A dispatch body is required.')
  const unknownField = Object.keys(value).find((key) => !dispatchRequestFields.has(key))
  if (unknownField !== undefined) throw new TypeError(`The dispatch does not accept field "${unknownField}".`)
  const { expectedCreatedAt, expectedKey, repositoryId } = value
  if (typeof repositoryId !== 'string' || !GITHUB_REPOSITORY_ID_PATTERN.test(repositoryId)) {
    throw new TypeError('repositoryId must be a GitHub repository ID.')
  }
  if (
    typeof expectedCreatedAt !== 'string' || expectedCreatedAt.length > 32 ||
    !Number.isFinite(Date.parse(expectedCreatedAt)) || new Date(expectedCreatedAt).toISOString() !== expectedCreatedAt
  ) {
    throw new TypeError('expectedCreatedAt must be the UTC ISO 8601 creation time of the Work Item.')
  }
  if (expectedKey !== null && (typeof expectedKey !== 'string' || !WORK_ITEM_KEY_PATTERN.test(expectedKey))) {
    throw new TypeError('expectedKey must be the key of the Work Item, or null for one without a key.')
  }
  return { repositoryId, expectedCreatedAt, expectedKey }
}

/** Fields a dispatch request may carry. */
const dispatchRequestFields = new Set(['repositoryId', 'expectedCreatedAt', 'expectedKey'])

/** Shape of a Work Item key the dispatch request accepts, matching what a start accepts. */
const WORK_ITEM_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u

/**
 * Parses the body of an exchange request.
 *
 * @param value - Parsed JSON body.
 * @returns The request.
 * @throws TypeError when the body is not `{ teamId, dispatchId }` with a Team ID and a dispatch ID.
 */
export function parseExchangeAgentRunDispatchRequest(value: unknown): ExchangeAgentRunDispatchRequest {
  if (!isRecord(value)) throw new TypeError('An exchange body is required.')
  const unknownField = Object.keys(value).find((key) => key !== 'teamId' && key !== 'dispatchId')
  if (unknownField !== undefined) throw new TypeError(`The exchange does not accept field "${unknownField}".`)
  const { teamId, dispatchId } = value
  if (
    typeof teamId !== 'string' ||
    teamId.length === 0 ||
    teamId.length > EXCHANGE_TEAM_ID_MAX_LENGTH ||
    teamId.trim() !== teamId
  ) {
    throw new TypeError('teamId must be a Team ID.')
  }
  if (typeof dispatchId !== 'string' || !AGENT_RUN_DISPATCH_ID_PATTERN.test(dispatchId)) {
    throw new TypeError('dispatchId must be a dispatch ID.')
  }
  return { teamId, dispatchId }
}
