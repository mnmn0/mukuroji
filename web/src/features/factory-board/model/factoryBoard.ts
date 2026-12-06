import {
  FACTORY_BOARD_LANES,
  classifyFactoryBoardItem,
  type AgentRunRuntime,
  type AgentRunView,
  type FactoryBoardItem,
  type FactoryBoardLane,
  type FactoryBoardWorkItem,
  type TeamAgentRunBoardResponse,
} from '@mukuroji/contracts'

/** Filter value that keeps every item. */
export const FACTORY_BOARD_FILTER_ALL = 'all'

/** Project filter value that keeps Work Items without a Project. */
export const FACTORY_BOARD_FILTER_NO_PROJECT = 'none'

/** Filters the board offers; each value is {@link FACTORY_BOARD_FILTER_ALL} or a concrete choice. */
export type FactoryBoardFilters = {
  /** Runtime of the item's run. Items without a run never match a concrete runtime. */
  runtime: AgentRunRuntime | typeof FACTORY_BOARD_FILTER_ALL
  /** Member responsible for the Work Item. */
  assigneeUserId: string
  /** Assigned Project ID, or {@link FACTORY_BOARD_FILTER_NO_PROJECT} for unassigned Work Items. */
  projectId: string
}

/** Filters that keep every item. */
export const defaultFactoryBoardFilters: FactoryBoardFilters = {
  runtime: FACTORY_BOARD_FILTER_ALL,
  assigneeUserId: FACTORY_BOARD_FILTER_ALL,
  projectId: FACTORY_BOARD_FILTER_ALL,
}

/** One lane with the items it holds, in display order. */
export type FactoryBoardLaneGroup = {
  /** Lane. */
  lane: FactoryBoardLane
  /** Items in the lane. */
  items: FactoryBoardItem[]
}

/** Lanes whose runs need a person, in the order the board lists them first. */
export const FACTORY_BOARD_ATTENTION_LANES = ['decision', 'stalled', 'failed'] as const satisfies readonly FactoryBoardLane[]

/** Lane of a run that needs a person: a decision, an expired lease, or a failure. */
export type FactoryBoardAttentionLane = (typeof FACTORY_BOARD_ATTENTION_LANES)[number]

/** One run that needs a person, with the lane that says why. */
export type FactoryBoardAttentionEntry = {
  /** Board item of the run. */
  item: FactoryBoardItem
  /** Why the run needs a person. */
  lane: FactoryBoardAttentionLane
}

/** One assignee the filter can offer. */
export type FactoryBoardAssigneeOption = {
  /** Member ID the filter compares with. */
  userId: string
  /** Name to show for the member. */
  label: string
}

/** Choices the filters can offer, taken from the loaded items. */
export type FactoryBoardFilterOptions = {
  /** Runtimes of the loaded runs, in contract order. */
  runtimes: AgentRunRuntime[]
  /** Assignees of the loaded Work Items, sorted by label. */
  assignees: FactoryBoardAssigneeOption[]
  /** Assigned Projects of the loaded Work Items, sorted. */
  projectIds: string[]
  /** Whether a loaded Work Item has no Project. */
  hasUnassignedProject: boolean
}

/** Runtimes in the order the filter lists them. */
const runtimeOrder: readonly AgentRunRuntime[] = ['claude-code', 'codex', 'kiro', 'other']

/**
 * Reads the time an item last changed, used to put the newest items first in finished lanes.
 *
 * @param item - Board item.
 * @returns Milliseconds since the epoch.
 */
function readLatestActivity(item: FactoryBoardItem): number {
  const times = [item.run?.finishedAt, item.run?.lastHeartbeatAt, item.latestReport?.createdAt]
    .flatMap((value) => value === undefined ? [] : [Date.parse(value)])
  return times.length === 0 ? 0 : Math.max(...times)
}

/**
 * Compares two items of one lane: leases that expire first lead the active lanes, the newest change
 * leads the others, and the title breaks ties so the order is stable.
 *
 * @param lane - Lane both items belong to.
 * @param left - First item.
 * @param right - Second item.
 * @returns Negative when `left` comes first.
 */
function compareLaneItems(lane: FactoryBoardLane, left: FactoryBoardItem, right: FactoryBoardItem): number {
  const byTitle = left.workItem.title.localeCompare(right.workItem.title) || left.workItem.id.localeCompare(right.workItem.id)
  if (lane === 'processing' || lane === 'stalled') {
    return Date.parse(left.run?.leaseExpiresAt ?? '') - Date.parse(right.run?.leaseExpiresAt ?? '') || byTitle
  }
  if (lane === 'no-run') return byTitle
  return readLatestActivity(right) - readLatestActivity(left) || byTitle
}

/**
 * Places items in their lanes at a given time with the shared contract rule, dropping items that
 * belong to no lane any more.
 *
 * @param items - Board items.
 * @param now - Time the lanes are evaluated at.
 * @returns Every lane in display order, including empty ones.
 */
export function groupFactoryBoardItems(items: readonly FactoryBoardItem[], now: Date): FactoryBoardLaneGroup[] {
  const groups = new Map<FactoryBoardLane, FactoryBoardItem[]>(FACTORY_BOARD_LANES.map((lane) => [lane, []]))
  for (const item of items) {
    const lane = classifyFactoryBoardItem(item, now)
    if (lane !== undefined) groups.get(lane)?.push(item)
  }
  return FACTORY_BOARD_LANES.map((lane) => ({
    lane,
    items: [...(groups.get(lane) ?? [])].sort((left, right) => compareLaneItems(lane, left, right)),
  }))
}

/**
 * Lists the runs that need a person at a given time: runs waiting for a decision first, then stalled
 * runs, then failed runs, each lane in its board order.
 *
 * @param items - Board items.
 * @param now - Time the lanes are evaluated at, normally the board's read time.
 * @returns Runs that need a person, in display order.
 */
export function listFactoryBoardAttention(items: readonly FactoryBoardItem[], now: Date): FactoryBoardAttentionEntry[] {
  const groups = groupFactoryBoardItems(items, now)
  return FACTORY_BOARD_ATTENTION_LANES.flatMap((lane) =>
    (groups.find((group) => group.lane === lane)?.items ?? []).map((item) => ({ item, lane })))
}

/**
 * Keeps the items that match every filter.
 *
 * @param items - Board items.
 * @param filters - Selected filters.
 * @returns Matching items in their original order.
 */
export function filterFactoryBoardItems(items: readonly FactoryBoardItem[], filters: FactoryBoardFilters): FactoryBoardItem[] {
  return items.filter((item) =>
    (filters.runtime === FACTORY_BOARD_FILTER_ALL || item.run?.runtime === filters.runtime) &&
    (filters.assigneeUserId === FACTORY_BOARD_FILTER_ALL || item.workItem.assigneeUserId === filters.assigneeUserId) &&
    (filters.projectId === FACTORY_BOARD_FILTER_ALL ||
      (filters.projectId === FACTORY_BOARD_FILTER_NO_PROJECT
        ? item.workItem.assignedProjectId === undefined
        : item.workItem.assignedProjectId === filters.projectId)))
}

/**
 * Reads the name to show for a Work Item's assignee: the profile name, then the email address, then
 * the member ID when the server could not read the profile.
 *
 * @param workItem - Work Item facts of a board item.
 * @returns Assignee label.
 */
export function readFactoryBoardAssigneeLabel(workItem: FactoryBoardWorkItem): string {
  return workItem.assigneeName ?? workItem.assigneeEmail ?? workItem.assigneeUserId
}

/**
 * Lists the filter choices present in the loaded items, plus the choices currently selected.
 *
 * A refresh can remove the last item of a selected choice. Keeping that choice listed lets its select
 * keep showing the filter that is still applied, instead of falling back to a different label.
 *
 * @param items - Board items.
 * @param selected - Filters in effect; their concrete choices are always listed.
 * @returns Runtime, assignee, and Project choices.
 */
export function readFactoryBoardFilterOptions(
  items: readonly FactoryBoardItem[],
  selected: FactoryBoardFilters = defaultFactoryBoardFilters,
): FactoryBoardFilterOptions {
  const runtimes = new Set(items.flatMap((item) => item.run ? [item.run.runtime] : []))
  if (selected.runtime !== FACTORY_BOARD_FILTER_ALL) runtimes.add(selected.runtime)
  const assignees = new Map(items.map((item) => [item.workItem.assigneeUserId, readFactoryBoardAssigneeLabel(item.workItem)]))
  if (selected.assigneeUserId !== FACTORY_BOARD_FILTER_ALL && !assignees.has(selected.assigneeUserId)) {
    assignees.set(selected.assigneeUserId, selected.assigneeUserId)
  }
  const labelCounts = new Map<string, number>()
  for (const label of assignees.values()) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
  const projectIds = new Set(items.flatMap((item) => item.workItem.assignedProjectId === undefined ? [] : [item.workItem.assignedProjectId]))
  const selectsProject = selected.projectId !== FACTORY_BOARD_FILTER_ALL && selected.projectId !== FACTORY_BOARD_FILTER_NO_PROJECT
  if (selectsProject) projectIds.add(selected.projectId)
  return {
    runtimes: runtimeOrder.filter((runtime) => runtimes.has(runtime)),
    assignees: [...assignees]
      // Members who share a name are told apart by their ID, which the filter compares anyway.
      .map(([userId, label]) => ({ userId, label: labelCounts.get(label) === 1 || label === userId ? label : `${label} (${userId})` }))
      .sort((left, right) => left.label.localeCompare(right.label) || left.userId.localeCompare(right.userId)),
    projectIds: [...projectIds].sort(),
    hasUnassignedProject: selected.projectId === FACTORY_BOARD_FILTER_NO_PROJECT ||
      items.some((item) => item.workItem.assignedProjectId === undefined),
  }
}

/**
 * Reads the whole minutes until an active run's lease expires.
 *
 * @param leaseExpiresAt - Lease expiry time.
 * @param now - Reference time.
 * @returns Minutes left, rounded up; zero or negative once expired, rounded toward the past.
 */
export function readLeaseMinutesRemaining(leaseExpiresAt: string, now: Date): number {
  const milliseconds = Date.parse(leaseExpiresAt) - now.getTime()
  return milliseconds > 0 ? Math.ceil(milliseconds / 60_000) : Math.floor(milliseconds / 60_000)
}

/**
 * Checks whether the server stopped any read early, so the board must say it may be incomplete.
 *
 * @param board - Board response.
 * @returns True when a read bound was reached.
 */
export function isFactoryBoardIncomplete(board: Pick<TeamAgentRunBoardResponse, 'activeRunsHasMore' | 'finishedRunsHasMore' | 'startedWorkItemsHasMore'>): boolean {
  return board.activeRunsHasMore || board.finishedRunsHasMore || board.startedWorkItemsHasMore
}

/**
 * Combines the pages of a board read with continuation tokens into one board. The server evaluates
 * every later page at the first page's read time, so the first page's `generatedAt` holds for every
 * item; the last page tells which sources are still unread and how to continue. A Work
 * Item that appears on more than one page keeps its first, freshest-read entry.
 *
 * @param pages - Pages in read order; the first page has no continuation input.
 * @returns The combined board, or undefined before the first page loads.
 */
export function mergeFactoryBoardPages(pages: readonly TeamAgentRunBoardResponse[]): TeamAgentRunBoardResponse | undefined {
  const [first] = pages
  const last = pages.at(-1)
  if (!first || !last) return undefined
  const seen = new Set<string>()
  const items: FactoryBoardItem[] = []
  for (const page of pages) {
    for (const item of page.items) {
      if (seen.has(item.workItem.id)) continue
      seen.add(item.workItem.id)
      items.push(item)
    }
  }
  return {
    generatedAt: first.generatedAt,
    items,
    activeRunsHasMore: last.activeRunsHasMore,
    finishedRunsHasMore: last.finishedRunsHasMore,
    startedWorkItemsHasMore: last.startedWorkItemsHasMore,
    ...(last.continuation === undefined ? {} : { continuation: last.continuation }),
  }
}

/**
 * Puts a run returned by a committed release in place of the same run on a loaded board, so the
 * board shows the release even when reading it again fails.
 *
 * @param board - Loaded board, if any.
 * @param released - Run returned by the release.
 * @returns The board with the run replaced, or the board unchanged when it does not show that run.
 */
export function applyReleasedRunToBoard(
  board: TeamAgentRunBoardResponse | undefined,
  released: AgentRunView,
): TeamAgentRunBoardResponse | undefined {
  if (!board?.items.some((item) => item.run?.runId === released.runId)) return board
  return {
    ...board,
    items: board.items.map((item) => item.run?.runId === released.runId ? { ...item, run: released } : item),
  }
}
