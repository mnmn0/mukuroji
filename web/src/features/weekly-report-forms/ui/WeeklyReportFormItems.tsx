import type { WeeklyReportFormContent, WeeklyReportFormTemplateReference } from '@mukuroji/contracts'
import { fillWeeklyReportMessage, weeklyReportAutoItemKey, weeklyReportFieldKindKey } from '../model/weeklyReportFormLabels'
import type { WeeklyReportFormTranslator } from './weeklyReportFormText'

/** Inputs of the read-only item list. */
export type WeeklyReportFormItemsProps = {
  /** Items of one form version or one template version. */
  content: WeeklyReportFormContent
  /** Template version the content was copied from, when a template was used. */
  template?: WeeklyReportFormTemplateReference
  /** Localized message resolver. */
  t: WeeklyReportFormTranslator
  /** Test identifier of the list. */
  testId?: string
}

/**
 * Renders the items of one weekly report version as a read-only list: the items filled from
 * records, then the items a member writes, in the order they are asked.
 *
 * @param props - Items, template provenance, and the translator.
 * @returns The item list.
 */
export function WeeklyReportFormItems({ content, t, template, testId }: WeeklyReportFormItemsProps) {
  return (
    <div className="grid gap-4" data-testid={testId}>
      {template
        ? (
          <p className="text-sm text-[var(--workbench-muted)]" data-testid={testId ? `${testId}-template` : undefined}>
            {fillWeeklyReportMessage(t('weeklyReportForms.fromTemplate'), {
              name: template.name,
              version: String(template.templateVersion),
            })}
          </p>
        )
        : null}
      <section className="grid gap-2">
        <h4 className="text-sm font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.auto.title')}</h4>
        {content.autoItems.length === 0
          ? <p className="text-sm text-[var(--workbench-muted)]">{t('weeklyReportForms.auto.none')}</p>
          : (
            <ul className="grid gap-1 text-sm text-[var(--workbench-text)]">
              {content.autoItems.map((item) => (
                <li className="flex min-w-0 items-start gap-2" key={item}>
                  <span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--workbench-text)]" />
                  <span className="min-w-0 break-words">{t(weeklyReportAutoItemKey(item))}</span>
                </li>
              ))}
            </ul>
          )}
      </section>
      <section className="grid gap-2">
        <h4 className="text-sm font-semibold text-[var(--workbench-text)]">{t('weeklyReportForms.written.title')}</h4>
        {content.fields.length === 0
          ? <p className="text-sm text-[var(--workbench-muted)]">{t('weeklyReportForms.written.none')}</p>
          : (
            <ol className="grid gap-2">
              {content.fields.map((field, index) => (
                <li
                  className="workbench-panel-muted grid gap-1 px-3 py-2"
                  data-testid={testId ? `${testId}-field-${field.fieldId}` : undefined}
                  key={field.fieldId}
                >
                  <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium text-[var(--workbench-text)]">
                    <span className="tabular-nums text-[var(--workbench-muted)]">{index + 1}.</span>
                    <span className="min-w-0 break-words">{field.label}</span>
                    <span className="workbench-badge">{t(weeklyReportFieldKindKey(field.kind))}</span>
                    {field.required
                      ? <span className="workbench-badge text-[var(--workbench-text)]">{t('weeklyReportForms.field.required')}</span>
                      : null}
                  </p>
                  {field.options && field.options.length > 0
                    ? <p className="min-w-0 break-words text-sm text-[var(--workbench-muted)]">{field.options.join(' / ')}</p>
                    : null}
                </li>
              ))}
            </ol>
          )}
      </section>
    </div>
  )
}
