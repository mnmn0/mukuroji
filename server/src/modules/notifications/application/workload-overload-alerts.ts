/**
 * A member whose Workspace-wide allocation exceeds their capacity in one week, with the managers
 * of one Team the member works in (ADR 0135).
 */
export type ScheduledWorkloadOverload = {
  /** Team whose managers are told. */
  teamId: string
  /** Lower-case member key of the overloaded member. */
  memberKey: string
  /** Display name of the member, when a workload profile holds one. */
  displayName?: string
  /** Inclusive first date of the overloaded week, in `YYYY-MM-DD` form. */
  weekStart: string
  /** Workspace-wide allocation as a percentage of capacity; more than 100. */
  utilizationPercent: number
  /** Lower-case member keys of the Team's managers. */
  managerMemberKeys: readonly string[]
}

/** Reads the weeks in which members are allocated beyond their capacity. */
export type ScheduledWorkloadOverloadReader = {
  /**
   * Lists the overloaded members of a Workspace in the coming weeks.
   *
   * @param workspaceId - Workspace to read.
   * @param now - Schedule execution instant.
   * @returns One entry per Team, member, and week, ordered by Team, member, and week.
   */
  listOverloads(workspaceId: string, now: Date): Promise<ScheduledWorkloadOverload[]>
}

/** One overloaded week to tell a Team's managers about. */
export type WorkloadOverloadAlertCandidate = ScheduledWorkloadOverload & {
  /** Workspace of the member. */
  workspaceId: string
  /** Managers to notify, unique and sorted. */
  recipientMemberKeys: string[]
}

/**
 * Chooses the overloaded weeks to tell Team managers about. A week whose Team has no manager is
 * left out, because nobody could act on it.
 *
 * @param workspaceId - Workspace of the overloads.
 * @param overloads - Overloaded weeks read for the Workspace.
 * @returns One candidate per Team, member, and week with at least one manager.
 */
export function evaluateWorkloadOverloadAlerts(
  workspaceId: string,
  overloads: readonly ScheduledWorkloadOverload[],
): WorkloadOverloadAlertCandidate[] {
  return overloads.flatMap((overload) => {
    if (overload.utilizationPercent <= 100) return []
    const recipientMemberKeys = [...new Set(overload.managerMemberKeys.map((key) => key.toLowerCase()))].sort()
    if (recipientMemberKeys.length === 0) return []
    return [{ ...overload, memberKey: overload.memberKey.toLowerCase(), workspaceId, recipientMemberKeys }]
  })
}
