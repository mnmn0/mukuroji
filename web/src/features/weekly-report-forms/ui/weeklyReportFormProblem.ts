import { fillWeeklyReportMessage } from '../model/weeklyReportFormLabels'
import type { WeeklyReportFormDraftProblem } from '../model/weeklyReportFormDraft'
import type { WeeklyReportFormTranslator } from './weeklyReportFormText'

/**
 * Turns a draft problem into the message shown under the editor, in the display locale.
 *
 * @param problem - Why the draft cannot be saved yet.
 * @param t - Localized message resolver.
 * @returns The message.
 */
export function describeWeeklyReportFormDraftProblem(
  problem: WeeklyReportFormDraftProblem,
  t: WeeklyReportFormTranslator,
): string {
  const item = String(problem.item)
  switch (problem.kind) {
    case 'label-missing':
      return fillWeeklyReportMessage(t('weeklyReportForms.invalid.labelMissing'), { item })
    case 'options-missing':
      return fillWeeklyReportMessage(t('weeklyReportForms.invalid.optionsMissing'), { item })
    case 'option-repeated':
      return fillWeeklyReportMessage(t('weeklyReportForms.invalid.optionRepeated'), { item })
    case 'item-invalid':
      return fillWeeklyReportMessage(t('weeklyReportForms.invalid.item'), { item })
    case 'other':
      return t('weeklyReportForms.invalid.other')
  }
}
