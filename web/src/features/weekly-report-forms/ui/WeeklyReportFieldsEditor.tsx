import { WEEKLY_REPORT_AUTO_ITEMS, WEEKLY_REPORT_FIELD_KINDS, WEEKLY_REPORT_FORM_MAX_FIELDS, isWeeklyReportFieldKind } from '@mukuroji/contracts'
import {
  addWeeklyReportField,
  canAddWeeklyReportField,
  changeWeeklyReportField,
  moveWeeklyReportField,
  removeWeeklyReportField,
  toggleWeeklyReportAutoItem,
  weeklyReportKindTakesOptions,
  type WeeklyReportFormDraft,
} from '../model/weeklyReportFormDraft'
import { fillWeeklyReportMessage, weeklyReportAutoItemKey, weeklyReportFieldKindKey } from '../model/weeklyReportFormLabels'
import type { WeeklyReportFormTranslator } from './weeklyReportFormText'

/** Inputs of the item editor shared by a Project form and a template. */
export type WeeklyReportFieldsEditorProps = {
  /** Items being edited. */
  draft: WeeklyReportFormDraft
  /** Prefix of every input identifier, so two editors on one screen stay apart. */
  idPrefix: string
  /** Whether every control is held, such as while a save is in flight. */
  disabled?: boolean
  /** Localized message resolver. */
  t: WeeklyReportFormTranslator
  /** Receives the items after a change. */
  onChange: (draft: WeeklyReportFormDraft) => void
  /** Test identifier of the editor. */
  testId?: string
}

/** Classes of the small buttons that reorder and remove one item. */
const rowButtonClassName = 'workbench-button-secondary inline-flex min-h-11 items-center justify-center px-3 sm:min-h-9'

/**
 * Renders the editor of one weekly report version: the automatic items as checkboxes, and the
 * written items with their name, input kind, whether they are required, and their options.
 *
 * @param props - Items being edited, identifier prefix, translator, and the change handler.
 * @returns The editor.
 */
export function WeeklyReportFieldsEditor({ disabled, draft, idPrefix, onChange, t, testId }: WeeklyReportFieldsEditorProps) {
  const canAdd = canAddWeeklyReportField(draft)
  return (
    <div className="grid gap-5" data-testid={testId}>
      <fieldset className="grid gap-2">
        <legend className="text-sm font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.auto.title')}</legend>
        <div className="grid gap-1 sm:grid-cols-2">
          {WEEKLY_REPORT_AUTO_ITEMS.map((item) => (
            <label className="flex min-h-11 min-w-0 items-center gap-2 text-sm text-[var(--workbench-text)] sm:min-h-9" key={item}>
              <input
                checked={draft.autoItems.includes(item)}
                className="h-4 w-4 shrink-0 accent-[var(--workbench-primary)]"
                data-testid={testId ? `${testId}-auto-${item}` : undefined}
                disabled={disabled}
                onChange={() => onChange(toggleWeeklyReportAutoItem(draft, item))}
                type="checkbox"
              />
              <span className="min-w-0 break-words">{t(weeklyReportAutoItemKey(item))}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <section className="grid gap-3">
        <h4 className="text-sm font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.written.title')}</h4>
        {draft.fields.length === 0
          ? <p className="text-sm text-[var(--workbench-muted)]">{t('weeklyReportForms.written.none')}</p>
          : null}
        {draft.fields.map((field, index) => {
          const labelId = `${idPrefix}-${field.fieldId}-label`
          const kindId = `${idPrefix}-${field.fieldId}-kind`
          const optionsId = `${idPrefix}-${field.fieldId}-options`
          const positionId = `${idPrefix}-${field.fieldId}-position`
          return (
            // The row is a group named by its position, so its move, remove, and required controls
            // can be told apart from those of the other items even while the item has no name.
            <fieldset
              aria-labelledby={positionId}
              className="workbench-panel-muted grid min-w-0 gap-3 p-3"
              data-testid={testId ? `${testId}-field-${field.fieldId}` : undefined}
              key={field.fieldId}
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-[var(--workbench-muted)]" id={positionId}>
                  {fillWeeklyReportMessage(t('weeklyReportForms.field.position'), { position: String(index + 1) })}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    className={rowButtonClassName}
                    disabled={disabled || index === 0}
                    onClick={() => onChange(moveWeeklyReportField(draft, field.fieldId, -1))}
                    type="button"
                  >
                    {t('weeklyReportForms.field.moveUp')}
                  </button>
                  <button
                    className={rowButtonClassName}
                    disabled={disabled || index === draft.fields.length - 1}
                    onClick={() => onChange(moveWeeklyReportField(draft, field.fieldId, 1))}
                    type="button"
                  >
                    {t('weeklyReportForms.field.moveDown')}
                  </button>
                  <button
                    className={rowButtonClassName}
                    data-testid={testId ? `${testId}-remove-${field.fieldId}` : undefined}
                    disabled={disabled}
                    onClick={() => onChange(removeWeeklyReportField(draft, field.fieldId))}
                    type="button"
                  >
                    {t('weeklyReportForms.field.remove')}
                  </button>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid min-w-0 gap-1">
                  <label className="text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={labelId}>
                    {t('weeklyReportForms.field.label')}
                  </label>
                  <input
                    className="workbench-input min-h-11 px-3 sm:min-h-9"
                    disabled={disabled}
                    id={labelId}
                    onChange={(event) => onChange(changeWeeklyReportField(draft, field.fieldId, { label: event.target.value }))}
                    type="text"
                    value={field.label}
                  />
                </div>
                <div className="grid min-w-0 gap-1">
                  <label className="text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={kindId}>
                    {t('weeklyReportForms.field.kind')}
                  </label>
                  <select
                    className="workbench-input min-h-11 px-3 sm:min-h-9"
                    disabled={disabled}
                    id={kindId}
                    onChange={(event) => {
                      const kind = event.target.value
                      if (isWeeklyReportFieldKind(kind)) onChange(changeWeeklyReportField(draft, field.fieldId, { kind }))
                    }}
                    value={field.kind}
                  >
                    {WEEKLY_REPORT_FIELD_KINDS.map((kind) => (
                      <option key={kind} value={kind}>{t(weeklyReportFieldKindKey(kind))}</option>
                    ))}
                  </select>
                </div>
              </div>
              <label className="flex min-h-11 min-w-0 items-center gap-2 text-sm text-[var(--workbench-text)] sm:min-h-9">
                <input
                  checked={field.required}
                  className="h-4 w-4 shrink-0 accent-[var(--workbench-primary)]"
                  disabled={disabled}
                  onChange={(event) => onChange(changeWeeklyReportField(draft, field.fieldId, { required: event.target.checked }))}
                  type="checkbox"
                />
                {t('weeklyReportForms.field.required')}
              </label>
              {weeklyReportKindTakesOptions(field.kind)
                ? (
                  <div className="grid min-w-0 gap-1">
                    <label className="text-xs font-semibold text-[var(--workbench-muted)]" htmlFor={optionsId}>
                      {t('weeklyReportForms.field.options')}
                    </label>
                    <textarea
                      className="workbench-input px-3 py-2"
                      disabled={disabled}
                      id={optionsId}
                      onChange={(event) => onChange(changeWeeklyReportField(draft, field.fieldId, { optionsText: event.target.value }))}
                      rows={3}
                      value={field.optionsText}
                    />
                  </div>
                )
                : null}
            </fieldset>
          )
        })}
        <div className="grid gap-1 sm:justify-items-start">
          <button
            className="workbench-button-secondary inline-flex min-h-11 w-full items-center justify-center px-4 sm:w-auto"
            data-testid={testId ? `${testId}-add` : undefined}
            disabled={disabled || !canAdd}
            onClick={() => onChange(addWeeklyReportField(draft))}
            type="button"
          >
            {t('weeklyReportForms.field.add')}
          </button>
          {canAdd
            ? null
            : (
              <p className="text-xs text-[var(--workbench-muted)]" role="status">
                {fillWeeklyReportMessage(t('weeklyReportForms.field.addLimit'), { max: String(WEEKLY_REPORT_FORM_MAX_FIELDS) })}
              </p>
            )}
        </div>
      </section>
    </div>
  )
}
