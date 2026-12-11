import { useEffect, useMemo } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
import type { GuardEnterpriseSession } from '../model/enterpriseSessionGuard'
import { useProjectWeeklyReportFormEditor } from '../mutations/useProjectWeeklyReportFormEditor'
import { useWeeklyReportTemplateEditor } from '../mutations/useWeeklyReportTemplateEditor'
import { ProjectWeeklyReportPanel } from './ProjectWeeklyReportPanel'
import { WeeklyReportTemplatesPanel } from './WeeklyReportTemplatesPanel'

/** Inputs of the Project weekly report section. */
export type ProjectWeeklyReportSectionProps = {
  /** Bearer token of the signed-in member, or `undefined` while signed out. */
  accessToken?: string
  /** Team that owns the Project. */
  teamId?: string
  /** Project identifier. */
  projectId?: string
  /** Display locale. */
  locale: Locale
  /** Whether loading is allowed for the current session. */
  enabled: boolean
  /** Wraps a save or publish so an expired Enterprise session is reported the same way as elsewhere. */
  guardEnterpriseSession?: GuardEnterpriseSession
  /**
   * Hands failures of the items and template reads to the shared session handling, so an expired
   * or idle Enterprise session leads to sign-in instead of a load error.
   */
  onAuthenticatedApiErrors?: (errors: readonly unknown[]) => void
}

/**
 * Connects the Project weekly report items to their API: the items in force, the change waiting
 * for next week, the editor a manager decides them in, and the Workspace templates an
 * administrator keeps.
 *
 * The templates load once the Project's items have loaded, apart from whether the member may change
 * the items: a manager reads them to copy one into the Project, and a Workspace administrator gets
 * the template section, which the template read itself decides.
 *
 * The template section is also shown after a failed template read, because the permission to
 * publish is only known from a read that succeeded, and a failure must not read as a member who
 * may not publish: it carries the error and its retry.
 *
 * @param props - Session, Project identity, and the locale.
 * @returns The section.
 */
export function ProjectWeeklyReportSection({
  accessToken,
  enabled,
  guardEnterpriseSession,
  locale,
  onAuthenticatedApiErrors,
  projectId,
  teamId,
}: ProjectWeeklyReportSectionProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const form = useProjectWeeklyReportFormEditor(accessToken, teamId, projectId, enabled, guardEnterpriseSession)
  const templates = useWeeklyReportTemplateEditor(accessToken, enabled && form.response !== undefined, guardEnterpriseSession)
  const formLoadError = form.loadError
  const formReloadError = form.reloadError
  const templatesLoadError = templates.loadError
  useEffect(() => {
    const errors = [formLoadError, formReloadError, templatesLoadError].filter(Boolean)
    if (!onAuthenticatedApiErrors || errors.length === 0) return
    onAuthenticatedApiErrors(errors)
  }, [formLoadError, formReloadError, onAuthenticatedApiErrors, templatesLoadError])
  return (
    <>
      <ProjectWeeklyReportPanel
        hasLoadError={form.hasLoadError}
        locale={locale}
        onRefreshTemplates={() => { void templates.reload() }}
        onReload={() => { void form.reload() }}
        onSave={(draft) => { void form.save(draft) }}
        saveState={form.saveState}
        t={t}
        {...(form.response === undefined ? {} : { response: form.response })}
        {...(form.editorBase === undefined ? {} : { editorBase: form.editorBase })}
        editorGeneration={form.editorGeneration}
        {...(templates.templates === undefined ? {} : { templates: templates.templates })}
      />
      {templates.canEdit || templates.hasLoadError
        ? (
          <WeeklyReportTemplatesPanel
            canEdit={templates.canEdit}
            hasLoadError={templates.hasLoadError}
            isLoading={templates.isLoading}
            onPublish={templates.publish}
            onReload={templates.reload}
            saveState={templates.saveState}
            t={t}
            {...(templates.templates === undefined ? {} : { templates: templates.templates })}
          />
        )
        : null}
    </>
  )
}
