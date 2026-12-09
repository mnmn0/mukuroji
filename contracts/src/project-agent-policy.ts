import { AGENT_RUN_RUNTIMES, isAgentRunRuntime, type AgentRunRuntime } from './agent-runs'

/** Schema version of the Project agent runtime policy contract. */
export const PROJECT_AGENT_POLICY_SCHEMA_VERSION = 1

/**
 * Which client runtimes a Project trusts with its Work Items. One policy per Project, saved by a
 * Project manager; an empty allowlist means every runtime may run.
 */
export type ProjectAgentPolicy = {
  /** Project agent policy contract schema version. */
  schemaVersion: typeof PROJECT_AGENT_POLICY_SCHEMA_VERSION
  /** Team that owns the Project. */
  teamId: string
  /** Project the policy belongs to. */
  projectId: string
  /** Optimistic concurrency revision; `0` means the policy has never been saved. */
  revision: number
  /**
   * Runtimes an Agent Run may use on the Project's Work Items, in {@link AGENT_RUN_RUNTIMES} order
   * and without repeats. Empty means any runtime is allowed.
   */
  allowedRuntimes: AgentRunRuntime[]
  /** UTC ISO 8601 time of the last saved change. */
  updatedAt?: string
  /** Member key of the last editor. */
  updatedBy?: string
}

/** Project agent policy as returned to the Web application, with the action the viewer may take. */
export type ProjectAgentPolicyResponse = ProjectAgentPolicy & {
  /** Whether the viewer may save the policy. */
  canEdit: boolean
}

/** Request body that replaces one Project's agent runtime policy. */
export type UpdateProjectAgentPolicyRequest = {
  /** Revision read before editing; `0` when no policy was saved yet. */
  expectedRevision: number
  /** Allowed runtimes; empty allows every runtime. */
  allowedRuntimes: AgentRunRuntime[]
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
 * Reads an allowlist of runtimes and puts it in {@link AGENT_RUN_RUNTIMES} order.
 *
 * @param value - Untrusted value.
 * @returns The runtimes, in contract order and without repeats.
 * @throws TypeError when the value is not a list of distinct runtimes.
 */
export function readProjectAgentPolicyRuntimes(value: unknown): AgentRunRuntime[] {
  if (!Array.isArray(value) || value.length > AGENT_RUN_RUNTIMES.length) {
    throw new TypeError(`allowedRuntimes must be a list of at most ${AGENT_RUN_RUNTIMES.length} runtimes.`)
  }
  if (!value.every(isAgentRunRuntime)) {
    throw new TypeError(`allowedRuntimes must hold only ${AGENT_RUN_RUNTIMES.join(', ')}.`)
  }
  if (new Set(value).size !== value.length) throw new TypeError('allowedRuntimes must not repeat a runtime.')
  // A fixed order keeps the saved row, the response, and an idempotent retry comparable.
  return AGENT_RUN_RUNTIMES.filter((runtime) => value.includes(runtime))
}

/**
 * Parses the body of a Project agent policy save.
 *
 * @param value - Parsed JSON body.
 * @returns The request with its runtimes in contract order.
 * @throws TypeError when the body is invalid.
 */
export function parseUpdateProjectAgentPolicyRequest(value: unknown): UpdateProjectAgentPolicyRequest {
  if (!isRecord(value)) throw new TypeError('A Project agent policy body is required.')
  const unknownField = Object.keys(value).find((key) => key !== 'expectedRevision' && key !== 'allowedRuntimes')
  if (unknownField !== undefined) {
    throw new TypeError(`The Project agent policy does not accept field "${unknownField}".`)
  }
  const expectedRevision = value.expectedRevision
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new TypeError('expectedRevision must be a non-negative integer.')
  }
  return { expectedRevision, allowedRuntimes: readProjectAgentPolicyRuntimes(value.allowedRuntimes) }
}

/**
 * Reports whether a policy lets a runtime start, resume, or take over a run on the Project.
 *
 * @param policy - Allowed runtimes of the Project; empty allows every runtime.
 * @param policy.allowedRuntimes - Runtimes the Project trusts.
 * @param runtime - Runtime of the run.
 * @returns Whether the runtime is allowed.
 */
export function isProjectAgentRuntimeAllowed(
  policy: Pick<ProjectAgentPolicy, 'allowedRuntimes'>,
  runtime: AgentRunRuntime,
): boolean {
  return policy.allowedRuntimes.length === 0 || policy.allowedRuntimes.includes(runtime)
}
