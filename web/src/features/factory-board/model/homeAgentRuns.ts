import {
  classifyFactoryBoardItem,
  type AgentRunView,
  type FactoryBoardItem,
  type FactoryBoardLane,
  type FactoryBoardWorkItem,
  type TeamAgentRunBoardResponse,
} from '@mukuroji/contracts'

/** Lanes of an active run that Home lists under "agents at work". */
export type HomeAgentRunLane = Extract<FactoryBoardLane, 'processing' | 'decision' | 'stalled'>

/** One active agent run on a Work Item the member is responsible for. */
export type HomeAgentRun = {
  /** Stable row key. */
  id: string
  /** Team that owns the Work Item. */
  teamId: string
  /** Work Item the agent works on. */
  workItem: FactoryBoardWorkItem
  /** The active run. */
  run: AgentRunView
  /** Where the run stands: working, waiting for a decision, or stalled. */
  lane: HomeAgentRunLane
  /** Time the run's board was read, used to measure how long the run has been going. */
  readAt: string
}

/** One Team's Factory board read for Home. */
export type HomeAgentRunBoard = {
  /** Team the board belongs to. */
  teamId: string
  /** The board response. */
  board: TeamAgentRunBoardResponse
}

/** Order of the lanes on Home: runs that need the member first. */
const laneOrder: readonly HomeAgentRunLane[] = ['decision', 'stalled', 'processing']

/**
 * Picks the active agent runs on Work Items the member is responsible for.
 *
 * Runs that wait for a decision come first, then stalled runs, then the ones working. Within a lane,
 * the run started earliest comes first. A Work Item that appears on more than one board page is
 * listed once.
 *
 * @param boards - Factory boards of the Teams the member has Work Items in.
 * @param identityAliases - The member's user identifiers (username, email, subject).
 * @returns Active runs in display order.
 */
export function createHomeAgentRuns(
  boards: readonly HomeAgentRunBoard[],
  identityAliases: readonly string[],
): HomeAgentRun[] {
  const aliases = new Set(identityAliases.map((alias) => alias.trim().toLowerCase()).filter(Boolean))
  const runs = new Map<string, HomeAgentRun>()
  for (const { teamId, board } of boards) {
    const now = new Date(board.generatedAt)
    for (const item of board.items) {
      const row = createHomeAgentRun(teamId, item, board.generatedAt, now, aliases)
      if (row && !runs.has(row.id)) runs.set(row.id, row)
    }
  }
  return [...runs.values()].sort((left, right) =>
    laneOrder.indexOf(left.lane) - laneOrder.indexOf(right.lane) ||
    Date.parse(left.run.startedAt) - Date.parse(right.run.startedAt))
}

/**
 * Says how long a run has been going, in whole minutes.
 *
 * @param run - Active run.
 * @param now - Time to measure up to.
 * @returns Minutes since the run started, never negative.
 */
export function getHomeAgentRunMinutes(run: Pick<AgentRunView, 'startedAt'>, now: Date): number {
  const started = Date.parse(run.startedAt)
  if (Number.isNaN(started)) return 0
  return Math.max(0, Math.floor((now.getTime() - started) / 60_000))
}

/**
 * Wraps one board item in a Home row when its run is active and the member is responsible for it.
 *
 * @param teamId - Team of the board.
 * @param item - Board item.
 * @param readAt - Time the board was read, as sent by the server.
 * @param now - Time the board was read, used to place the item in its lane.
 * @param aliases - The member's lower-cased identifiers.
 * @returns The row, or undefined when the item is not listed on Home.
 */
function createHomeAgentRun(
  teamId: string,
  item: FactoryBoardItem,
  readAt: string,
  now: Date,
  aliases: ReadonlySet<string>,
): HomeAgentRun | undefined {
  const { run, workItem } = item
  if (!run || run.state !== 'active') return undefined
  const assignee = [workItem.assigneeUserId, workItem.assigneeEmail]
    .some((value) => value !== undefined && aliases.has(value.trim().toLowerCase()))
  if (!assignee) return undefined
  const lane = classifyFactoryBoardItem(item, now)
  if (lane !== 'processing' && lane !== 'decision' && lane !== 'stalled') return undefined
  return { id: `${teamId}:${workItem.id}`, teamId, workItem, run, lane, readAt }
}
