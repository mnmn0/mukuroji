import type { WeeklyReportTemplate } from '@mukuroji/contracts'
import { useState } from 'react'
import {
  restartWeeklyReportTemplateDraft,
  toWeeklyReportTemplateDraft,
  type WeeklyReportTemplateDraft,
} from '../model/weeklyReportFormDraft'
import { fillWeeklyReportMessage } from '../model/weeklyReportFormLabels'
import type { WeeklyReportTemplateSaveState } from '../model/weeklyReportFormSaveState'
import { WeeklyReportFormItems } from './WeeklyReportFormItems'
import { WeeklyReportTemplateEditor } from './WeeklyReportTemplateEditor'
import type { WeeklyReportFormTranslator } from './weeklyReportFormText'

/** Inputs of the Workspace template panel. */
export type WeeklyReportTemplatesPanelProps = {
  /** Templates at their latest version, or `undefined` while they load or after a failure. */
  templates?: readonly WeeklyReportTemplate[]
  /** Whether the signed-in member may create and publish templates. */
  canEdit: boolean
  /** Whether the templates are loading for the first time. */
  isLoading: boolean
  /** Whether the templates failed to load. */
  hasLoadError: boolean
  /** Outcome of the last publish. */
  saveState: WeeklyReportTemplateSaveState
  /** Localized message resolver. */
  t: WeeklyReportFormTranslator
  /**
   * Creates the template, or publishes its next version.
   *
   * @param draft - Name and items of the version to publish.
   * @returns Whether the version was published, which closes the editor.
   */
  onPublish: (draft: WeeklyReportTemplateDraft) => Promise<boolean>
  /**
   * Reads the templates again.
   *
   * @returns The templates that came back, or `undefined` when the read failed.
   */
  onReload: () => Promise<readonly WeeklyReportTemplate[] | undefined>
}

/**
 * Renders the Workspace's weekly report templates for an administrator: the templates with their
 * version and item count, and the editor that creates one or publishes its next version.
 *
 * The load failure and its retry are shown to every member who reaches the section, because the
 * permission to publish is only known from a template read that succeeded.
 *
 * @param props - Templates, state, and the actions.
 * @returns The template section.
 */
export function WeeklyReportTemplatesPanel({
  canEdit,
  hasLoadError,
  isLoading,
  onPublish,
  onReload,
  saveState,
  t,
  templates,
}: WeeklyReportTemplatesPanelProps) {
  const [editing, setEditing] = useState<WeeklyReportTemplateDraft>()
  const saving = saveState.kind === 'saving'

  /** Publishes the open draft and closes the editor once the version is stored. */
  const publish = () => {
    if (!editing) return
    void onPublish(editing).then((published) => {
      if (published) setEditing(undefined)
    })
  }

  /**
   * Reads the templates again and starts an open draft from the version that came back, so a
   * publish after a conflict carries the published version instead of conflicting again.
   */
  const reload = () => {
    void onReload().then((refreshed) => {
      setEditing((open) => restartWeeklyReportTemplateDraft(open, refreshed))
    })
  }

  return (
    <section className="workbench-panel grid gap-4 p-4 sm:p-5" data-testid="weekly-report-templates">
      <h3 className="text-base font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.templates.title')}</h3>
      {hasLoadError
        ? (
          <div className="grid gap-2">
            <p className="text-sm text-[var(--workbench-danger)]" role="alert">{t('weeklyReportForms.error.loading')}</p>
            <button
              className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
              onClick={reload}
              type="button"
            >
              {t('weeklyReportForms.reload')}
            </button>
          </div>
        )
        : null}
      {!hasLoadError && isLoading
        ? <p className="text-sm text-[var(--workbench-muted)]" role="status">{t('weeklyReportForms.loading')}</p>
        : null}
      {canEdit
        ? (
          <>
            {templates && templates.length === 0
              ? <p className="text-sm text-[var(--workbench-muted)]">{t('weeklyReportForms.templates.empty')}</p>
              : null}
            {templates?.map((template) => (
              <article className="workbench-panel-muted grid gap-3 p-3" data-testid={`weekly-report-template-${template.templateId}`} key={template.templateId}>
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="grid min-w-0 gap-1">
                    <h4 className="min-w-0 break-words text-sm font-semibold text-[var(--workbench-text)]">{template.name}</h4>
                    <p className="text-xs text-[var(--workbench-muted)]">
                      {fillWeeklyReportMessage(t('weeklyReportForms.templates.meta'), {
                        version: String(template.version),
                        count: String(template.fields.length + template.autoItems.length),
                      })}
                    </p>
                  </div>
                  <button
                    className="workbench-button-secondary inline-flex min-h-11 items-center justify-center px-4 sm:min-h-9"
                    disabled={saving}
                    onClick={() => setEditing(toWeeklyReportTemplateDraft(template))}
                    type="button"
                  >
                    {t('weeklyReportForms.templates.edit')}
                  </button>
                </div>
                <WeeklyReportFormItems content={template} t={t} testId={`weekly-report-template-items-${template.templateId}`} />
              </article>
            ))}
            {editing
              ? (
                <WeeklyReportTemplateEditor
                  draft={editing}
                  key={editing.templateId ?? 'new'}
                  onCancel={() => setEditing(undefined)}
                  onChange={setEditing}
                  onPublish={publish}
                  saving={saving}
                  t={t}
                />
              )
              : (
                <button
                  className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
                  data-testid="weekly-report-template-create"
                  disabled={saving}
                  onClick={() => setEditing(toWeeklyReportTemplateDraft())}
                  type="button"
                >
                  {t('weeklyReportForms.templates.create')}
                </button>
              )}
          </>
        )
        : null}
      {saveState.kind === 'published'
        ? (
          <p className="text-sm text-[var(--workbench-success)]" data-testid="weekly-report-template-published" role="status">
            {fillWeeklyReportMessage(t('weeklyReportForms.templates.published'), {
              name: saveState.name,
              version: String(saveState.version),
            })}
          </p>
        )
        : null}
      {saveState.kind === 'conflict'
        ? (
          <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-center">
            <p className="text-sm text-[var(--workbench-danger)]" role="alert">{t('weeklyReportForms.templates.conflict')}</p>
            <button
              className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
              onClick={reload}
              type="button"
            >
              {t('weeklyReportForms.reload')}
            </button>
          </div>
        )
        : null}
      {saveState.kind === 'failed'
        ? <p className="text-sm text-[var(--workbench-danger)]" role="alert">{t('weeklyReportForms.templates.error')}</p>
        : null}
    </section>
  )
}
