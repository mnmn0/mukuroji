import type { ProjectRetrospectiveEvidence } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import useSWR from 'swr'
import { loadProjectIssues } from '../../issues/queries/scopedWorkItemLoader'
import { useProjectDecisionLog } from './useProjectDecisionLog'
import { useProjectRaidLog } from './useProjectRaidLog'
import { useProjectRetrospective } from './useProjectRetrospective'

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
  const [refusedRetrospectiveScope, setRefusedRetrospectiveScope] = useState<string>()
  const retrospective = useProjectRetrospective(accessToken, teamId, projectId, enabled, {
    onError: (error) => {
      if (!isAccessDenied(error)) return
      setRefusedRetrospectiveScope(retrospectiveScope)
      void retrospective.mutate(undefined, { revalidate: false })
    },
    onSuccess: () => setRefusedRetrospectiveScope(undefined),
  })
  const retrospectiveDenied = refusedRetrospectiveScope === retrospectiveScope || isAccessDenied(retrospective.error)
  const raidLog = useProjectRaidLog(accessToken, teamId, projectId, enabled)
  const decisionLog = useProjectDecisionLog(accessToken, teamId, projectId, enabled)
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
    async ([, token, currentProjectId]) => (await loadProjectIssues(currentProjectId, token)).issues,
    {
      shouldRetryOnError: false,
      revalidateOnFocus: false,
      // SWR calls these only while the key they answer is still the current one, so `projectId`
      // here is the Project the read was for.
      onError: (error: unknown) => {
        if (!isAccessDenied(error)) return
        setRefusedProjectId(projectId)
        void workItems.mutate(undefined, { revalidate: false })
      },
      onSuccess: () => setRefusedProjectId(undefined),
    },
  )

  // SWR keeps the last list next to a later error. When the caller lost access the list is not
  // handed over; a transient failure keeps it so edits in progress stay.
  const accessLost = refused || isAccessDenied(workItems.error)
  const teamWorkItems = useMemo(
    () => accessLost ? undefined : workItems.data?.filter((workItem) => workItem.teamId === teamId),
    [accessLost, teamId, workItems.data],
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
    reloadRetrospective: async () => await retrospective.mutate(),
    /** Risk log entries, empty until read. */
    raidEntries: raidLog.data?.entries ?? [],
    /** Decision log entries, empty until read. */
    decisions: decisionLog.data?.entries ?? [],
    /** Records and readable Work Items a lesson can cite as evidence. */
    evidenceOptions,
    /** Whether both logs were read. */
    recordsLoaded: raidLog.data !== undefined && decisionLog.data !== undefined,
    /** Whether reading either log failed. */
    recordsUnavailable: Boolean(raidLog.error || decisionLog.error),
    /** The Project's Work Items of the Team, or undefined until read or when they cannot be read. */
    workItems: teamWorkItems,
    /** Whether the last read of the Work Items failed while an earlier list is still shown. */
    workItemsStale: teamWorkItems !== undefined && Boolean(workItems.error),
    /** Whether the Work Items were read or failed, so the screen does not wait for them. */
    // Clearing the cache on a refusal also clears its error, so the recorded refusal settles too.
    workItemsSettled: teamWorkItems !== undefined || Boolean(workItems.error) || refused,
    /** Errors the session guard inspects. */
    sessionErrors: [retrospective.error, workItems.error, raidLog.error, decisionLog.error],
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
 * Tells whether a read failed because the caller may not read the Work Items.
 *
 * @param error - Error of the last read, if any.
 * @returns Whether the error carries status 401, 403, or 404.
 */
function isAccessDenied(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return error.status === 401 || error.status === 403 || error.status === 404
}
