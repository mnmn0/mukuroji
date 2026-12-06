import type { WeeklyReportTemplate } from '@mukuroji/contracts'
import { useState } from 'react'
import type { Locale } from '../../../shared/i18n/i18n'
import {
  copyWeeklyReportTemplateIntoDraft,
  findWeeklyReportFormDraftProblem,
  weeklyReportLatestTemplateNotice,
  type WeeklyReportFormDraft,
} from '../model/weeklyReportFormDraft'
import { fillWeeklyReportMessage, formatWeeklyReportWeek } from '../model/weeklyReportFormLabels'
import type { WeeklyReportFormSaveState } from '../model/weeklyReportFormSaveState'
import { WeeklyReportFieldsEditor } from './WeeklyReportFieldsEditor'
import { describeWeeklyReportFormDraftProblem } from './weeklyReportFormProblem'
import type { WeeklyReportFormTranslator } from './weeklyReportFormText'

/** Inputs of the Project item editor. */
export type ProjectWeeklyReportFormEditorProps = {
  /** Items the editor starts from: the version waiting for next week, else the one in force. */
  initialDraft: WeeklyReportFormDraft
  /** Workspace templates a manager may copy, or `undefined` when they are not available. */
  templates?: readonly WeeklyReportTemplate[]
  /** Newer version of the template the items were copied from, when the API reports one. */
  latestTemplate?: {
    /** Template the items were copied from. */
    templateId: string
    /** Latest published version of that template. */
    version: number
  }
  /** Outcome of the last save. */
  saveState: WeeklyReportFormSaveState
  /** Display locale. */
  locale: Locale
  /** Localized message resolver. */
  t: WeeklyReportFormTranslator
  /** Saves the items as the next version. */
  onSave: (draft: WeeklyReportFormDraft) => void
  /** Reads the items again after a conflict. */
  onReload: () => void
  /** Reads the Workspace templates again, for a cached list behind the reported version. */
  onRefreshTemplates: () => void
}

/**
 * Renders the editor a Project manager decides the weekly report items in: copying a template,
 * taking in a newer template version, changing the items, and saving them for next week.
 *
 * The draft lives in this component, so it is reset by remounting the editor when the version it
 * started from changes. Nothing reaches the Project until the manager saves.
 *
 * @param props - Starting items, templates, save state, and the actions.
 * @returns The editor.
 */
export function ProjectWeeklyReportFormEditor({
  initialDraft,
  latestTemplate,
  locale,
  onRefreshTemplates,
  onReload,
  onSave,
  saveState,
  t,
  templates,
}: ProjectWeeklyReportFormEditorProps) {
  const [draft, setDraft] = useState(initialDraft)
  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const problem = findWeeklyReportFormDraftProblem(draft)
  const saving = saveState.kind === 'saving'
  const latestNotice = weeklyReportLatestTemplateNotice(latestTemplate, templates)
  const selectedTemplate = templates?.find((template) => template.templateId === selectedTemplateId)

  return (
    <section className="workbench-panel grid gap-4 p-4 sm:p-5" data-testid="weekly-report-editor">
      <h3 className="text-base font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.editor.title')}</h3>
      {latestNotice
        ? (
          <div
            className="grid gap-2 rounded-lg border border-[var(--workbench-primary-border)] bg-[var(--workbench-primary-surface)] p-3"
            data-testid="weekly-report-latest-template"
          >
            <p className="min-w-0 break-words text-sm text-[var(--workbench-primary-text)]">
              {latestNotice.kind === 'apply'
                ? fillWeeklyReportMessage(t('weeklyReportForms.latestTemplate.notice'), {
                  name: latestNotice.template.name,
                  version: String(latestNotice.template.version),
                })
                : fillWeeklyReportMessage(t('weeklyReportForms.latestTemplate.stale'), {
                  version: String(latestNotice.version),
                })}
            </p>
            {latestNotice.kind === 'apply'
              ? (
                <button
                  className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
                  data-testid="weekly-report-latest-template-apply"
                  disabled={saving}
                  onClick={() => setDraft(copyWeeklyReportTemplateIntoDraft(latestNotice.template))}
                  type="button"
                >
                  {t('weeklyReportForms.latestTemplate.apply')}
                </button>
              )
              : (
                <button
                  className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
                  data-testid="weekly-report-latest-template-refresh"
                  disabled={saving}
                  onClick={onRefreshTemplates}
                  type="button"
                >
                  {t('weeklyReportForms.reload')}
                </button>
              )}
          </div>
        )
        : null}
      {templates && templates.length > 0
        ? (
          <div className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto]" data-testid="weekly-report-template-copy">
            <div className="grid min-w-0 gap-1">
              <label className="text-xs font-semibold text-[var(--workbench-muted)]" htmlFor="weekly-report-template-choice">
                {t('weeklyReportForms.template.pick')}
              </label>
              <select
                className="workbench-input min-h-11 px-3 sm:min-h-9"
                disabled={saving}
                id="weekly-report-template-choice"
                onChange={(event) => setSelectedTemplateId(event.target.value)}
                value={selectedTemplateId}
              >
                <option value="">{t('weeklyReportForms.template.unselected')}</option>
                {templates.map((template) => (
                  <option key={template.templateId} value={template.templateId}>
                    {`${template.name}（v${template.version}）`}
                  </option>
                ))}
              </select>
            </div>
            <button
              className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
              disabled={saving || !selectedTemplate}
              onClick={() => {
                if (selectedTemplate) setDraft(copyWeeklyReportTemplateIntoDraft(selectedTemplate))
              }}
              type="button"
            >
              {t('weeklyReportForms.template.copy')}
            </button>
          </div>
        )
        : null}
      <WeeklyReportFieldsEditor
        disabled={saving}
        draft={draft}
        idPrefix="weekly-report-project"
        onChange={setDraft}
        t={t}
        testId="weekly-report-fields"
      />
      {problem === undefined
        ? null
        : (
          <p className="text-sm text-[var(--workbench-danger)]" data-testid="weekly-report-invalid" role="alert">
            {describeWeeklyReportFormDraftProblem(problem, t)}
          </p>
        )}
      <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-center">
        <button
          className="workbench-button-primary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto"
          data-testid="weekly-report-save"
          disabled={saving || problem !== undefined}
          onClick={() => onSave(draft)}
          type="button"
        >
          {saving ? t('weeklyReportForms.saving') : t('weeklyReportForms.save')}
        </button>
        {saveState.kind === 'saved'
          ? (
            <p className="text-sm text-[var(--workbench-success)]" data-testid="weekly-report-saved" role="status">
              {fillWeeklyReportMessage(t('weeklyReportForms.saved'), {
                date: formatWeeklyReportWeek(saveState.effectiveFromWeek, locale),
              })}
            </p>
          )
          : null}
        {saveState.kind === 'failed'
          ? <p className="text-sm text-[var(--workbench-danger)]" role="alert">{t('weeklyReportForms.error.save')}</p>
          : null}
      </div>
      {saveState.kind === 'conflict'
        ? (
          <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-center" data-testid="weekly-report-conflict">
            <p className="text-sm text-[var(--workbench-danger)]" role="alert">{t('weeklyReportForms.conflict')}</p>
            <button
              className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto sm:justify-self-start"
              onClick={onReload}
              type="button"
            >
              {t('weeklyReportForms.reload')}
            </button>
          </div>
        )
        : null}
    </section>
  )
}
