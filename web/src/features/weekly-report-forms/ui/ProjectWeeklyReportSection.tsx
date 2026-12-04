import { useMemo } from 'react'
import { createTranslator, type Locale } from '../../../shared/i18n/i18n'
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
}

/**
 * Connects the Project weekly report items to their API: the items in force, the change waiting
 * for next week, the editor a manager decides them in, and the Workspace templates an
 * administrator keeps.
 *
 * The templates load only for a member who may change the Project's items, because they are read
 * to copy one into the Project; a Workspace administrator also gets the template section.
 *
 * The template section is also shown after a failed template read, because the permission to
 * publish is only known from a read that succeeded, and a failure must not read as a member who
 * may not publish: it carries the error and its retry.
 *
 * @param props - Session, Project identity, and the locale.
 * @returns The section.
 */
export function ProjectWeeklyReportSection({ accessToken, enabled, locale, projectId, teamId }: ProjectWeeklyReportSectionProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const form = useProjectWeeklyReportFormEditor(accessToken, teamId, projectId, enabled)
  const canEditForm = form.response?.canEdit === true
  const templates = useWeeklyReportTemplateEditor(accessToken, enabled && canEditForm)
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
