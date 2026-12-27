import type {
  PlanningSnapshot,
  PlanningWorkItemSummary,
  WorkItemDependencyEndpoint,
  WorkItemScheduleDependency,
  WorkItemScheduleDependencyPatch,
} from '@mukuroji/contracts'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useSWRConfig } from 'swr'
import type { CurrentUser } from '../../../auth/api'
import {
  canManagePlanningWorkItemDependencyEndpoint,
  createPlanningAccessSnapshot,
} from '../../../planning/model/permissions'
import { getPlanningSnapshot } from '../../../planning/api/snapshot'
import { createWorkItemDependencyMutationController } from '../../../planning/mutations/createWorkItemDependencyMutationController'
import { keepViewerTeamGrants, usePlanningSnapshot } from '../../../planning/queries/usePlanningSnapshot'
import type { ProjectDirectoryTeam, ProjectMemberRole } from '../../../projects/api'
import { ProjectDirectoryApiError } from '../../../projects/api/errors'
import { usePlanningProjectRoles } from '../../../projects/queries/useProjectMembers'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import type { MessageKey } from '../../../shared/i18n/i18n'
import { resolveCurrentUserProjectKey } from '../../../tasks/model/taskRoute'
import type { WorkItemDependencyCreateDraft } from '../../../work-items/model/workItemDependencies'

/** Options of {@link usePlanDependencies}. */
export type UsePlanDependenciesOptions = {
  /** Session bearer token. */
  accessToken?: string
  /** Whether the dependencies may be read. */
  enabled: boolean
  /** Whether the viewer may change the plan at all; without it the dependencies are read-only. */
  editable: boolean
  /** Signed-in user, whose endpoint authority is checked before every change. */
  user?: CurrentUser
  /** Teams of the Workspace with their Projects. */
  teams: readonly ProjectDirectoryTeam[]
  /** Applies the Workspace's session handling to one API request. */
  guardEnterpriseSession: <Result>(request: Promise<Result>) => Promise<Result>
  /** Translation function. */
  t: (key: MessageKey) => string
}

/** Dependency graph of the plan and the changes the viewer may make to it. */
export type PlanDependencies = {
  /** Planning snapshot that holds the graph, once read. */
  snapshot?: PlanningSnapshot
  /** Whether the first read is still running. */
  isLoading: boolean
  /** Error of the latest read of the snapshot, if it failed; an older read's failure is not kept. */
  error: unknown
  /**
   * Whether the graph is being read again after the plan changed. Until it is read, the graph
   * held may judge the new dates and statuses by the old ones, so it is not to be shown.
   */
  stale: boolean
  /**
   * Errors of every read here, the viewer's Project roles included, for the page's session
   * handling. Without the roles the dependencies stay readable, and only changing them is held.
   */
  sessionErrors: unknown[]
  /**
   * Whether the viewer's role in some Project could not be read for a reason other than being
   * refused, so changes there are held until the roles are read again.
   */
  rolesUnavailable: boolean
  /** Reads the snapshot and the roles again; a read that ends this way also ends {@link stale}. */
  retry: () => void
  /**
   * Reads the snapshot again after the plan changed, and settles once it is read. The graph stays
   * {@link stale} until this read, and the lines' read passed with it, have both settled.
   */
  refresh: (linesRead?: Promise<unknown>) => Promise<void>
  /** Opens a Work Item the dependency list names, also one that is not a line of the plan. */
  onOpenEndpoint?: (workItem: PlanningWorkItemSummary) => void
  /** Tells whether the viewer may change dependencies that touch an endpoint. */
  canManageEndpoint: (endpoint: WorkItemDependencyEndpoint) => boolean
  /** Creates a dependency, when the viewer may change the plan. */
  onCreate?: (input: WorkItemDependencyCreateDraft) => Promise<void>
  /** Deletes a dependency, when the viewer may change the plan. */
  onDelete?: (dependency: WorkItemScheduleDependency) => Promise<void>
  /** Changes a dependency's rule, when the viewer may change the plan. */
  onUpdate?: (dependency: WorkItemScheduleDependency, patch: WorkItemScheduleDependencyPatch) => Promise<void>
}

/** Outcome of the latest read of the graph started by the plan. */
type LatestPlanGraphRead = {
  /** Access token the read was made with, when one has been made. */
  token?: string
  /** Whether a read started by the plan has settled. */
  settled: boolean
  /** Failure of that read, or nothing when it succeeded. */
  error: unknown
}

/** Roles used before the viewer's Project roles are read. */
const emptyProjectRoles: Readonly<Record<string, ProjectMemberRole>> = {}

/**
 * Reads the Work Item dependency graph for the plan and offers the same changes the Work Item
 * list offered: creating, changing, and deleting a dependency, each checked against the
 * viewer's authority over both of its Work Items.
 *
 * @param options - Session, viewer, Teams, and whether the plan may be changed.
 * @returns The graph, its load state, and the changes allowed.
 */
export function usePlanDependencies({
  accessToken,
  enabled,
  editable,
  user,
  teams,
  guardEnterpriseSession,
  t,
}: UsePlanDependenciesOptions): PlanDependencies {
  // Every read of the graph started here, the cache's own (the first one and those on focus) and
  // those after a change, gets the next number. Only the latest read's outcome is the error shown:
  // the cache keeps the failure of an older read that ends late, and a failure stays after a later
  // read succeeds, so neither is read from the cache once a read started here has settled. Until
  // then the cache's error is shown, as a read shared with another screen fails there.
  // The outcome is kept with the token it was read with, so a failure read with another session's
  // token is not shown for this one.
  const latestReadRef = useRef(0)
  const [latestRead, setLatestRead] = useState<LatestPlanGraphRead>({ settled: false, error: undefined })
  /**
   * Reads the graph as the latest read, and records its outcome only while no read started after
   * it.
   *
   * @param read - Read of the snapshot.
   * @returns The snapshot read.
   */
  const runRead = useCallback(async (read: () => Promise<PlanningSnapshot>): Promise<PlanningSnapshot> => {
    latestReadRef.current += 1
    const readNumber = latestReadRef.current
    try {
      const next = await read()
      if (latestReadRef.current === readNumber) setLatestRead({ token: accessToken, settled: true, error: undefined })
      return next
    } catch (error) {
      if (latestReadRef.current === readNumber) setLatestRead({ token: accessToken, settled: true, error })
      throw error
    }
  }, [accessToken])
  const shownRead = latestRead.token === accessToken ? latestRead : undefined
  const planning = usePlanningSnapshot(accessToken, enabled, undefined, { runRead })
  const projectScopes = useMemo(
    () => teams.flatMap((team) => team.projects.map((project) => ({ teamId: team.id, projectId: project.id }))),
    [teams],
  )
  const roles = usePlanningProjectRoles(
    accessToken,
    resolveCurrentUserProjectKey(user),
    projectScopes,
    enabled && Boolean(user),
  )
  const [mutationRequestRunner] = useState(() => createMutationRequestRunner())
  const snapshot = planning.data
  const projectRoles = roles.data?.roles ?? emptyProjectRoles
  const planningAccess = useMemo(
    () => createPlanningAccessSnapshot(teams, projectRoles, snapshot?.viewerTeamGrants),
    [projectRoles, snapshot?.viewerTeamGrants, teams],
  )
  const { mutate: mutateCache } = useSWRConfig()
  const planningKey = planning.key
  /**
   * Writes a snapshot into the cache entry of the session this render reads with, or reads that
   * entry again when called without one. A change or read answered after the session changed so
   * writes into the old session's entry, never into the new one's. A change answered late does not
   * replace a graph of its revision or a later one: that graph was read after the change was saved.
   *
   * @param data - Snapshot to write, keeping the cached viewer Team grants; none reads again.
   * @param options - Whether to read again after writing.
   * @returns The cached snapshot after the write.
   */
  const writePlanning = useCallback(async (data?: PlanningSnapshot, options?: { revalidate: boolean }) => {
    if (!planningKey) return undefined
    if (data === undefined) return mutateCache(planningKey)
    return mutateCache<PlanningSnapshot>(
      planningKey,
      (current) => current && current.revision >= data.revision ? current : keepViewerTeamGrants(data, current),
      options,
    )
  }, [mutateCache, planningKey])
  const controller = createWorkItemDependencyMutationController({
    accessToken,
    guardEnterpriseSession,
    mutationRequestRunner,
    planningAccess,
    planningSnapshot: snapshot,
    t,
    user,
    mutatePlanning: writePlanning,
  })
  const canChange = editable && Boolean(snapshot) && Boolean(accessToken)
  // Each read of the graph after a change gets the next generation. Only the latest one ends the
  // stale state or shows its failure, so an older read that hangs or ends late, well or badly,
  // neither holds the graph away nor hides the latest one.
  const latestRefreshRef = useRef(0)
  const [refreshGenerations, setRefreshGenerations] = useState({ latest: 0, settled: 0 })
  // The lines' read of the latest change, until it settles. A read again started from the
  // dependency list has no lines of its own, so it waits for these before the graph shows.
  const pendingLinesReadRef = useRef<Promise<unknown> | undefined>(undefined)
  /**
   * Reads the dependency graph again after the plan changed, and marks the graph held as stale
   * until the latest such read settles together with the lines' read passed with it. The graph
   * is read outside the cache's own revalidation, so only the latest change's snapshot reaches
   * it, and only while the cache started no read after it; its failure is shown only while no
   * later read started. It stays the same function
   * between renders, so the plan's change hooks that take it keep their callbacks.
   *
   * @param linesRead - Read of the plan's lines started for the same change, if any.
   * @returns A promise that settles once the graph is read.
   */
  const refresh = useCallback(async (linesRead?: Promise<unknown>) => {
    latestRefreshRef.current += 1
    const generation = latestRefreshRef.current
    /** Tells whether this read is still the latest read of the graph after a change. */
    const isLatest = () => latestRefreshRef.current === generation
    setRefreshGenerations((current) => ({ ...current, latest: generation }))
    if (linesRead) {
      pendingLinesReadRef.current = linesRead
      void linesRead.catch(() => undefined).finally(() => {
        if (pendingLinesReadRef.current === linesRead) pendingLinesReadRef.current = undefined
      })
    }
    const lines = linesRead ?? pendingLinesReadRef.current
    // The number this read gets: a read the cache starts after it, on focus, reads a newer graph,
    // so this one's snapshot is then not written over it.
    const readNumber = latestReadRef.current + 1
    const graphRead = accessToken ? runRead(() => getPlanningSnapshot(accessToken)) : Promise.resolve(undefined)
    try {
      // A graph read ahead of the lines would judge the old bars by the new graph, so the lines
      // are waited for as well before the graph shows again.
      await Promise.allSettled([graphRead, lines])
      const next = await graphRead
      if (isLatest() && next && planningKey) {
        // A read the cache started after this one may still be running, so the graph is read
        // once more through the cache instead, and shows again once that read is in.
        // A dependency change saved while this read ran writes its own, newer graph, so a graph of an
        // older revision is not written over it.
        if (latestReadRef.current === readNumber) {
          await mutateCache<PlanningSnapshot>(
            planningKey,
            (current) => current && current.revision > next.revision ? current : keepViewerTeamGrants(next, current),
            { revalidate: false },
          )
        }
        else await mutateCache(planningKey).catch(() => undefined)
      }
    } finally {
      if (isLatest()) setRefreshGenerations((current) => ({ ...current, settled: generation }))
    }
  }, [accessToken, mutateCache, planningKey, runRead])

  /**
   * Wraps a dependency change so that, once it is saved, its graph is the latest one: the failure
   * of an earlier read no longer shows, and a read started before it that ends late is ignored.
   * A read after another change of the plan started while this one was on its way leaves the
   * reads as they are.
   *
   * @param change - Change sent to the server, which writes the graph it answers into the cache.
   * @returns The same change, which then ends the reads before it.
   */
  const endReadsOnChange = <Args extends unknown[]>(change: (...args: Args) => Promise<void>) =>
    async (...args: Args): Promise<void> => {
      // A read after another change of the plan, such as a schedule change saved while this one was
      // on its way, judges dates newer than this change's graph, so its outcome and its failure
      // are kept. A failed read of the cache's own, on focus, is not about newer dates and ends.
      const refreshBefore = latestRefreshRef.current
      await change(...args)
      if (latestRefreshRef.current !== refreshBefore) return
      latestReadRef.current += 1
      setLatestRead({ token: accessToken, settled: true, error: undefined })
    }

  return {
    ...(snapshot ? { snapshot } : {}),
    isLoading: planning.isLoading,
    error: shownRead?.settled ? shownRead.error : planning.error,
    stale: refreshGenerations.latest !== refreshGenerations.settled,
    sessionErrors: [shownRead?.error, planning.error, roles.error, ...(roles.data?.errors ?? [])],
    // A system administrator may change any dependency without a Project role, and a viewer who
    // may not change the plan has nothing held, so only the others are told about missing roles.
    rolesUnavailable: editable && !user?.isSystemAdmin
      && [roles.error, ...(roles.data?.errors ?? [])].some(isUnavailableRoleRead),
    retry: () => {
      // The read again counts as the latest one after a change, so it ends the stale state too.
      void refresh().catch(() => undefined)
      void roles.mutate()
    },
    refresh,
    canManageEndpoint: (endpoint) => editable && canManagePlanningWorkItemDependencyEndpoint(
      user,
      endpoint,
      snapshot?.workItems ?? [],
      planningAccess,
    ),
    ...(canChange
      ? {
          onCreate: endReadsOnChange(controller.create),
          onDelete: endReadsOnChange(controller.delete),
          onUpdate: endReadsOnChange(controller.update),
        }
      : {}),
  }
}

/**
 * Tells whether a failed read of Project roles is a failure to retry, not a refusal. A refused
 * read means the viewer is not a member there, so the dependencies stay read-only as they should.
 *
 * @param error - Error of the read, if any.
 * @returns Whether the read failed for another reason.
 */
function isUnavailableRoleRead(error: unknown): boolean {
  if (error === undefined || error === null) return false
  return !(error instanceof ProjectDirectoryApiError && (error.status === 403 || error.status === 404))
}
