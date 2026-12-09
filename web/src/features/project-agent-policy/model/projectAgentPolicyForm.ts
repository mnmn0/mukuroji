import {
  AGENT_RUN_RUNTIMES,
  type AgentRunHistoryEntry,
  type AgentRunRuntime,
  type ProjectAgentPolicy,
  type UpdateProjectAgentPolicyRequest,
} from '@mukuroji/contracts'
import type { MessageKey } from '../../../shared/i18n/i18n'

/** Form values edited from one loaded revision of a Project's agent policy. */
export type ProjectAgentPolicyDraft = {
  /** Runtimes the operator ticked; empty allows every runtime. */
  allowedRuntimes: readonly AgentRunRuntime[]
}

/** One runtime the operator can allow, with its label and current state. */
export type ProjectAgentRuntimeOption = {
  /** Runtime the option stands for. */
  runtime: AgentRunRuntime
  /** Message key of the runtime's display name. */
  labelKey: MessageKey
  /** Whether the draft allows the runtime. */
  allowed: boolean
}

/** One runtime that recently finished a run on the Project, newest finish first. */
export type ProjectAgentActivityRow = {
  /** Runtime of the runs. */
  runtime: AgentRunRuntime
  /** Message key of the runtime's display name. */
  labelKey: MessageKey
  /** Agent names seen on the Project, newest first and without repeats. */
  agentNames: readonly string[]
  /** UTC ISO 8601 finish time of the newest run. */
  lastFinishedAt: string
  /** How many runs of the runtime the period holds. */
  runCount: number
}

/** Message key of each runtime's display name. */
const runtimeLabelKeys: Record<AgentRunRuntime, MessageKey> = {
  'claude-code': 'projectAgentPolicy.runtime.claudeCode',
  codex: 'projectAgentPolicy.runtime.codex',
  kiro: 'projectAgentPolicy.runtime.kiro',
  other: 'projectAgentPolicy.runtime.other',
}

/**
 * Starts a draft from the loaded policy.
 *
 * @param policy - Policy as read from the server.
 * @returns Form values that match the policy.
 */
export function createProjectAgentPolicyDraft(policy: ProjectAgentPolicy): ProjectAgentPolicyDraft {
  return { allowedRuntimes: [...policy.allowedRuntimes] }
}

/**
 * Lists every runtime with its label and whether the draft allows it.
 *
 * @param draft - Form values.
 * @returns One option per runtime, in contract order.
 */
export function listProjectAgentRuntimeOptions(
  draft: ProjectAgentPolicyDraft,
): readonly ProjectAgentRuntimeOption[] {
  return AGENT_RUN_RUNTIMES.map((runtime) => ({
    runtime,
    labelKey: runtimeLabelKeys[runtime],
    allowed: draft.allowedRuntimes.includes(runtime),
  }))
}

/**
 * Adds or removes one runtime, keeping the allowlist in contract order.
 *
 * @param draft - Form values.
 * @param runtime - Runtime the operator ticked or unticked.
 * @param allowed - Whether the runtime is now allowed.
 * @returns The next form values.
 */
export function toggleProjectAgentRuntime(
  draft: ProjectAgentPolicyDraft,
  runtime: AgentRunRuntime,
  allowed: boolean,
): ProjectAgentPolicyDraft {
  const next = new Set(draft.allowedRuntimes)
  if (allowed) next.add(runtime)
  else next.delete(runtime)
  return { allowedRuntimes: AGENT_RUN_RUNTIMES.filter((candidate) => next.has(candidate)) }
}

/**
 * Reports whether the draft differs from the loaded policy.
 *
 * @param policy - Policy as read from the server.
 * @param draft - Form values.
 * @returns Whether a save would change the policy.
 */
export function isProjectAgentPolicyDraftChanged(
  policy: ProjectAgentPolicy,
  draft: ProjectAgentPolicyDraft,
): boolean {
  return policy.allowedRuntimes.length !== draft.allowedRuntimes.length ||
    policy.allowedRuntimes.some((runtime, index) => draft.allowedRuntimes[index] !== runtime)
}

/**
 * Builds the save body of a draft against the revision it was started from.
 *
 * @param draft - Form values.
 * @param baseRevision - Revision the draft was started from.
 * @returns The request body.
 */
export function createUpdateProjectAgentPolicyRequest(
  draft: ProjectAgentPolicyDraft,
  baseRevision: number,
): UpdateProjectAgentPolicyRequest {
  return {
    expectedRevision: baseRevision,
    allowedRuntimes: AGENT_RUN_RUNTIMES.filter((runtime) => draft.allowedRuntimes.includes(runtime)),
  }
}

/**
 * Groups finished runs of one Project by runtime, so the panel can name the agents that worked on
 * it without a new server read.
 *
 * @param runs - Finished runs of the Project, as the Run history returned them.
 * @param maximumAgentNames - How many agent names each runtime keeps.
 * @returns One row per runtime, by newest finish first.
 */
export function summarizeProjectAgentActivity(
  runs: readonly AgentRunHistoryEntry[],
  maximumAgentNames = 3,
): readonly ProjectAgentActivityRow[] {
  const rows = new Map<AgentRunRuntime, { names: string[]; lastFinishedAt: string; runCount: number }>()
  for (const run of runs) {
    const finishedAt = run.finishedAt
    if (finishedAt === undefined) continue
    const row = rows.get(run.runtime)
    if (!row) {
      rows.set(run.runtime, { names: [run.agentName], lastFinishedAt: finishedAt, runCount: 1 })
      continue
    }
    row.runCount += 1
    if (Date.parse(finishedAt) > Date.parse(row.lastFinishedAt)) row.lastFinishedAt = finishedAt
    if (!row.names.includes(run.agentName)) row.names.push(run.agentName)
  }
  return [...rows.entries()]
    .map(([runtime, row]) => ({
      runtime,
      labelKey: runtimeLabelKeys[runtime],
      agentNames: row.names.slice(0, maximumAgentNames),
      lastFinishedAt: row.lastFinishedAt,
      runCount: row.runCount,
    }))
    .sort((left, right) => Date.parse(right.lastFinishedAt) - Date.parse(left.lastFinishedAt))
}

/**
 * Picks what the recent-runs list shows from its read.
 * A failed read wins over runs kept from an earlier read, so the retry action stays reachable.
 * @param read - The latest data and error of the recent-runs read.
 * @returns `error` when the latest read failed, `ready` when runs are loaded, otherwise `loading`.
 */
export function readProjectAgentActivityState(read: {
  /** Runs kept from the last successful read. */
  data: unknown
  /** Error of the latest read, if it failed. */
  error: unknown
}): 'error' | 'ready' | 'loading' {
  if (read.error) return 'error'
  return read.data ? 'ready' : 'loading'
}
