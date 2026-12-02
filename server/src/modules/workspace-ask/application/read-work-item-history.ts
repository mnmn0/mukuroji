import type { WorkspaceAskTimelineEvent } from '@mukuroji/contracts'
import type { WorkspaceAskWorkItemHistory } from './ports/workspace-ask-ports'

/** Newest Agent Runs of a Work Item read for its timeline. */
export const WORK_ITEM_HISTORY_AGENT_RUN_LIMIT = 20

/** Oldest time recorded on a Work Item that its timeline counts, in days before now. */
export const WORK_ITEM_HISTORY_EFFORT_DAYS = 365

/** Milliseconds in one day. */
const DAY_MS = 86_400_000

/** The parts of a Work Item its timeline shows. */
export type WorkItemHistoryWorkItem = {
  /** Title shown on the creation and update events, with the key when it has one. */
  title: string
  /** In-app link to the Work Item. */
  href: string
  /** Creation time. */
  createdAt: string
  /** Last update time. */
  updatedAt: string
  /** Project the Work Item is assigned to, which decides whose run costs the caller may see. */
  assignedProjectId?: string
}

/** The AI cost of one Agent Run as the caller may see it. */
export type WorkItemHistoryRunCost =
  | {
    /** The caller may not see this run's cost (ADR 0111). */
    visible: false
  }
  | {
    /** The caller may see this run's cost. */
    visible: true
    /** Estimated cost in micro USD; absent when the run has no priced usage yet. */
    estimatedCostMicroUsd?: number
    /** Whether usage past the read limit was left out of the estimate. */
    hasMore: boolean
  }

/** One Agent Run of a Work Item. */
export type WorkItemHistoryAgentRun = {
  /** Start time. */
  startedAt: string
  /** Agent name shown on the event. */
  agentName: string
  /**
   * Reads the run's cost as the caller may see it.
   *
   * @returns The visible cost, or that it is hidden.
   */
  readCost(): Promise<WorkItemHistoryRunCost>
}

/** One time record of a Team, as the timeline totals it. */
export type WorkItemHistoryTimeEntry = {
  /** Work Item the time was recorded on, if any. */
  workItemId?: string
  /** Start time. */
  startAt: string
  /** End time. */
  endAt: string
}

/** Reads a Work Item timeline needs, each evaluated with the caller's current permissions. */
export type WorkItemHistoryPorts = {
  /**
   * Reads the Work Item.
   *
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @returns The Work Item, or undefined when the caller cannot read it.
   */
  readWorkItem(teamId: string, workItemId: string): Promise<WorkItemHistoryWorkItem | undefined>
  /**
   * Lists the Work Item's newest Agent Runs.
   *
   * @param teamId - Team ID.
   * @param workItemId - Work Item ID.
   * @param assignedProjectId - Project the Work Item is assigned to, if any.
   * @param limit - Most runs.
   * @returns Runs and whether more exist.
   */
  listAgentRuns(
    teamId: string,
    workItemId: string,
    assignedProjectId: string | undefined,
    limit: number,
  ): Promise<{ runs: WorkItemHistoryAgentRun[], hasMore: boolean }>
  /**
   * Lists the Team's time records that overlap a window, in the Projects the caller can read and
   * outside Projects, recorded by any member.
   *
   * @param teamId - Team ID.
   * @param from - Window start.
   * @param to - Window end.
   * @returns The records, or undefined when the caller cannot read the Team's time records.
   */
  listTimeEntries(teamId: string, from: string, to: string): Promise<WorkItemHistoryTimeEntry[] | undefined>
  /**
   * Reads the current time.
   *
   * @returns Now.
   */
  now(): Date
}

/**
 * Minutes of a time record inside a window, rounded up as the time report rounds a record.
 *
 * @param entry - Time record.
 * @param from - Window start in epoch milliseconds.
 * @param to - Window end in epoch milliseconds.
 * @returns Minutes inside the window, 0 when the record lies outside it.
 */
function clippedMinutes(entry: WorkItemHistoryTimeEntry, from: number, to: number): number {
  const start = Math.max(Date.parse(entry.startAt), from)
  const end = Math.min(Date.parse(entry.endAt), to)
  return end > start ? Math.max(1, Math.ceil((end - start) / 60_000)) : 0
}

/**
 * Reads a Work Item's creation, last update, recorded time, and Agent Runs for its timeline
 * (ADR 0128). Time counts from the Work Item's creation, at most
 * {@link WORK_ITEM_HISTORY_EFFORT_DAYS} days back, clipped to that window. The AI cost sums only
 * the runs whose cost the caller may see, and is marked partial when a run is hidden, has no priced
 * usage yet, or has usage past its read limit.
 *
 * @param teamId - Team ID.
 * @param workItemId - Work Item ID.
 * @param ports - Reads evaluated with the caller's permissions.
 * @returns The history, or undefined when the caller cannot read the Work Item. Recorded time is
 * absent when the caller cannot read the Team's time records.
 */
export async function readWorkItemHistory(
  teamId: string,
  workItemId: string,
  ports: WorkItemHistoryPorts,
): Promise<WorkspaceAskWorkItemHistory | undefined> {
  const workItem = await ports.readWorkItem(teamId, workItemId)
  if (!workItem) return undefined
  const { title, href } = workItem
  const events: WorkspaceAskTimelineEvent[] = [{ at: workItem.createdAt, kind: 'work-item-created', title, href }]
  if (workItem.updatedAt !== workItem.createdAt) {
    events.push({ at: workItem.updatedAt, kind: 'work-item-updated', title, href })
  }

  const page = await ports.listAgentRuns(teamId, workItemId, workItem.assignedProjectId, WORK_ITEM_HISTORY_AGENT_RUN_LIMIT)
  let costMicroUsd = 0
  let costSeen = false
  let costPartial = false
  for (const run of page.runs) {
    events.push({ at: run.startedAt, kind: 'agent-run', title: run.agentName, href })
    const cost = await run.readCost()
    if (!cost.visible || cost.estimatedCostMicroUsd === undefined) {
      costPartial = true
      continue
    }
    if (cost.hasMore) costPartial = true
    costMicroUsd += cost.estimatedCostMicroUsd
    costSeen = true
  }

  const now = ports.now()
  const earliest = new Date(now.getTime() - WORK_ITEM_HISTORY_EFFORT_DAYS * DAY_MS).toISOString()
  const since = workItem.createdAt > earliest ? workItem.createdAt : earliest
  const from = Date.parse(since)
  const to = now.getTime()
  // A Work Item stamped after now (clock skew) has no window to total.
  const entries = from < to ? await ports.listTimeEntries(teamId, since, now.toISOString()) : undefined
  const matching = entries?.filter((entry) => entry.workItemId === workItemId)
  return {
    events,
    ...(matching
      ? {
        effort: {
          recordedMinutes: matching.reduce((total, entry) => total + clippedMinutes(entry, from, to), 0),
          entryCount: matching.filter((entry) => clippedMinutes(entry, from, to) > 0).length,
          since,
        },
      }
      : {}),
    agentRuns: {
      count: page.runs.length,
      ...(costSeen ? { estimatedCostUsd: costMicroUsd / 1_000_000 } : {}),
      ...(costPartial ? { costPartial: true as const } : {}),
    },
    incomplete: page.hasMore,
  }
}
