import type { ProjectWeeklyReportFormResponse } from '@mukuroji/contracts'
import { useMemo, useState } from 'react'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import { saveProjectWeeklyReportForm } from '../api/projectWeeklyReportForms'
import { isWeeklyReportFormConflict, WeeklyReportFormApiError } from '../api/weeklyReportFormRequest'
import {
  toSaveProjectWeeklyReportFormRequest,
  validateWeeklyReportFormDraft,
  weeklyReportFormHeadVersion,
  type WeeklyReportFormDraft,
} from '../model/weeklyReportFormDraft'
import type { WeeklyReportFormSaveState } from '../model/weeklyReportFormSaveState'
import { passThroughSession, type GuardEnterpriseSession } from '../model/enterpriseSessionGuard'
import { useProjectWeeklyReportForm } from '../queries/useProjectWeeklyReportForm'

/** The Project's weekly report items, their load state, and the save a manager runs. */
export type ProjectWeeklyReportFormEditor = {
  /** The items in force and waiting, or `undefined` while they load or after a failure. */
  response?: ProjectWeeklyReportFormResponse
  /** Whether the items are loading for the first time. */
  isLoading: boolean
  /** Whether the items failed to load. */
  hasLoadError: boolean
  /** Failure of the last read, kept for the shared session handling. */
  loadError?: unknown
  /** Outcome of the last save. */
  saveState: WeeklyReportFormSaveState
  /** Reads the items again, which also clears a conflict. */
  reload: () => Promise<void>
  /**
   * Saves the draft as the next version, in force from next week.
   *
   * @param draft - Items the manager decided on.
   * @returns Whether the version was saved.
   */
  save: (draft: WeeklyReportFormDraft) => Promise<boolean>
}

/**
 * Tells whether a failed save may be sent again with the same idempotency key.
 *
 * @param error - Failure of the save.
 * @returns Whether the request may not have reached the API or failed transiently.
 */
function isRetryable(error: unknown): boolean {
  return error instanceof WeeklyReportFormApiError && (error.status === 0 || error.status >= 500)
}

/**
 * Loads the weekly report items of one Project and saves the version a manager decides on.
 *
 * @param accessToken - Bearer token, or `undefined` while signed out.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @param enabled - Whether the items may load.
 * @param guardEnterpriseSession - Wraps the save so an expired Enterprise session is reported the
 *   same way as elsewhere.
 * @returns The items, their load state, and the save.
 */
export function useProjectWeeklyReportFormEditor(
  accessToken: string | undefined,
  teamId: string | undefined,
  projectId: string | undefined,
  enabled = true,
  guardEnterpriseSession: GuardEnterpriseSession = passThroughSession,
): ProjectWeeklyReportFormEditor {
  const { data, error, isLoading, mutate } = useProjectWeeklyReportForm(accessToken, teamId, projectId, enabled)
  const requestRunner = useMemo(() => createMutationRequestRunner(), [])
  const [saveState, setSaveState] = useState<WeeklyReportFormSaveState>({ kind: 'idle' })

  /**
   * Reads the items again and clears the outcome of the last save.
   */
  async function reload() {
    setSaveState({ kind: 'idle' })
    requestRunner.discardRetainedContexts()
    try {
      await mutate()
    } catch {
      // The load failure is reported by the query state.
    }
  }

  /**
   * Saves the draft, reporting a conflict apart from other failures.
   *
   * @param draft - Items the manager decided on.
   * @returns Whether the version was saved.
   */
  async function save(draft: WeeklyReportFormDraft): Promise<boolean> {
    const content = validateWeeklyReportFormDraft(draft)
    if (!accessToken || !teamId || !projectId || !content.ok) {
      setSaveState({ kind: 'failed' })
      return false
    }
    const request = toSaveProjectWeeklyReportFormRequest(draft, content.value, weeklyReportFormHeadVersion(data))
    setSaveState({ kind: 'saving' })
    try {
      const saved = await guardEnterpriseSession(requestRunner.run(
        `save:${teamId}/${projectId}`,
        JSON.stringify(request),
        (context) => saveProjectWeeklyReportForm(accessToken, teamId, projectId, request, context),
        isRetryable,
      ))
      await mutate(saved, { revalidate: false })
      setSaveState({ kind: 'saved', effectiveFromWeek: saved.upcoming?.effectiveFromWeek ?? saved.weekStart })
      return true
    } catch (failure) {
      setSaveState(isWeeklyReportFormConflict(failure) ? { kind: 'conflict' } : { kind: 'failed' })
      return false
    }
  }

  return {
    ...(data === undefined ? {} : { response: data }),
    isLoading,
    hasLoadError: Boolean(error),
    ...(error === undefined ? {} : { loadError: error }),
    saveState,
    reload,
    save,
  }
}
