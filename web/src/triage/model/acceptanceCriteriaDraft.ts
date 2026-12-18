import {
  WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT,
  WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH,
  type TriageEntry,
} from '@mukuroji/contracts'
import type { MessageKey } from '../../shared/i18n/i18n'

/**
 * A request line that starts with a bullet, a number, a circled number, or a checkbox. An ASCII
 * bullet needs a space after it, so text such as `-5 °C` or `*.csv` stays a sentence.
 */
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]\s+|[•・‣◦]\s*|\d{1,2}(?:[.)]\s+|[．、）]\s*)|[①-⑳]\s*|\[[ xX]?\]\s*)(?<text>\S.*)$/u

/**
 * Builds the acceptance criteria a 起票 form starts with, from the request alone and without AI.
 *
 * Each list item in the request body becomes one criterion, because requesters usually list what
 * they expect that way. A request without a list gets one criterion that names the request, and
 * a failed Agent Run gets one about finishing the run. The operator edits the draft before
 * creating the Work Item.
 *
 * @param entry - Entry being accepted.
 * @param t - Localized message resolver.
 * @returns Criterion texts in request order, at most the Work Item limit; empty when the body is hidden.
 */
export function draftTriageAcceptanceCriteria(
  entry: Pick<TriageEntry, 'permission' | 'source' | 'sourcePreview'>,
  t: (key: MessageKey) => string,
): string[] {
  if (entry.permission.visibility !== 'full') return []
  const listed = [...new Set(entry.sourcePreview.body.split(/\r?\n/u).flatMap((line) => {
    // A Markdown task item ("- [ ] text") keeps only its text.
    const text = LIST_ITEM_PATTERN.exec(line)?.groups?.text?.replace(/^\[[ xX]?\]\s*/u, '').trim()
    return text ? [text.slice(0, WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH)] : []
  }))]
  if (listed.length > 0) return listed.slice(0, WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT)
  if (entry.source.kind === 'agent-run') return [t('triage.criteria.draft.agentRun')]
  const title = entry.sourcePreview.title.trim()
  if (!title) return []
  return [t('triage.criteria.draft.request').replace('{title}', title).slice(0, WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH)]
}
