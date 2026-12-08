import type { ProjectRetrospectiveEvidence } from '@mukuroji/contracts'
import { useEffect, useMemo, useState } from 'react'
import useSWR, { unstable_serialize, useSWRConfig } from 'swr'
import { loadProjectIssues } from '../../issues/queries/scopedWorkItemLoader'
import { getProjectDecisionLog } from '../api/decisionLog'
import { getProjectRaidLog } from '../api/raidLog'
import {
  clearClosureRefusal,
  type ClosureReadSource,
  type ClosureUnauthorizedErrors,
  listClosureSessionErrors,
  recordClosureRefusal,
} from '../model/closureSessionErrors'
import { projectDecisionLogKey } from './useProjectDecisionLog'
import { projectRaidLogKey } from './useProjectRaidLog'
import { projectRetrospectiveKey, useProjectRetrospective } from './useProjectRetrospective'

/**
 * Reads everything the Project closure screen shows besides the charter (ADR 0130): the
 * retrospective, the risk and decision logs that lessons are drafted from, and the Project's
 * Work Items of the Team.
 *
 * A caller who cannot read Work Items (an Enterprise role without work-items.read) still reads
 * the retrospective and closes the Project; only the list of new unfinished items is missing.
 *
 * @param accessToken - Session access token; reading is skipped without it.
 * @param teamId - Team that owns the Project; reading is skipped without it.
 * @param projectId - Project ID.
 * @param enabled - Whether the current session may load the data.
 * @returns The loaded data, its load state, and the reload actions.
 */
export function useProjectClosureData(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId: string,
  enabled: boolean,
) {
  // A refused read of the retrospective is recorded for its Team and Project until a later read
  // succeeds, the same way as the Work Items below, so a transient failure after it does not show
  // the retrospective SWR kept from before; the cache is dropped too.
  const retrospectiveScope = `${teamId ?? ''}/${projectId}`
  // Dropping the cache on a refusal clears the read's error too, so the last 401 of each read is
  // kept here for the session guard, which sends the caller to sign in again. Only a later
  // successful read of the same source clears it, so another read succeeding meanwhile does not.
  const [unauthorizedErrors, setUnauthorizedErrors] = useState<ClosureUnauthorizedErrors>({})
  /**
   * Records a refused read: keeps a 401 for the session guard.
   *
   * @param source - Read that was refused.
   * @param error - Error of the refused read.
   */
  const noteRefusal = (source: ClosureReadSource, error: unknown) =>
    setUnauthorizedErrors((current) => recordClosureRefusal(current, source, error))
  /**
   * Clears the recorded 401 of a read once it succeeds.
   *
   * @param source - Read that succeeded.
   */
  const noteSuccess = (source: ClosureReadSource) =>
    setUnauthorizedErrors((current) => clearClosureRefusal(current, source))
  const [refusedRetrospectiveScope, setRefusedRetrospectiveScope] = useState<string>()
  const retrospective = useProjectRetrospective(accessToken, teamId, projectId, enabled, {
    onError: (error) => {
      if (!isAccessDenied(error)) return
      noteRefusal('retrospective', error)
      setRefusedRetrospectiveScope(retrospectiveScope)
      void retrospective.mutate(undefined, { revalidate: false })
    },
    onSuccess: () => {
      setRefusedRetrospectiveScope(undefined)
      noteSuccess('retrospective')
    },
  })
  useRefusalKeptFromCache(retrospective.error, refusedRetrospectiveScope === retrospectiveScope, (error) => {
    noteRefusal('retrospective', error)
    setRefusedRetrospectiveScope(retrospectiveScope)
    void retrospective.mutate(undefined)
  })
  const retrospectiveDenied = refusedRetrospectiveScope === retrospectiveScope || isAccessDenied(retrospective.error)
  const { cache } = useSWRConfig()
  // The logs are withheld after a refused read the same way, so a log read before the refusal is
  // neither offered as evidence nor drafted from.
  const raidLog = useRecordWithheldOnRefusal(
    accessToken && teamId && enabled ? projectRaidLogKey(accessToken, teamId, projectId) : null,
    retrospectiveScope,
    async ([, token, currentTeamId, currentProjectId]) => await getProjectRaidLog(token, currentTeamId, currentProjectId),
    (error) => noteRefusal('raid-log', error),
    () => noteSuccess('raid-log'),
  )
  const decisionLog = useRecordWithheldOnRefusal(
    accessToken && teamId && enabled ? projectDecisionLogKey(accessToken, teamId, projectId) : null,
    retrospectiveScope,
    async ([, token, currentTeamId, currentProjectId]) => await getProjectDecisionLog(token, currentTeamId, currentProjectId),
    (error) => noteRefusal('decision-log', error),
    () => noteSuccess('decision-log'),
  )
  // The Work Items are read under a key of their own without keeping a previous key's data, so
  // the list always comes from the current session's read (or its error), never an earlier one.
  // A refusal stays recorded until a later read succeeds, so a transient failure after it does
  // not bring back the list SWR kept from before the refusal. The cached list is dropped too, so
  // the screen opened again later does not show it before its own read answers. The refusal is
  // recorded for its Project, so moving to another Project does not hide that Project's list.
  const [refusedProjectId, setRefusedProjectId] = useState<string>()
  const refused = refusedProjectId === projectId
  const workItems = useSWR(
    accessToken && enabled ? ['project-closure-work-items', accessToken, projectId] as const : null,
    async ([, token, currentProjectId]) => (await loadProjectIssues(currentProjectId, token, true)).issues,
    {
      shouldRetryOnError: false,
      revalidateOnFocus: false,
      // SWR calls these only while the key they answer is still the current one, so `projectId`
      // here is the Project the read was for.
      onError: (error: unknown) => {
        if (!isAccessDenied(error)) return
        noteRefusal('work-items', error)
        setRefusedProjectId(projectId)
        void workItems.mutate(undefined, { revalidate: false })
      },
      onSuccess: () => {
        setRefusedProjectId(undefined)
        noteSuccess('work-items')
      },
    },
  )

  // SWR keeps the last list next to a later error. When the caller lost access the list is not
  // handed over; a transient failure keeps it so edits in progress stay.
  const accessLost = refused || isAccessDenied(workItems.error)
  // Archived Work Items are read too, because they still belong to the Project: a saved row whose
  // Work Item was archived stays changeable. Only the IDs keep them; the screen lists and cites the
  // Work Items that are not archived.
  const allTeamWorkItems = useMemo(
    () => accessLost ? undefined : workItems.data?.filter((workItem) => workItem.teamId === teamId),
    [accessLost, teamId, workItems.data],
  )
  const teamWorkItems = useMemo(
    () => allTeamWorkItems?.filter((workItem) => workItem.archivedAt === undefined),
    [allTeamWorkItems],
  )
  const projectWorkItemIds = useMemo(
    () => allTeamWorkItems && new Set(allTeamWorkItems.map((workItem) => workItem.id)),
    [allTeamWorkItems],
  )
  // Work Items are offered only while they can be read, under the same rule as the unfinished list.
  const evidenceOptions = useMemo(() => [
    ...(decisionLog.data?.entries ?? []).map((entry): ProjectRetrospectiveEvidence => ({ kind: 'decision', id: entry.id, label: entry.title })),
    ...(raidLog.data?.entries ?? []).map((entry): ProjectRetrospectiveEvidence => ({ kind: 'raid', id: entry.id, label: entry.title })),
    ...(teamWorkItems ?? []).map((workItem): ProjectRetrospectiveEvidence => ({ kind: 'work-item', id: workItem.id, label: workItem.title })),
  ], [decisionLog.data, raidLog.data, teamWorkItems])

  /** Reads the records and Work Items again; the retrospective is left as it is. */
  const reloadRecords = () => {
    void raidLog.mutate()
    void decisionLog.mutate()
    void workItems.mutate()
  }

  return {
    /** Retrospective response, once read; withheld while the last refusal stands. */
    retrospective: retrospectiveDenied ? undefined : retrospective.data,
    /** Whether reading the retrospective failed. */
    retrospectiveFailed: Boolean(retrospective.error),
    /**
     * Whether a read of the retrospective was refused and no read succeeded since. SWR keeps an
     * earlier read next to the refusal, so the screen checks this before showing that read.
     */
    retrospectiveDenied,
    /** Reads the retrospective again and resolves with the response, or `undefined` when it failed. */
    reloadRetrospective: async () => {
      if (!accessToken || !teamId) return undefined
      const response = await retrospective.mutate()
      // A failed read still resolves with the response cached before it, so the error the read
      // left in the cache tells whether this read succeeded.
      return cache.get(unstable_serialize(projectRetrospectiveKey(accessToken, teamId, projectId)))?.error === undefined
        ? response
        : undefined
    },
    /** Risk log entries, empty until read. */
    raidEntries: raidLog.data?.entries ?? [],
    /** Decision log entries, empty until read. */
    decisions: decisionLog.data?.entries ?? [],
    /** Records and readable Work Items a lesson can cite as evidence. */
    evidenceOptions,
    /** Whether both logs were read. */
    recordsLoaded: raidLog.data !== undefined && decisionLog.data !== undefined,
    /** Whether reading either log failed. */
    recordsUnavailable: Boolean(raidLog.error || decisionLog.error) || raidLog.refused || decisionLog.refused,
    /** The Project's Work Items of the Team, or undefined until read or when they cannot be read. */
    workItems: teamWorkItems,
    /**
     * IDs of the Project's Work Items of the Team, archived ones included, or undefined until read
     * or when they cannot be read.
     */
    projectWorkItemIds,
    /** Whether the last read of the Work Items failed while an earlier list is still shown. */
    workItemsStale: teamWorkItems !== undefined && Boolean(workItems.error),
    /** Whether the Work Items were read or failed, so the screen does not wait for them. */
    // Clearing the cache on a refusal also clears its error, so the recorded refusal settles too.
    workItemsSettled: teamWorkItems !== undefined || Boolean(workItems.error) || refused,
    /** Errors the session guard inspects. */
    sessionErrors: listClosureSessionErrors(
      [retrospective.error, workItems.error, raidLog.error, decisionLog.error],
      unauthorizedErrors,
    ),
    /** Reads the records and Work Items again. */
    reloadRecords,
    /** Reads everything again. */
    reloadAll: () => {
      void retrospective.mutate()
      reloadRecords()
    },
  }
}

/**
 * Reads one log of the closure screen and withholds it from the screen once a read of it is
 * refused, until a later read succeeds. SWR keeps an earlier read next to a later error, so
 * without this a log read before the refusal would still be offered after it. A transient
 * failure without a refusal keeps the earlier read.
 *
 * @param key - SWR key of the log, or null to skip reading.
 * @param scope - Team and Project the refusal is recorded for.
 * @param fetcher - Reads the log for the key.
 * @param onRefusal - Called with the error of a refused read.
 * @param onSuccess - Called after a successful read.
 * @returns The log while it may be shown, the last error, whether it is refused, and its reload.
 */
function useRecordWithheldOnRefusal<Key extends readonly [string, string, string, string], Data>(
  key: Key | null,
  scope: string,
  fetcher: (key: Key) => Promise<Data>,
  onRefusal: (error: unknown) => void,
  onSuccess: () => void,
) {
  const [refusedScope, setRefusedScope] = useState<string>()
  const read = useSWR(key, fetcher, {
    shouldRetryOnError: false,
    // SWR calls these only while the key they answer is still the current one.
    onError: (error: unknown) => {
      if (!isAccessDenied(error)) return
      onRefusal(error)
      setRefusedScope(scope)
      void read.mutate(undefined, { revalidate: false })
    },
    onSuccess: () => {
      setRefusedScope(undefined)
      onSuccess()
    },
  })
  useRefusalKeptFromCache(read.error, refusedScope === scope, (error) => {
    onRefusal(error)
    setRefusedScope(scope)
    void read.mutate(undefined)
  })
  const refused = refusedScope === scope || isAccessDenied(read.error)
  return {
    /** The log, withheld while the last refusal stands. */
    data: refused ? undefined : read.data,
    /** Error of the last read, if any. */
    error: read.error,
    /** Whether a read was refused and no read succeeded since. */
    refused,
    /** Reads the log again. */
    mutate: read.mutate,
  }
}

/**
 * Records a refusal the closure screen finds already in the SWR cache. Another screen reading the
 * same key (the Project overview reads the risk log) may have left a refused read there without
 * dropping the earlier data, and SWR does not call this screen's `onError` for it. Without this a
 * later transient failure would show that earlier data again.
 *
 * `record` drops the cached data and reads again: dropping it cancels the read this screen started
 * on mount, so without the new read a caller whose access came back would stay withheld until
 * reloading.
 *
 * @param error - Current error of the read, if any.
 * @param recorded - Whether a refusal is already recorded for the current scope.
 * @param record - Records the refusal and drops the cached data.
 */
function useRefusalKeptFromCache(error: unknown, recorded: boolean, record: (error: unknown) => void) {
  const pending = !recorded && isAccessDenied(error)
  useEffect(() => {
    // Recording sets `recorded`, so the refusal is recorded once although `record` is rebuilt on
    // each render.
    if (pending) record(error)
  }, [pending, error, record])
}

/**
 * Tells whether a read failed because the caller may not read what it asked for.
 *
 * @param error - Error of the last read, if any.
 * @returns Whether the error carries status 401, 403, or 404.
 */
function isAccessDenied(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return error.status === 401 || error.status === 403 || error.status === 404
}
