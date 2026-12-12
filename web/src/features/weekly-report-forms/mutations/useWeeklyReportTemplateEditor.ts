import type { WeeklyReportTemplate } from '@mukuroji/contracts'
import { useMemo, useRef, useState } from 'react'
import { createMutationRequestRunner } from '../../../shared/api/mutationHeaders'
import { isWeeklyReportFormConflict, WeeklyReportFormApiError } from '../api/weeklyReportFormRequest'
import { createWeeklyReportTemplate, publishWeeklyReportTemplate } from '../api/weeklyReportTemplates'
import {
  toWeeklyReportFormContent,
  validateWeeklyReportFormDraft,
  type WeeklyReportTemplateDraft,
} from '../model/weeklyReportFormDraft'
import type { WeeklyReportTemplateSaveState } from '../model/weeklyReportFormSaveState'
import { passThroughSession, type GuardEnterpriseSession } from '../model/enterpriseSessionGuard'
import { useWeeklyReportTemplates } from '../queries/useWeeklyReportTemplates'

/** The Workspace templates, their load state, and the publish an administrator runs. */
export type WeeklyReportTemplateEditor = {
  /** Templates at their latest version, or `undefined` while they load or after a failure. */
  templates?: readonly WeeklyReportTemplate[]
  /** Whether the signed-in member may create and publish templates. */
  canEdit: boolean
  /** Whether the templates are loading for the first time. */
  isLoading: boolean
  /** Whether the templates failed to load. */
  hasLoadError: boolean
  /** Failure of the last read, kept for the shared session handling. */
  loadError?: unknown
  /** Outcome of the last publish. */
  saveState: WeeklyReportTemplateSaveState
  /**
   * Reads the templates again, which also clears a conflict.
   *
   * @returns The templates that came back, so an open draft can start from the published version,
   * or `undefined` when the read failed.
   */
  reload: () => Promise<readonly WeeklyReportTemplate[] | undefined>
  /**
   * Creates the template, or publishes its next version.
   *
   * @param draft - Name and items of the version to publish.
   * @returns Whether the version was published.
   */
  publish: (draft: WeeklyReportTemplateDraft) => Promise<boolean>
}

/**
 * Tells whether a failed publish may be sent again with the same idempotency key.
 *
 * The key also derives the ID of a template being created, so a retry must keep it to find the
 * template the lost request may already have stored (ADR 0131).
 *
 * @param error - Failure of the publish.
 * @returns Whether the request may not have reached the API or failed transiently.
 */
function isRetryable(error: unknown): boolean {
  return error instanceof WeeklyReportFormApiError && (error.status === 0 || error.status >= 500)
}

/**
 * Loads the Workspace's weekly report templates and publishes the versions an administrator
 * decides on.
 *
 * @param accessToken - Bearer token, or `undefined` while signed out.
 * @param enabled - Whether the templates may load.
 * @param guardEnterpriseSession - Wraps the publish so an expired Enterprise session is reported
 *   the same way as elsewhere.
 * @returns The templates, their load state, and the publish.
 */
export function useWeeklyReportTemplateEditor(
  accessToken: string | undefined,
  enabled = true,
  guardEnterpriseSession: GuardEnterpriseSession = passThroughSession,
): WeeklyReportTemplateEditor {
  const { data, error, isLoading, mutate } = useWeeklyReportTemplates(accessToken, enabled)
  const requestRunner = useMemo(() => createMutationRequestRunner(), [])
  const [saveState, setSaveState] = useState<WeeklyReportTemplateSaveState>({ kind: 'idle' })
  const publishing = useRef(false)

  /**
   * Reads the templates again and clears the outcome of the last publish.
   *
   * A publish still running keeps its state, so the editor stays held until that publish ends; a
   * second publish could otherwise start beside it. The keys kept for a publish whose outcome is
   * unknown also stay, because a template being created takes its ID from the key and a resend of
   * the same draft must find the template the lost request may already have stored (ADR 0131).
   *
   * @returns The templates that came back, or `undefined` when the read failed.
   */
  async function reload(): Promise<readonly WeeklyReportTemplate[] | undefined> {
    if (!publishing.current) setSaveState({ kind: 'idle' })
    try {
      return (await mutate())?.templates
    } catch {
      // The load failure is reported by the query state.
      return undefined
    }
  }

  /**
   * Publishes the draft, reporting a conflict apart from other failures.
   *
   * @param draft - Name and items of the version to publish.
   * @returns Whether the version was published.
   */
  async function publish(draft: WeeklyReportTemplateDraft): Promise<boolean> {
    const content = validateWeeklyReportFormDraft(draft.form)
    const name = draft.name.trim()
    if (!accessToken || !content.ok || name.length === 0) {
      setSaveState({ kind: 'failed' })
      return false
    }
    const templateId = draft.templateId
    const items = toWeeklyReportFormContent(draft.form)
    setSaveState({ kind: 'saving' })
    publishing.current = true
    try {
      const published = await guardEnterpriseSession(requestRunner.run(
        `publish:${templateId ?? 'new'}`,
        JSON.stringify([templateId, draft.expectedVersion, name, items]),
        (context) => templateId === undefined
          ? createWeeklyReportTemplate(accessToken, { name, ...items }, context)
          : publishWeeklyReportTemplate(
            accessToken,
            templateId,
            { expectedVersion: draft.expectedVersion, name, ...items },
            context,
          ),
        isRetryable,
      ))
      // The templates are read again before the outcome is reported, so the editor stays held
      // until it closes; a second publish would otherwise create one more template.
      try {
        await mutate()
      } catch {
        // The load failure is reported by the query state.
      }
      setSaveState({ kind: 'published', name: published.name, version: published.version })
      return true
    } catch (failure) {
      setSaveState(isWeeklyReportFormConflict(failure) ? { kind: 'conflict' } : { kind: 'failed' })
      return false
    } finally {
      publishing.current = false
    }
  }

  return {
    ...(data === undefined ? {} : { templates: data.templates }),
    canEdit: data?.canEdit ?? false,
    isLoading,
    hasLoadError: Boolean(error),
    ...(error === undefined ? {} : { loadError: error }),
    saveState,
    reload,
    publish,
  }
}
