import type { ProjectRetrospectiveEvidence } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { useProjectIssues } from '../../issues/queries/useWorkItems'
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
  const retrospective = useProjectRetrospective(accessToken, teamId, projectId, enabled)
  const raidLog = useProjectRaidLog(accessToken, teamId, projectId, enabled)
  const decisionLog = useProjectDecisionLog(accessToken, teamId, projectId, enabled)
  const workItems = useProjectIssues(accessToken, projectId, enabled)

  const evidenceOptions = useMemo(() => [
    ...(decisionLog.data?.entries ?? []).map((entry): ProjectRetrospectiveEvidence => ({ kind: 'decision', id: entry.id, label: entry.title })),
    ...(raidLog.data?.entries ?? []).map((entry): ProjectRetrospectiveEvidence => ({ kind: 'raid', id: entry.id, label: entry.title })),
  ], [decisionLog.data, raidLog.data])
  // The Work Item list keeps its previous data while a new key loads, so the list read by an
  // earlier session is set aside here until this session's own read arrives.
  const [sessionData, setSessionData] = useState<SessionDataState<typeof workItems.data>>(
    () => ({ accessToken, staleData: undefined }),
  )
  const nextSessionData = trackSessionData(sessionData, accessToken, workItems.data)
  if (nextSessionData !== sessionData) setSessionData(nextSessionData)
  const sessionWorkItems = readSessionData(nextSessionData, workItems.data)
  const teamWorkItems = useMemo(
    () => sessionWorkItems?.filter((workItem) => workItem.teamId === teamId),
    [teamId, sessionWorkItems],
  )

  /** Reads the records and Work Items again; the retrospective is left as it is. */
  const reloadRecords = () => {
    void raidLog.mutate()
    void decisionLog.mutate()
    void workItems.mutate()
  }

  return {
    /** Retrospective response, once read. */
    retrospective: retrospective.data,
    /** Whether reading the retrospective failed. */
    retrospectiveFailed: Boolean(retrospective.error),
    /** Risk log entries, empty until read. */
    raidEntries: raidLog.data?.entries ?? [],
    /** Decision log entries, empty until read. */
    decisions: decisionLog.data?.entries ?? [],
    /** Records a lesson can cite as evidence. */
    evidenceOptions,
    /** Whether both logs were read. */
    recordsLoaded: raidLog.data !== undefined && decisionLog.data !== undefined,
    /** Whether reading either log failed. */
    recordsUnavailable: Boolean(raidLog.error || decisionLog.error),
    /** The Project's Work Items of the Team, or undefined until read or when they cannot be read. */
    workItems: teamWorkItems,
    /** Whether the Work Items were read or failed, so the screen does not wait for them. */
    workItemsSettled: teamWorkItems !== undefined || Boolean(workItems.error),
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

/** Which session the visible data belongs to. */
export type SessionDataState<TData> = {
  /** Session the data is read for. */
  accessToken: string | undefined
  /** Data that was on hand when the session changed, so it belongs to an earlier session. */
  staleData: TData | undefined
}

/**
 * Records a session change: the data on hand at that moment belongs to the earlier session.
 *
 * @param state - Current state.
 * @param accessToken - Current session.
 * @param data - Data the query holds now.
 * @returns The same state when the session did not change, otherwise a new one.
 */
export function trackSessionData<TData>(
  state: SessionDataState<TData>,
  accessToken: string | undefined,
  data: TData | undefined,
): SessionDataState<TData> {
  return state.accessToken === accessToken ? state : { accessToken, staleData: data }
}

/**
 * Returns the data only when it was read in the current session.
 *
 * @param state - State from {@link trackSessionData}.
 * @param data - Data the query holds now.
 * @returns The data, or `undefined` while it still belongs to an earlier session.
 */
export function readSessionData<TData>(state: SessionDataState<TData>, data: TData | undefined): TData | undefined {
  return data !== undefined && data === state.staleData ? undefined : data
}
