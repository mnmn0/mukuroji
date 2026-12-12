import type { ProjectWeeklyReportFormResponse } from '@mukuroji/contracts'
import { useMemo, useRef, useState } from 'react'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import { readProjectWeeklyReportForm, saveProjectWeeklyReportForm } from '../api/projectWeeklyReportForms'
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
  /**
   * The read the manager's draft started from. It moves only on the manager's own save or an
   * explicit reload, so a background read never replaces a draft being edited.
   */
  editorBase?: ProjectWeeklyReportFormResponse
  /** Changes whenever {@link editorBase} moves, so the editor starts again from it. */
  editorGeneration: number
  /** Whether the items are loading for the first time. */
  isLoading: boolean
  /** Whether the items failed to load. */
  hasLoadError: boolean
  /** Failure of the last background read, kept for the shared session handling. */
  loadError?: unknown
  /**
   * Failure of the last explicit reload, reported apart from {@link loadError} so a kept reload
   * failure never hides a later background failure, such as an expired session.
   */
  reloadError?: unknown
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
  const saving = useRef(false)
  // Counts reloads and saves, so only the latest one may start the draft again.
  const restartSequence = useRef(0)
  const [reloadFailure, setReloadFailure] = useState<{ error: unknown }>()
  const [editor, setEditor] = useState<{ base?: ProjectWeeklyReportFormResponse, generation: number }>({ generation: 0 })
  // The first read becomes the draft's starting point; later background reads leave it alone.
  if (editor.base === undefined && data !== undefined) {
    setEditor({ base: data, generation: editor.generation + 1 })
  }
  const editorBase = editor.base ?? data

  /**
   * Starts the draft again from a read.
   *
   * @param base - Read the draft starts from.
   */
  function restartEditor(base: ProjectWeeklyReportFormResponse) {
    setEditor((previous) => ({ base, generation: previous.generation + 1 }))
  }

  /**
   * Reads the items again and clears the outcome of the last save.
   *
   * The read is made here rather than through a revalidation, so a failure is told apart from the
   * cached items it would otherwise return; only a read that succeeded, and is still the latest
   * reload or save, starts the draft again.
   */
  async function reload() {
    if (!accessToken || !teamId || !projectId || !enabled) return
    const sequence = ++restartSequence.current
    // A save still running keeps the editor held and its draft, so a second save cannot start
    // beside it; the save restarts the editor itself once it ends.
    if (!saving.current) {
      setSaveState({ kind: 'idle' })
      requestRunner.discardRetainedContexts()
    }
    try {
      const fresh = await readProjectWeeklyReportForm(accessToken, teamId, projectId)
      if (sequence !== restartSequence.current) return
      setReloadFailure(undefined)
      await mutate(fresh, { revalidate: false })
      if (!saving.current) restartEditor(fresh)
    } catch (failure) {
      // The draft is kept; the failure is shown with its retry.
      if (sequence === restartSequence.current) setReloadFailure({ error: failure })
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
    const request = toSaveProjectWeeklyReportFormRequest(draft, content.value, weeklyReportFormHeadVersion(editorBase))
    setSaveState({ kind: 'saving' })
    saving.current = true
    // A reload that started before the save must not start the draft again once the save ends,
    // even when the save fails: the draft it would replace is the one the manager tried to save.
    restartSequence.current += 1
    try {
      const saved = await guardEnterpriseSession(requestRunner.run(
        `save:${teamId}/${projectId}`,
        JSON.stringify(request),
        (context) => saveProjectWeeklyReportForm(accessToken, teamId, projectId, request, context),
        isRetryable,
      ))
      // A reload that started during the save must not replace the saved items with older ones.
      restartSequence.current += 1
      setReloadFailure(undefined)
      await mutate(saved, { revalidate: false })
      restartEditor(saved)
      setSaveState({ kind: 'saved', effectiveFromWeek: saved.upcoming?.effectiveFromWeek ?? saved.weekStart })
      return true
    } catch (failure) {
      setSaveState(isWeeklyReportFormConflict(failure) ? { kind: 'conflict' } : { kind: 'failed' })
      return false
    } finally {
      saving.current = false
      // A reload that started during the save is dropped too; the manager reloads again if needed.
      restartSequence.current += 1
    }
  }

  return {
    ...(data === undefined ? {} : { response: data }),
    ...(editorBase === undefined ? {} : { editorBase }),
    editorGeneration: editor.generation,
    isLoading,
    hasLoadError: Boolean(error) || reloadFailure !== undefined,
    ...(error === undefined ? {} : { loadError: error }),
    ...(reloadFailure === undefined ? {} : { reloadError: reloadFailure.error }),
    saveState,
    reload,
    save,
  }
}
