import { createHash, randomUUID } from 'node:crypto'
import {
  AGENT_RUN_AGENT_NAME_MAX_LENGTH,
  AGENT_RUN_DEFAULT_LEASE_MINUTES,
  AGENT_RUN_FINISH_OUTCOMES,
  AGENT_RUN_INSTANCE_ID_MAX_LENGTH,
  AGENT_RUN_MAX_LEASE_MINUTES,
  AGENT_RUN_MIN_LEASE_MINUTES,
  AGENT_RUN_RUNTIMES,
  AGENT_RUN_SCHEMA_VERSION,
  AGENT_SETTINGS_BRIEF_MAX_BYTES,
  AGENT_SETTINGS_BRIEFS_MAX_TOTAL_BYTES,
  AGENT_SETTINGS_MAX_PROJECT_BRIEFS,
  AGENT_SETTINGS_ARTIFACT_REPOSITORIES_MAX,
  AGENT_SETTINGS_MAX_READY_STATUSES,
  AGENT_SETTINGS_MAX_RESUMABLE_STATUSES,
  AGENT_SETTINGS_SCHEMA_VERSION,
  AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD,
  AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD,
  isArtifactRepositoryPath,
  isWorkItemCostLimitMicroUsd,
  type AgentRun,
  type AgentRunFinishOutcome,
  type AgentRunOutcome,
  type AgentRunReportKind,
  type AgentRunRuntime,
  type AgentSettings,
  type StartAgentRunRequest,
  type UpdateAgentSettingsRequest,
  type UpdateWorkspaceAgentDefaultsRequest,
  type WorkspaceAgentDefaults,
} from '@mukuroji/contracts'
import { AgentRunError } from './agent-run-error'
import type { WorkItemGeneration } from './work-item-generation'

/** Persisted Agent Run, including audit-only fields that responses never expose. */
export type StoredAgentRun = {
  /** Agent Run contract schema version. */
  schemaVersion: typeof AGENT_RUN_SCHEMA_VERSION
  /** Server-assigned run ID. */
  runId: string
  /** Workspace that owns the run. */
  directoryId: string
  /** Team that owns the claimed Work Item. */
  teamId: string
  /** Claimed Work Item ID. */
  workItemId: string
  /**
   * Creation generation of the Work Item the run claimed (ADR 0149). A Work Item ID is reusable, so this
   * is what says which Work Item under the ID the run's cost belongs to; the AI cost limit counts only
   * the runs whose generation is the Work Item's own, instead of comparing start and creation times
   * stamped by two clocks.
   */
  workItemGeneration: WorkItemGeneration
  /** Member responsible for the Work Item when the run started. */
  assigneeUserId: string
  /** Client runtime. */
  runtime: AgentRunRuntime
  /** Display name of the agent. */
  agentName: string
  /** SHA-256 of the client instance ID. */
  instanceIdHash: string
  /** Public ID of the credential that started the run. */
  credentialId: string
  /** Lifecycle state. */
  state: 'active' | 'finished'
  /** Reason the run finished. */
  outcome?: AgentRunOutcome
  /** Work Item revision produced by the start transition. */
  startRevision: number
  /** Lease length fixed at start. */
  leaseMinutes: number
  /** Start time. */
  startedAt: string
  /** Latest heartbeat or fenced mutation time. */
  lastHeartbeatAt: string
  /** Lease expiry time. */
  leaseExpiresAt: string
  /** Time of the latest explicit heartbeat request, used for rate limiting. */
  lastHeartbeatRequestAt?: string
  /** Finish time. */
  finishedAt?: string
  /** `agent` or the member key that released the run. */
  finishedBy?: string
  /** Number of saved structured reports. */
  reportCount: number
  /** Kind of the latest structured report, kept for the Factory board and never returned by the Public API. */
  lastReportKind?: AgentRunReportKind
  /** Time of the latest structured report, kept with its kind. */
  lastReportAt?: string
  /** Time the run was filed to Triage as stalled; a stalled run is filed once. */
  stallTriagedAt?: string
  /** Earlier run of the same Work Item that this run resumed, when a resume started it. */
  resumedFromRunId?: string
  /**
   * Workflow status the Work Item was in when the run started, which decides the work phase the
   * run's usage counts toward (ADR 0115); absent for runs saved before phases.
   */
  startWorkflowStatusId?: string
}

/** Persisted claim that fences one Work Item to its single active run. */
export type StoredAgentRunClaim = {
  /** Claimed Work Item ID. */
  workItemId: string
  /** Active run holding the claim. */
  runId: string
  /** Instance hash of the holding run. */
  instanceIdHash: string
  /** Member responsible for the holding run. */
  assigneeUserId: string
}

/**
 * Agent instance that may no longer act on a Work Item without starting a new run, because a person
 * released its run or another instance took it over. Only the same member and instance starting
 * again on the Work Item clears it.
 */
export type AgentRunRevocation = {
  /** Work Item ID. */
  workItemId: string
  /** Member the revoked instance acts for. */
  assigneeUserId: string
  /** Hash of the revoked instance ID. */
  instanceIdHash: string
}

/** Validated input for a run start, with the instance ID already hashed. */
export type ValidatedAgentRunStart = Omit<StartAgentRunRequest, 'instanceId'> & {
  /** SHA-256 of the client instance ID. */
  instanceIdHash: string
}

/** Validated take over request, with the instance ID already hashed. */
export type ValidatedAgentRunTakeOver = Omit<ValidatedAgentRunStart, 'expectedRevision' | 'workflowStatusId'>

/** Validated resume request, with the instance ID already hashed. */
export type ValidatedAgentRunResume = ValidatedAgentRunTakeOver & {
  /** Work Item revision the agent read before deciding to resume. */
  expectedRevision: number
  /** Run the agent expects to resume from; the resume is refused when the Work Item's newest run differs. */
  expectedPreviousRunId?: string
}

/** Validated mutation fence, with the instance ID already hashed. */
export type ValidatedAgentRunFence = {
  /** Run the caller claims to hold. */
  agentRunId?: string
  /** SHA-256 of the caller instance ID. */
  instanceIdHash?: string
}

/** Validated finish request, with the instance ID already hashed. */
export type ValidatedAgentRunFinish = {
  /** Reason the agent is closing the run. */
  outcome: AgentRunFinishOutcome
  /** SHA-256 of the caller instance ID. */
  instanceIdHash: string
}

const runIdPattern = /^run_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const agentNamePattern = /^[\p{L}\p{N} ._-]+$/u
const identifierMaxLength = 256

/**
 * Creates a new run ID.
 *
 * @returns `run_` followed by a random UUID.
 */
export function createAgentRunId(): string {
  return `run_${randomUUID()}`
}

/**
 * Hashes an opaque client instance ID so that the raw value is never stored or compared.
 *
 * @param instanceId - Validated client instance ID.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
export function hashAgentInstanceId(instanceId: string): string {
  return createHash('sha256').update(`agent-instance\u0000${instanceId}`).digest('hex')
}

/**
 * Checks whether a value is a well-formed run ID.
 *
 * @param value - Untrusted value.
 * @returns True when the value is a run ID.
 */
export function isAgentRunId(value: unknown): value is string {
  return typeof value === 'string' && runIdPattern.test(value)
}

/**
 * Reads a run ID from untrusted input.
 *
 * @param value - Untrusted value.
 * @param pointer - JSON Pointer reported on failure.
 * @returns The run ID.
 */
export function readAgentRunId(value: unknown, pointer = '/agentRunId'): string {
  if (!isAgentRunId(value)) {
    throw new AgentRunError('validation_failed', 'agentRunId must be a run ID returned by Mukuroji.', { pointer })
  }
  return value
}

/**
 * Reads an opaque client instance ID from untrusted input.
 *
 * @param value - Untrusted value.
 * @param pointer - JSON Pointer reported on failure.
 * @returns The trimmed-free instance ID.
 */
export function readAgentInstanceId(value: unknown, pointer: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > AGENT_RUN_INSTANCE_ID_MAX_LENGTH ||
    value !== value.trim() ||
    [...value].some((character) => {
      const code = character.charCodeAt(0)
      return code < 32 || code === 127
    })
  ) {
    throw new AgentRunError(
      'validation_failed',
      `instanceId must be 1-${AGENT_RUN_INSTANCE_ID_MAX_LENGTH} printable characters without surrounding spaces.`,
      { pointer },
    )
  }
  return value
}

/**
 * Checks that a value is a record.
 *
 * @param value - Untrusted value.
 * @returns True for a plain object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Rejects unknown request fields so that typos never silently change behavior.
 *
 * @param body - Request record.
 * @param allowed - Accepted field names.
 * @param label - Request name used in the message.
 */
function assertKnownFields(body: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(body).find((key) => !allowed.includes(key))
  if (unknown !== undefined) {
    throw new AgentRunError('validation_failed', `${label} does not accept field "${unknown}".`, {
      pointer: `/${unknown}`,
    })
  }
}

/**
 * Reads a positive integer revision.
 *
 * @param value - Untrusted value.
 * @param name - Field name.
 * @param allowZero - Whether `0` is accepted.
 * @returns The revision.
 */
function readRevision(value: unknown, name: string, allowZero: boolean): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new AgentRunError('validation_failed', `${name} must be ${allowZero ? 'a non-negative' : 'a positive'} integer.`, {
      pointer: `/${name}`,
    })
  }
  return value
}

/**
 * Reads a Team-local identifier such as a workflow status ID.
 *
 * @param value - Untrusted value.
 * @param name - Field name.
 * @returns The identifier.
 */
function readIdentifier(value: unknown, name: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > identifierMaxLength ||
    value !== value.trim() ||
    value === '.' ||
    value === '..'
  ) {
    throw new AgentRunError('validation_failed', `${name} must be a non-empty identifier.`, { pointer: `/${name}` })
  }
  return value
}

/**
 * Validates a run start request body.
 *
 * @param value - Untrusted JSON body.
 * @returns Start input with a hashed instance ID.
 */
export function readStartAgentRunRequest(value: unknown): ValidatedAgentRunStart {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'Agent Run start body is required.')
  assertKnownFields(value, ['expectedRevision', 'workflowStatusId', 'runtime', 'agentName', 'instanceId', 'expectedCreatedAt', 'expectedKey'], 'Agent Run start')
  if ((value.expectedCreatedAt === undefined) !== (value.expectedKey === undefined)) {
    throw new AgentRunError('validation_failed', 'expectedCreatedAt and expectedKey are given together.', {
      pointer: value.expectedCreatedAt === undefined ? '/expectedCreatedAt' : '/expectedKey',
    })
  }
  return {
    expectedRevision: readRevision(value.expectedRevision, 'expectedRevision', false),
    workflowStatusId: readIdentifier(value.workflowStatusId, 'workflowStatusId'),
    ...readAgentIdentity(value),
    ...(value.expectedCreatedAt === undefined ? {} : {
      expectedCreatedAt: readExpectedCreatedAt(value.expectedCreatedAt),
      expectedKey: readExpectedKey(value.expectedKey),
    }),
  }
}

/**
 * Validates the key a start expects the Work Item to have.
 *
 * @param value - Untrusted value.
 * @returns The key, or null for a Work Item without one.
 * @throws AgentRunError when it is neither.
 */
function readExpectedKey(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/u.test(value)) {
    throw new AgentRunError('validation_failed', 'expectedKey must be a Work Item key or null.', { pointer: '/expectedKey' })
  }
  return value
}

/**
 * Validates the creation time a start expects the Work Item to have.
 *
 * @param value - Untrusted value.
 * @returns The time, as a canonical UTC ISO 8601 string.
 * @throws AgentRunError when it is not one.
 */
function readExpectedCreatedAt(value: unknown): string {
  if (typeof value !== 'string' || value.length > 32 || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new AgentRunError('validation_failed', 'expectedCreatedAt must be a UTC ISO 8601 time.', { pointer: '/expectedCreatedAt' })
  }
  return value
}

/**
 * Validates a take over request body.
 *
 * @param value - Untrusted JSON body.
 * @returns Runtime, agent name, and the hash of the instance taking over.
 */
export function readTakeOverAgentRunRequest(value: unknown): ValidatedAgentRunTakeOver {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'Agent Run take over body is required.')
  assertKnownFields(value, ['runtime', 'agentName', 'instanceId'], 'Agent Run take over')
  return readAgentIdentity(value)
}

/**
 * Validates a resume request body.
 *
 * @param value - Untrusted JSON body.
 * @returns Revision, runtime, agent name, the hash of the resuming instance, and the expected previous run.
 */
export function readResumeAgentRunRequest(value: unknown): ValidatedAgentRunResume {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'Agent Run resume body is required.')
  assertKnownFields(value, ['expectedRevision', 'runtime', 'agentName', 'instanceId', 'expectedPreviousRunId'], 'Agent Run resume')
  return {
    expectedRevision: readRevision(value.expectedRevision, 'expectedRevision', false),
    ...readAgentIdentity(value),
    ...(value.expectedPreviousRunId === undefined
      ? {}
      : { expectedPreviousRunId: readAgentRunId(value.expectedPreviousRunId, '/expectedPreviousRunId') }),
  }
}

/**
 * Validates the runtime, display name, and instance of an agent.
 *
 * @param value - Untrusted JSON object.
 * @returns Runtime, agent name, and instance hash.
 */
function readAgentIdentity(value: Record<string, unknown>): ValidatedAgentRunTakeOver {
  if (typeof value.runtime !== 'string' || !AGENT_RUN_RUNTIMES.some((runtime) => runtime === value.runtime)) {
    throw new AgentRunError('validation_failed', `runtime must be one of ${AGENT_RUN_RUNTIMES.join(', ')}.`, { pointer: '/runtime' })
  }
  const runtime = AGENT_RUN_RUNTIMES.find((candidate) => candidate === value.runtime) ?? 'other'
  if (
    typeof value.agentName !== 'string' ||
    value.agentName.length === 0 ||
    value.agentName.length > AGENT_RUN_AGENT_NAME_MAX_LENGTH ||
    value.agentName !== value.agentName.trim() ||
    !agentNamePattern.test(value.agentName)
  ) {
    throw new AgentRunError(
      'validation_failed',
      `agentName must be 1-${AGENT_RUN_AGENT_NAME_MAX_LENGTH} letters, digits, spaces, dots, underscores, or hyphens.`,
      { pointer: '/agentName' },
    )
  }
  return {
    runtime,
    agentName: value.agentName,
    instanceIdHash: hashAgentInstanceId(readAgentInstanceId(value.instanceId, '/instanceId')),
  }
}

/**
 * Validates a run heartbeat request body.
 *
 * @param value - Untrusted JSON body.
 * @returns Hash of the instance that asks to extend the lease.
 */
export function readHeartbeatAgentRunRequest(value: unknown): string {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'Agent Run heartbeat body is required.')
  assertKnownFields(value, ['instanceId'], 'Agent Run heartbeat')
  return hashAgentInstanceId(readAgentInstanceId(value.instanceId, '/instanceId'))
}

/**
 * Validates a run finish request body.
 *
 * @param value - Untrusted JSON body.
 * @returns The requested outcome and the hash of the instance that asks to finish.
 */
export function readFinishAgentRunRequest(value: unknown): ValidatedAgentRunFinish {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'Agent Run finish body is required.')
  assertKnownFields(value, ['outcome', 'instanceId'], 'Agent Run finish')
  const outcome = AGENT_RUN_FINISH_OUTCOMES.find((candidate) => candidate === value.outcome)
  if (!outcome) {
    throw new AgentRunError('validation_failed', `outcome must be one of ${AGENT_RUN_FINISH_OUTCOMES.join(', ')}.`, { pointer: '/outcome' })
  }
  return { outcome, instanceIdHash: hashAgentInstanceId(readAgentInstanceId(value.instanceId, '/instanceId')) }
}

/**
 * Validates optional fence fields sent with a Work Item mutation.
 *
 * @param fence - Raw fence fields; absent fields are ignored.
 * @returns Validated fence, or undefined when no fence field was sent.
 */
export function readAgentRunMutationFence(fence: Record<string, unknown>): ValidatedAgentRunFence | undefined {
  const hasRun = fence.agentRunId !== undefined
  const hasInstance = fence.agentInstanceId !== undefined
  if (!hasRun && !hasInstance) return undefined
  if (hasRun && !hasInstance) {
    throw new AgentRunError('validation_failed', 'agentRunId must be sent together with agentInstanceId.', {
      pointer: '/agentInstanceId',
    })
  }
  return {
    ...(hasRun ? { agentRunId: readAgentRunId(fence.agentRunId) } : {}),
    instanceIdHash: hashAgentInstanceId(readAgentInstanceId(fence.agentInstanceId, '/agentInstanceId')),
  }
}

/**
 * Splits the fence fields from a request body without mutating it.
 *
 * @param body - Untrusted request record.
 * @returns The body without fence fields and the raw fence fields.
 */
export function splitAgentRunMutationFence(body: Record<string, unknown>): {
  /** Request fields other than the fence. */
  rest: Record<string, unknown>
  /** Raw, unvalidated `agentRunId` and `agentInstanceId` fields. */
  fence: Record<string, unknown>
} {
  const { agentRunId, agentInstanceId, ...rest } = body
  return {
    rest,
    fence: {
      ...(agentRunId === undefined ? {} : { agentRunId }),
      ...(agentInstanceId === undefined ? {} : { agentInstanceId }),
    },
  }
}

/**
 * Calculates when a lease expires.
 *
 * @param from - Heartbeat time.
 * @param leaseMinutes - Lease length.
 * @returns UTC ISO 8601 expiry time.
 */
export function calculateLeaseExpiry(from: Date, leaseMinutes: number): string {
  return new Date(from.getTime() + leaseMinutes * 60_000).toISOString()
}

/**
 * Checks whether a claim records this run as its whole holder.
 *
 * @param claim - Stored claim, if any.
 * @param run - Run expected to hold it.
 * @returns True when the claim names the run, its instance, and its member.
 */
export function isClaimHeldBy(
  claim: StoredAgentRunClaim | undefined,
  run: Pick<StoredAgentRun, 'runId' | 'instanceIdHash' | 'assigneeUserId'>,
): boolean {
  return claim?.runId === run.runId && claim.instanceIdHash === run.instanceIdHash && claim.assigneeUserId === run.assigneeUserId
}

/**
 * Derives whether an active run has outlived its lease.
 *
 * @param run - Stored run.
 * @param now - Read time.
 * @returns True for an active run with an expired lease.
 */
export function isAgentRunStalled(run: Pick<StoredAgentRun, 'state' | 'leaseExpiresAt'>, now: Date): boolean {
  return run.state === 'active' && Date.parse(run.leaseExpiresAt) < now.getTime()
}

/**
 * Builds a new active run.
 *
 * @param input - Scope, validated start input, credential, lease, and time.
 * @returns Run ready to be persisted.
 */
export function createActiveAgentRun(input: {
  /** Workspace ID. */
  directoryId: string
  /** Team ID. */
  teamId: string
  /** Work Item ID. */
  workItemId: string
  /** Creation generation of the Work Item as the start read it (ADR 0149). */
  workItemGeneration: WorkItemGeneration
  /** Responsible member. */
  assigneeUserId: string
  /** Runtime, agent name, and instance hash of the agent that starts or takes over the run. */
  start: ValidatedAgentRunTakeOver
  /** Credential public ID. */
  credentialId: string
  /** Revision the start transition produces. */
  startRevision: number
  /** Lease length from the Team settings. */
  leaseMinutes: number
  /** Start time. */
  now: Date
  /** Run ID; generated when omitted. */
  runId?: string
  /** Earlier run of the Work Item that the new run resumes. */
  resumedFromRunId?: string
  /** Workflow status the Work Item is in once the run has started. */
  workflowStatusId?: string
}): StoredAgentRun {
  const startedAt = input.now.toISOString()
  return {
    schemaVersion: AGENT_RUN_SCHEMA_VERSION,
    runId: input.runId ?? createAgentRunId(),
    directoryId: input.directoryId,
    teamId: input.teamId,
    workItemId: input.workItemId,
    workItemGeneration: input.workItemGeneration,
    assigneeUserId: input.assigneeUserId,
    runtime: input.start.runtime,
    agentName: input.start.agentName,
    instanceIdHash: input.start.instanceIdHash,
    credentialId: input.credentialId,
    state: 'active',
    startRevision: input.startRevision,
    leaseMinutes: input.leaseMinutes,
    startedAt,
    lastHeartbeatAt: startedAt,
    leaseExpiresAt: calculateLeaseExpiry(input.now, input.leaseMinutes),
    reportCount: 0,
    ...(input.resumedFromRunId === undefined ? {} : { resumedFromRunId: input.resumedFromRunId }),
    ...(input.workflowStatusId === undefined ? {} : { startWorkflowStatusId: input.workflowStatusId }),
  }
}

/**
 * Builds the finished form of an active run.
 *
 * @param run - Active run.
 * @param outcome - Finish reason.
 * @param finishedBy - `agent` or the releasing member key.
 * @param now - Finish time.
 * @returns Finished run.
 */
export function finishAgentRun(
  run: StoredAgentRun,
  outcome: AgentRunOutcome,
  finishedBy: string,
  now: Date,
): StoredAgentRun {
  const { lastHeartbeatRequestAt: _lastHeartbeatRequestAt, ...rest } = run
  return { ...rest, state: 'finished', outcome, finishedAt: now.toISOString(), finishedBy }
}

/**
 * Projects a stored run onto the public contract.
 *
 * @param run - Stored run.
 * @param now - Read time used to derive `stalled`.
 * @returns Public run without instance hash or credential.
 */
export function toAgentRun(run: StoredAgentRun, now: Date): AgentRun {
  return {
    schemaVersion: run.schemaVersion,
    runId: run.runId,
    teamId: run.teamId,
    workItemId: run.workItemId,
    assigneeUserId: run.assigneeUserId,
    runtime: run.runtime,
    agentName: run.agentName,
    state: run.state,
    ...(run.outcome === undefined ? {} : { outcome: run.outcome }),
    startRevision: run.startRevision,
    leaseMinutes: run.leaseMinutes,
    startedAt: run.startedAt,
    lastHeartbeatAt: run.lastHeartbeatAt,
    leaseExpiresAt: run.leaseExpiresAt,
    stalled: isAgentRunStalled(run, now),
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    ...(run.finishedBy === undefined ? {} : { finishedBy: run.finishedBy }),
    reportCount: run.reportCount,
  }
}

/**
 * Summarizes a holding run for a conflict message without instance or credential data.
 *
 * @param run - Holding run.
 * @param now - Read time.
 * @returns Safe one-line summary.
 */
export function describeHoldingRun(run: StoredAgentRun, now: Date): string {
  return `It is held by ${run.agentName} (${run.runtime}) since ${run.startedAt}${isAgentRunStalled(run, now) ? ', and its lease has expired' : ''}.`
}

/**
 * Returns the settings a Team uses before any were saved.
 *
 * @param teamId - Team ID.
 * @returns Default settings at revision 0.
 */
export function createDefaultAgentSettings(teamId: string): AgentSettings {
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    teamId,
    revision: 0,
    leaseMinutes: AGENT_RUN_DEFAULT_LEASE_MINUTES,
    acceptNewRuns: true,
    artifactRepositories: [],
    allowTakeoverAfterLeaseExpiry: false,
    readyStatusIds: [],
    resumableStatusIds: [],
    requireAcceptanceCriteria: false,
    requireOriginReview: false,
    projectBriefs: {},
    fileFailedRunsToTriage: false,
    fileStalledRunsToTriage: false,
    notifyAssigneeOfRunEvents: false,
  }
}

/**
 * Reads an identifier stored in a list or map of the settings, such as a status or Project ID.
 *
 * @param value - Untrusted value.
 * @param pointer - JSON Pointer of the value.
 * @returns The identifier.
 */
function readSettingsIdentifier(value: unknown, pointer: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > identifierMaxLength ||
    value !== value.trim() ||
    value === '.' ||
    value === '..' ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  ) {
    throw new AgentRunError('validation_failed', 'The value must be a non-empty identifier.', { pointer })
  }
  return value
}

/**
 * Reads a list of workflow status IDs from the settings, such as the statuses agents may start from.
 *
 * @param value - Untrusted value; undefined means none.
 * @param field - Settings field the list belongs to.
 * @param maximum - Largest number of status IDs the field holds.
 * @returns Distinct status IDs in the order given.
 */
function readStatusIds(value: unknown, field: 'readyStatusIds' | 'resumableStatusIds', maximum: number): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > maximum) {
    throw new AgentRunError(
      'validation_failed',
      `${field} must be a list of at most ${maximum} status IDs.`,
      { pointer: `/${field}` },
    )
  }
  const ids = value.map((id, index) => readSettingsIdentifier(id, `/${field}/${index}`))
  if (new Set(ids).size !== ids.length) {
    throw new AgentRunError('validation_failed', `${field} must not repeat a status ID.`, { pointer: `/${field}` })
  }
  return ids
}

/**
 * Reads one agent brief and checks its size.
 *
 * @param value - Untrusted value; undefined means none.
 * @param pointer - JSON Pointer of the brief.
 * @returns The brief, or undefined when it is absent or empty.
 */
function readBrief(value: unknown, pointer: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new AgentRunError('validation_failed', 'A brief must be Markdown text.', { pointer })
  }
  if (Buffer.byteLength(value, 'utf8') > AGENT_SETTINGS_BRIEF_MAX_BYTES) {
    throw new AgentRunError('validation_failed', `A brief must be at most ${AGENT_SETTINGS_BRIEF_MAX_BYTES} bytes.`, { pointer })
  }
  return value.trim() === '' ? undefined : value
}

/**
 * Reads the agent briefs per Project.
 *
 * @param value - Untrusted value; undefined means none.
 * @returns Non-empty briefs keyed by Project ID.
 */
function readProjectBriefs(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  if (!isRecord(value) || Object.keys(value).length > AGENT_SETTINGS_MAX_PROJECT_BRIEFS) {
    throw new AgentRunError(
      'validation_failed',
      `projectBriefs must map at most ${AGENT_SETTINGS_MAX_PROJECT_BRIEFS} Project IDs to briefs.`,
      { pointer: '/projectBriefs' },
    )
  }
  const briefs: [string, string][] = []
  for (const [projectId, brief] of Object.entries(value)) {
    const pointer = `/projectBriefs/${projectId.replaceAll('~', '~0').replaceAll('/', '~1')}`
    readSettingsIdentifier(projectId, pointer)
    const text = readBrief(brief, pointer)
    if (text !== undefined) briefs.push([projectId, text])
  }
  // Built as own properties, so a key such as `__proto__` stays an ordinary entry.
  return Object.fromEntries(briefs)
}

/**
 * Reads the lease length, take over switch, and acceptance criteria switch shared by Team settings
 * and Workspace defaults.
 *
 * @param value - Untrusted JSON body.
 * @returns The lease length in minutes.
 */
function readLeaseAndTakeover(value: Record<string, unknown>): number {
  const leaseMinutes = value.leaseMinutes
  if (
    typeof leaseMinutes !== 'number' ||
    !Number.isSafeInteger(leaseMinutes) ||
    leaseMinutes < AGENT_RUN_MIN_LEASE_MINUTES ||
    leaseMinutes > AGENT_RUN_MAX_LEASE_MINUTES
  ) {
    throw new AgentRunError(
      'validation_failed',
      `leaseMinutes must be an integer from ${AGENT_RUN_MIN_LEASE_MINUTES} to ${AGENT_RUN_MAX_LEASE_MINUTES}.`,
      { pointer: '/leaseMinutes' },
    )
  }
  if (typeof value.allowTakeoverAfterLeaseExpiry !== 'boolean') {
    throw new AgentRunError('validation_failed', 'allowTakeoverAfterLeaseExpiry must be a boolean.', {
      pointer: '/allowTakeoverAfterLeaseExpiry',
    })
  }
  if (value.requireAcceptanceCriteria !== undefined && typeof value.requireAcceptanceCriteria !== 'boolean') {
    throw new AgentRunError('validation_failed', 'requireAcceptanceCriteria must be a boolean.', {
      pointer: '/requireAcceptanceCriteria',
    })
  }
  return leaseMinutes
}

/**
 * Validates an Agent settings update body. The save replaces the settings, except that an omitted
 * `workItemCostLimitMicroUsd` keeps the saved limit, so a client that does not know the field cannot
 * remove it; `null` removes it (ADR 0149).
 *
 * @param value - Untrusted JSON body.
 * @param savedWorkItemCostLimitMicroUsd - Limit of the saved settings, kept when the body omits the field.
 * @returns Validated update.
 */
export function readUpdateAgentSettingsRequest(
  value: unknown,
  savedWorkItemCostLimitMicroUsd?: number,
): ValidatedAgentSettingsUpdate {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'Agent settings body is required.')
  assertKnownFields(
    value,
    [
      'expectedRevision', 'leaseMinutes', 'allowTakeoverAfterLeaseExpiry', 'readyStatusIds', 'resumableStatusIds',
      'requireAcceptanceCriteria', 'acceptanceCriteriaFieldId', 'requireOriginReview', 'brief', 'projectBriefs',
      'fileFailedRunsToTriage', 'fileStalledRunsToTriage', 'notifyAssigneeOfRunEvents', 'acceptNewRuns', 'artifactRepositories',
      'workItemCostLimitMicroUsd',
    ],
    'Agent settings',
  )
  const leaseMinutes = readLeaseAndTakeover(value)
  for (const field of ['fileFailedRunsToTriage', 'fileStalledRunsToTriage', 'notifyAssigneeOfRunEvents', 'acceptNewRuns', 'requireOriginReview'] as const) {
    if (value[field] !== undefined && typeof value[field] !== 'boolean') {
      throw new AgentRunError('validation_failed', `${field} must be a boolean.`, { pointer: `/${field}` })
    }
  }
  const acceptanceCriteriaFieldId = value.acceptanceCriteriaFieldId === undefined
    ? undefined
    : readSettingsIdentifier(value.acceptanceCriteriaFieldId, '/acceptanceCriteriaFieldId')
  if (
    value.workItemCostLimitMicroUsd !== undefined &&
    value.workItemCostLimitMicroUsd !== null &&
    !isWorkItemCostLimitMicroUsd(value.workItemCostLimitMicroUsd)
  ) {
    throw new AgentRunError(
      'validation_failed',
      `workItemCostLimitMicroUsd must be a multiple of ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD} from ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_STEP_MICRO_USD} to ${AGENT_SETTINGS_WORK_ITEM_COST_LIMIT_MAX_MICRO_USD}.`,
      { pointer: '/workItemCostLimitMicroUsd' },
    )
  }
  const workItemCostLimitMicroUsd = value.workItemCostLimitMicroUsd === undefined
    ? savedWorkItemCostLimitMicroUsd
    : value.workItemCostLimitMicroUsd ?? undefined
  const brief = readBrief(value.brief, '/brief')
  const projectBriefs = readProjectBriefs(value.projectBriefs)
  assertAgentSettingsBriefLimits({ brief, projectBriefs })
  return {
    expectedRevision: readRevision(value.expectedRevision, 'expectedRevision', true),
    leaseMinutes,
    allowTakeoverAfterLeaseExpiry: value.allowTakeoverAfterLeaseExpiry === true,
    readyStatusIds: readStatusIds(value.readyStatusIds, 'readyStatusIds', AGENT_SETTINGS_MAX_READY_STATUSES),
    resumableStatusIds: readStatusIds(value.resumableStatusIds, 'resumableStatusIds', AGENT_SETTINGS_MAX_RESUMABLE_STATUSES),
    requireAcceptanceCriteria: value.requireAcceptanceCriteria === true,
    ...(acceptanceCriteriaFieldId === undefined ? {} : { acceptanceCriteriaFieldId }),
    requireOriginReview: value.requireOriginReview === true,
    ...(brief === undefined ? {} : { brief }),
    projectBriefs,
    fileFailedRunsToTriage: value.fileFailedRunsToTriage === true,
    fileStalledRunsToTriage: value.fileStalledRunsToTriage === true,
    notifyAssigneeOfRunEvents: value.notifyAssigneeOfRunEvents === true,
    acceptNewRuns: value.acceptNewRuns !== false,
    artifactRepositories: readArtifactRepositories(value.artifactRepositories),
    ...(workItemCostLimitMicroUsd === undefined ? {} : { workItemCostLimitMicroUsd }),
    ...(value.workItemCostLimitMicroUsd === undefined ? { keptWorkItemCostLimit: true } : {}),
  }
}

/**
 * Reads the Team's artifact repository allowlist.
 *
 * @param value - Untrusted value; undefined means none.
 * @returns Lowercase repository paths without duplicates, in the given order.
 */
function readArtifactRepositories(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > AGENT_SETTINGS_ARTIFACT_REPOSITORIES_MAX) {
    throw new AgentRunError(
      'validation_failed',
      `artifactRepositories must be a list of at most ${AGENT_SETTINGS_ARTIFACT_REPOSITORIES_MAX} repositories.`,
      { pointer: '/artifactRepositories' },
    )
  }
  const repositories = value.map((entry, index) => {
    const repository = typeof entry === 'string' ? entry.trim().toLowerCase() : ''
    if (!isArtifactRepositoryPath(repository)) {
      throw new AgentRunError(
        'validation_failed',
        'Each artifact repository must be an owner/repo path.',
        { pointer: `/artifactRepositories/${index}` },
      )
    }
    return repository
  })
  return [...new Set(repositories)]
}

/**
 * Checks the limits that apply to all briefs together, which a save must meet again after it keeps
 * briefs the editor could not see.
 *
 * @param settings - Team brief and Project briefs.
 * @param settings.brief - Team brief, if any.
 * @param settings.projectBriefs - Briefs per Project ID.
 */
export function assertAgentSettingsBriefLimits({ brief, projectBriefs }: {
  /** Team brief, if any. */
  brief?: string
  /** Briefs per Project ID. */
  projectBriefs: Record<string, string>
}): void {
  if (Object.keys(projectBriefs).length > AGENT_SETTINGS_MAX_PROJECT_BRIEFS) {
    throw new AgentRunError(
      'validation_failed',
      `projectBriefs must map at most ${AGENT_SETTINGS_MAX_PROJECT_BRIEFS} Project IDs to briefs.`,
      { pointer: '/projectBriefs' },
    )
  }
  const totalBytes = [brief ?? '', ...Object.values(projectBriefs)]
    .reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0)
  if (totalBytes > AGENT_SETTINGS_BRIEFS_MAX_TOTAL_BYTES) {
    throw new AgentRunError(
      'validation_failed',
      `The Team brief and Project briefs together must be at most ${AGENT_SETTINGS_BRIEFS_MAX_TOTAL_BYTES} bytes.`,
      { pointer: '/projectBriefs' },
    )
  }
}

/** Validated settings save: every optional field of the request resolved to its saved value. */
export type ValidatedAgentSettingsUpdate = Omit<UpdateAgentSettingsRequest, 'workItemCostLimitMicroUsd'> & {
  /** AI cost limit of each Work Item in micro USD; absent means no limit. */
  workItemCostLimitMicroUsd?: number
  /** Status IDs agents may start from. */
  readyStatusIds: string[]
  /** Started status IDs agents may resume from. */
  resumableStatusIds: string[]
  /** Whether only Work Items with acceptance criteria are ready. */
  requireAcceptanceCriteria: boolean
  /** Whether Work Items with external, unchecked text are not ready. */
  requireOriginReview: boolean
  /** Non-empty briefs per Project ID. */
  projectBriefs: Record<string, string>
  /** Whether failed runs are filed to Triage. */
  fileFailedRunsToTriage: boolean
  /** Whether stalled runs are filed to Triage. */
  fileStalledRunsToTriage: boolean
  /** Whether the assignee is notified of blocker and handoff reports, failed finishes, and stalls. */
  notifyAssigneeOfRunEvents: boolean
  /** Whether agents may start, resume, or take over runs. */
  acceptNewRuns: boolean
  /** Lowercase repository paths whose pull requests are verified. */
  artifactRepositories: string[]
  /**
   * Projects whose briefs were kept from the saved settings because the editor cannot see them;
   * a retry is not compared on these briefs.
   */
  keptProjectIds?: string[]
  /**
   * Whether the AI cost limit was kept from the saved settings because the save omitted it. A retry
   * must omit it too, and is then not compared on the limit's value.
   */
  keptWorkItemCostLimit?: boolean
}

/**
 * Builds the settings a save commits.
 *
 * @param teamId - Team ID.
 * @param update - Validated save.
 * @param actorMemberKey - Editor.
 * @param now - Save time.
 * @returns Settings at the next revision.
 */
export function createSavedAgentSettings(
  teamId: string,
  update: ValidatedAgentSettingsUpdate,
  actorMemberKey: string,
  now: Date,
): AgentSettings {
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    teamId,
    revision: update.expectedRevision + 1,
    leaseMinutes: update.leaseMinutes,
    acceptNewRuns: update.acceptNewRuns,
    artifactRepositories: [...update.artifactRepositories],
    ...(update.workItemCostLimitMicroUsd === undefined ? {} : { workItemCostLimitMicroUsd: update.workItemCostLimitMicroUsd }),
    allowTakeoverAfterLeaseExpiry: update.allowTakeoverAfterLeaseExpiry,
    readyStatusIds: [...update.readyStatusIds],
    resumableStatusIds: [...update.resumableStatusIds],
    requireAcceptanceCriteria: update.requireAcceptanceCriteria,
    ...(update.acceptanceCriteriaFieldId === undefined ? {} : { acceptanceCriteriaFieldId: update.acceptanceCriteriaFieldId }),
    requireOriginReview: update.requireOriginReview,
    ...(update.brief === undefined ? {} : { brief: update.brief }),
    projectBriefs: { ...update.projectBriefs },
    fileFailedRunsToTriage: update.fileFailedRunsToTriage,
    fileStalledRunsToTriage: update.fileStalledRunsToTriage,
    notifyAssigneeOfRunEvents: update.notifyAssigneeOfRunEvents,
    updatedAt: now.toISOString(),
    updatedBy: actorMemberKey,
  }
}

/**
 * Returns the Workspace agent defaults before any were saved, which match the built-in Team defaults.
 *
 * @returns Defaults at revision 0.
 */
export function createDefaultWorkspaceAgentDefaults(): WorkspaceAgentDefaults {
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    revision: 0,
    leaseMinutes: AGENT_RUN_DEFAULT_LEASE_MINUTES,
    allowTakeoverAfterLeaseExpiry: false,
    requireAcceptanceCriteria: false,
  }
}

/** Validated Workspace defaults save with every optional field resolved. */
export type ValidatedWorkspaceAgentDefaultsUpdate = UpdateWorkspaceAgentDefaultsRequest & {
  /** Whether only Work Items with acceptance criteria are ready. */
  requireAcceptanceCriteria: boolean
}

/**
 * Validates a Workspace agent defaults update body.
 *
 * @param value - Untrusted JSON body.
 * @returns Validated update.
 */
export function readUpdateWorkspaceAgentDefaultsRequest(value: unknown): ValidatedWorkspaceAgentDefaultsUpdate {
  if (!isRecord(value)) throw new AgentRunError('validation_failed', 'Workspace agent defaults body is required.')
  assertKnownFields(
    value,
    ['expectedRevision', 'leaseMinutes', 'allowTakeoverAfterLeaseExpiry', 'requireAcceptanceCriteria', 'brief'],
    'Workspace agent defaults',
  )
  const leaseMinutes = readLeaseAndTakeover(value)
  const brief = readBrief(value.brief, '/brief')
  return {
    expectedRevision: readRevision(value.expectedRevision, 'expectedRevision', true),
    leaseMinutes,
    allowTakeoverAfterLeaseExpiry: value.allowTakeoverAfterLeaseExpiry === true,
    requireAcceptanceCriteria: value.requireAcceptanceCriteria === true,
    ...(brief === undefined ? {} : { brief }),
  }
}

/**
 * Builds the Workspace defaults a save commits.
 *
 * @param update - Validated save.
 * @param actorMemberKey - Editor.
 * @param now - Save time.
 * @returns Defaults at the next revision.
 */
export function createSavedWorkspaceAgentDefaults(
  update: ValidatedWorkspaceAgentDefaultsUpdate,
  actorMemberKey: string,
  now: Date,
): WorkspaceAgentDefaults {
  return {
    schemaVersion: AGENT_SETTINGS_SCHEMA_VERSION,
    revision: update.expectedRevision + 1,
    leaseMinutes: update.leaseMinutes,
    allowTakeoverAfterLeaseExpiry: update.allowTakeoverAfterLeaseExpiry,
    requireAcceptanceCriteria: update.requireAcceptanceCriteria,
    ...(update.brief === undefined ? {} : { brief: update.brief }),
    updatedAt: now.toISOString(),
    updatedBy: actorMemberKey,
  }
}

/**
 * Team settings with the Workspace defaults applied, as the server uses them. The Workspace defaults
 * revision stays on the server: a run of a Team without saved settings conditions its transaction on
 * it, so defaults saved meanwhile are not missed. API responses drop it.
 */
export type ResolvedAgentSettings = AgentSettings & {
  /** Revision of the Workspace defaults the settings were resolved from; `0` when none were saved. */
  workspaceDefaultsRevision: number
}

/**
 * Applies the Workspace defaults to a Team's settings. A Team that never saved settings uses the
 * Workspace lease, take over, and acceptance criteria values; every Team sees the Workspace brief,
 * which agents receive when the Team has no brief of its own.
 *
 * @param settings - Team settings as stored, or the built-in defaults at revision 0.
 * @param defaults - Workspace defaults.
 * @returns The settings the Team uses.
 */
export function applyWorkspaceAgentDefaults(
  settings: AgentSettings,
  defaults: WorkspaceAgentDefaults,
): ResolvedAgentSettings {
  const inherited = settings.revision === 0
    ? {
        leaseMinutes: defaults.leaseMinutes,
        allowTakeoverAfterLeaseExpiry: defaults.allowTakeoverAfterLeaseExpiry,
        requireAcceptanceCriteria: defaults.requireAcceptanceCriteria,
      }
    : {}
  return {
    ...settings,
    ...inherited,
    ...(defaults.brief === undefined ? {} : { workspaceBrief: defaults.brief }),
    workspaceDefaultsRevision: defaults.revision,
  }
}

/**
 * Returns the brief agents receive for a Team: its own brief, or else the Workspace default brief.
 *
 * @param settings - Team settings with the Workspace defaults applied.
 * @returns The brief, if any.
 */
export function resolveTeamAgentBrief(settings: Pick<AgentSettings, 'brief' | 'workspaceBrief'>): string | undefined {
  return settings.brief ?? settings.workspaceBrief
}
