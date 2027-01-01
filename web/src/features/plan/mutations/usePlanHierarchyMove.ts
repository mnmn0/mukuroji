import type { CanonicalWorkItem } from '@mukuroji/contracts'
import { useCallback, useRef, useState } from 'react'
import { useSWRConfig } from 'swr'
import { isWorkItemRelationGraphConflict } from '../../../issues/model/teamIssueDisplay'
import { createTeamIssueDetailKey } from '../../../issues/queries/useWorkItems'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { replaceWorkItemParent } from '../../../work-items/api'
import {
  planWorkItemHierarchyMove,
  type WorkItemHierarchyMoveBlockReason,
  type WorkItemHierarchyMoveDirection,
} from '../../../work-items/model/workItemHierarchy'
import { useTeamWorkItemHierarchiesRefresh } from '../../../work-items/queries/useTeamWorkItemHierarchies'
import type { PlanTeamHierarchy } from '../model/planRows'

/** Message shown for each reason a move cannot be made. */
const blockMessageKeys = {
  'not-in-hierarchy': 'issues.outline.move.not-in-hierarchy',
  'parent-hidden': 'issues.outline.move.parent-hidden',
  'no-previous-sibling': 'issues.outline.move.no-previous-sibling',
  'no-next-sibling': 'issues.outline.move.no-next-sibling',
  'top-level': 'issues.outline.move.top-level',
  'rank-exhausted': 'issues.outline.move.rank-exhausted',
} satisfies Record<WorkItemHierarchyMoveBlockReason, MessageKey>

/** Options of {@link usePlanHierarchyMove}. */
export type PlanHierarchyMoveOptions = {
  /** Bearer token of the current session; without it no move is sent. */
  accessToken: string | undefined
  /** Applies the enterprise-session policy to one request. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Finds the whole hierarchy of a Team as the plan read it. */
  hierarchyFor: ((teamId: string) => PlanTeamHierarchy | undefined) | undefined
  /** Reads the plan, its hierarchy included, again; settles once it is read. */
  refresh: () => Promise<void>
  /** Resolves localized labels. */
  t: (key: MessageKey) => string
}

/** Indent, outdent, and sibling moves of plan lines in their Team's WBS. */
export type PlanHierarchyMove = {
  /**
   * Plans and saves one move of a Work Item in its Team's hierarchy, then reads the plan again.
   * Settles with whether the Work Item moved; why it did not is shown in {@link message}.
   */
  move: (workItem: CanonicalWorkItem, direction: WorkItemHierarchyMoveDirection) => Promise<boolean>
  /** Whether a move is being saved; another one waits until it is done. */
  pending: boolean
  /** Outcome of the last move, read out to the person. */
  message: string | undefined
}

/**
 * Moves plan lines in their Team's WBS, one at a time.
 *
 * A move is planned on the whole hierarchy of the Work Item's Team, Work Items the plan hides
 * included, and saved against the revision that hierarchy was read at, so a hierarchy someone
 * else changed meanwhile is refused instead of being overwritten.
 *
 * @param options - Session, the plan's hierarchy, and how the plan is read again.
 * @returns The move, whether one is being saved, and the last outcome.
 */
export function usePlanHierarchyMove({
  accessToken,
  guardEnterpriseSession,
  hierarchyFor,
  refresh,
  t,
}: PlanHierarchyMoveOptions): PlanHierarchyMove {
  const [runner] = useState(() => createMutationRequestRunner())
  const { mutate } = useSWRConfig()
  const refreshHierarchies = useTeamWorkItemHierarchiesRefresh()
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState<string>()
  // Held outside state as well, so a key held down sends one move, not one per repeat.
  const pendingRef = useRef(false)

  /**
   * Moves one Work Item in its Team's WBS, then reads the plan and the hierarchy again.
   *
   * @param workItem - Work Item of the line to move.
   * @param direction - Indent, outdent, or a move among its siblings.
   * @returns Whether the move was saved.
   */
  const move = useCallback(async (workItem: CanonicalWorkItem, direction: WorkItemHierarchyMoveDirection) => {
    const hierarchy = hierarchyFor?.(workItem.teamId)
    if (!accessToken || !hierarchy || pendingRef.current) return false
    const plan = planWorkItemHierarchyMove(hierarchy.nodes, workItem.id, direction)
    if (!plan.ok) {
      setMessage(t(blockMessageKeys[plan.reason]))
      return false
    }
    pendingRef.current = true
    setPending(true)
    setMessage(undefined)
    const placement = { parentWorkItemId: plan.parentWorkItemId, hierarchyRank: plan.hierarchyRank }
    try {
      await guardEnterpriseSession(runner.run(
        `plan:hierarchy:move:${workItem.teamId}:${workItem.id}`,
        JSON.stringify([hierarchy.graphRevision, placement]),
        (context) => replaceWorkItemParent(
          workItem.teamId,
          workItem.id,
          accessToken,
          { ...placement, expectedGraphRevision: hierarchy.graphRevision },
          context,
        ),
      ))
      setMessage(t('issues.outline.moved').replace('{title}', workItem.title))
      return true
    } catch (error) {
      setMessage(isWorkItemRelationGraphConflict(error)
        ? t('issues.error.conflict')
        : error instanceof Error && error.message ? error.message : t('issues.outline.move.failed'))
      return false
    } finally {
      // A refused move is often a hierarchy someone else changed, so both outcomes read it again.
      await refresh().catch(() => undefined)
      // The plan may have left this scope meanwhile, and a scope no longer shown is not read again
      // by the refresh above, so the hierarchy the move was planned on is read into its own entry.
      await refreshHierarchies(accessToken, hierarchy.readTeamIds).catch(() => undefined)
      // The plan does not show the Work Item's detail, so its cached detail is cleared: opening it
      // next reads the new parent and graph revision instead of the copy from before the move.
      await mutate(createTeamIssueDetailKey(accessToken, workItem.teamId, workItem.id), undefined, { revalidate: true })
        .catch(() => undefined)
      pendingRef.current = false
      setPending(false)
    }
  }, [accessToken, guardEnterpriseSession, hierarchyFor, mutate, refresh, refreshHierarchies, runner, t])

  return { move, pending, message }
}
