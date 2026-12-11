import { useState } from 'react'
import { findWeeklyReportFormDraftProblem, type WeeklyReportTemplateDraft } from '../model/weeklyReportFormDraft'
import { WeeklyReportFieldsEditor } from './WeeklyReportFieldsEditor'
import { describeWeeklyReportFormDraftProblem } from './weeklyReportFormProblem'
import type { WeeklyReportFormTranslator } from './weeklyReportFormText'

/** Inputs of the template editor. */
export type WeeklyReportTemplateEditorProps = {
  /** Name and items being edited. */
  draft: WeeklyReportTemplateDraft
  /** Whether the publish is in flight, which holds every control. */
  saving: boolean
  /** Localized message resolver. */
  t: WeeklyReportFormTranslator
  /** Receives the draft after a change. */
  onChange: (draft: WeeklyReportTemplateDraft) => void
  /** Publishes the draft as the template's next version. */
  onPublish: () => void
  /** Closes the editor without publishing. */
  onCancel: () => void
}

/**
 * Renders the editor an administrator writes one template version in: its name and its items.
 *
 * Mount it with a key per template, so opening another template starts with a clean editor.
 *
 * @param props - Draft, publish state, translator, and the actions.
 * @returns The editor.
 */
export function WeeklyReportTemplateEditor({ draft, onCancel, onChange, onPublish, saving, t }: WeeklyReportTemplateEditorProps) {
  // The name is empty when a template is created, so it is only called missing once it was typed in.
  const [nameTouched, setNameTouched] = useState(false)
  const problem = findWeeklyReportFormDraftProblem(draft.form)
  const nameMissing = draft.name.trim().length === 0

  return (
    <div className="grid gap-4 rounded-lg border border-[var(--workbench-border-strong)] p-3" data-testid="weekly-report-template-editor">
      <div className="grid min-w-0 gap-1">
        <label className="text-xs font-semibold text-[var(--workbench-muted)]" htmlFor="weekly-report-template-name">
          {t('weeklyReportForms.templates.name')}
        </label>
        <input
          className="workbench-input min-h-11 px-3 sm:min-h-9"
          disabled={saving}
          id="weekly-report-template-name"
          onBlur={() => setNameTouched(true)}
          onChange={(event) => {
            setNameTouched(true)
            onChange({ ...draft, name: event.target.value })
          }}
          required
          type="text"
          value={draft.name}
        />
      </div>
      <WeeklyReportFieldsEditor
        disabled={saving}
        draft={draft.form}
        idPrefix="weekly-report-template"
        onChange={(form) => onChange({ ...draft, form })}
        t={t}
        testId="weekly-report-template-fields"
      />
      {nameMissing && nameTouched
        ? <p className="text-sm text-[var(--workbench-danger)]" role="alert">{t('weeklyReportForms.templates.nameRequired')}</p>
        : null}
      {problem === undefined
        ? null
        : <p className="text-sm text-[var(--workbench-danger)]" role="alert">{describeWeeklyReportFormDraftProblem(problem, t)}</p>}
      <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-center">
        <button
          className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto"
          data-testid="weekly-report-template-publish"
          disabled={saving || nameMissing || problem !== undefined}
          onClick={onPublish}
          type="button"
        >
          {saving ? t('weeklyReportForms.templates.publishing') : t('weeklyReportForms.templates.publish')}
        </button>
        <button
          className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto"
          disabled={saving}
          onClick={onCancel}
          type="button"
        >
          {t('weeklyReportForms.templates.cancel')}
        </button>
      </div>
    </div>
  )
}
