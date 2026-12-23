import {
  WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT,
  WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH,
  type WorkItemAcceptanceCriterion,
  type WorkItemAcceptanceCriterionInput,
  type WorkItemAcceptanceCriterionMarker,
} from '@mukuroji/contracts'

/** Form field that carries an open acceptance criteria draft with the Work Item editor form. */
export const ACCEPTANCE_CRITERIA_DRAFT_FORM_FIELD = 'acceptanceCriteriaDraft'

/**
 * One editable acceptance criterion row.
 */
export type AcceptanceCriterionDraftRow = {
  /** Stable React key for the row. */
  key: string
  /** Identifier of the stored criterion this row edits; absent for a new row. */
  criterionId?: string
  /** Condition text as typed. */
  text: string
  /** Whether the condition is met. */
  satisfied: boolean
  /** Who marked the stored criterion met; absent for a new row or one stored unmet. */
  satisfiedBy?: WorkItemAcceptanceCriterionMarker
  /** Whether the person saving the draft marks the met criterion again as their own confirmation. */
  reconfirm?: boolean
}

/** Who may be recorded as having marked a criterion met. */
const ACCEPTANCE_CRITERION_MARKERS: readonly WorkItemAcceptanceCriterionMarker[] = ['person', 'agent', 'automation']

/**
 * Reason an acceptance criteria draft cannot be saved.
 */
export type AcceptanceCriteriaDraftError = 'invalid-draft' | 'missing-text' | 'text-too-long' | 'too-many'

/**
 * Result of converting draft rows into a request list.
 */
export type AcceptanceCriteriaDraftParseResult =
  | {
    /** Request-ready replacement list. */
    criteria: WorkItemAcceptanceCriterionInput[]
  }
  | {
    /** Why the draft is invalid. */
    error: AcceptanceCriteriaDraftError
    /** Row that caused the error, when a single row is at fault. */
    rowKey?: string
  }

/**
 * Converts stored criteria into editable rows.
 *
 * @param criteria - Criteria stored on the Work Item.
 * @returns One row per criterion, keyed by its stored identifier.
 */
export function toAcceptanceCriterionDraftRows(
  criteria: readonly WorkItemAcceptanceCriterion[] | undefined,
): AcceptanceCriterionDraftRow[] {
  return (criteria ?? []).map((criterion) => ({
    key: criterion.id,
    criterionId: criterion.id,
    text: criterion.text,
    satisfied: criterion.satisfied,
    ...(criterion.satisfiedBy ? { satisfiedBy: criterion.satisfiedBy } : {}),
  }))
}

/**
 * Creates an empty row for a new criterion.
 *
 * @param key - Unique React key for the row.
 * @returns An unmet row without text.
 */
export function createEmptyAcceptanceCriterionDraftRow(key: string): AcceptanceCriterionDraftRow {
  return { key, text: '', satisfied: false }
}

/**
 * Creates the rows a new Work Item's draft starts with, such as criteria copied from a duplicate
 * or a template. Every row is a new, unmet criterion.
 *
 * @param texts - Criterion texts in order.
 * @returns Rows keyed `new-1`, `new-2`, and so on.
 */
export function createNewAcceptanceCriterionDraftRows(texts: readonly string[]): AcceptanceCriterionDraftRow[] {
  return texts.map((text, index) => ({ ...createEmptyAcceptanceCriterionDraftRow(`new-${index + 1}`), text }))
}

/**
 * Converts draft rows into a complete replacement list for the API.
 *
 * @param rows - Rows being edited.
 * @returns The request list, or the first problem found.
 */
export function parseAcceptanceCriterionDraftRows(
  rows: readonly AcceptanceCriterionDraftRow[],
): AcceptanceCriteriaDraftParseResult {
  if (rows.length > WORK_ITEM_ACCEPTANCE_CRITERIA_LIMIT) {
    return { error: 'too-many' }
  }
  const criteria: WorkItemAcceptanceCriterionInput[] = []
  for (const row of rows) {
    const text = row.text.trim()
    if (!text) return { error: 'missing-text', rowKey: row.key }
    if (text.length > WORK_ITEM_ACCEPTANCE_CRITERION_TEXT_MAX_LENGTH) return { error: 'text-too-long', rowKey: row.key }
    criteria.push({
      ...(row.criterionId ? { id: row.criterionId } : {}),
      text,
      satisfied: row.satisfied,
      ...(row.satisfied && row.reconfirm === true ? { reconfirm: true } : {}),
    })
  }
  return { criteria }
}

/**
 * Counts the criteria that are met.
 *
 * @param criteria - Criteria stored on the Work Item.
 * @returns Met and total counts.
 */
export function countSatisfiedAcceptanceCriteria(
  criteria: readonly WorkItemAcceptanceCriterion[] | undefined,
): { satisfied: number; total: number } {
  const list = criteria ?? []
  return { satisfied: list.filter((criterion) => criterion.satisfied).length, total: list.length }
}

/**
 * Chooses the acceptance criteria the completion Gate checklist reads: the open draft when one is
 * being edited, because the editor saves it with the same update the Gate judges, else the saved list.
 *
 * @param rows - Rows of the open draft; absent while the saved list is only shown.
 * @param saved - Criteria stored on the Work Item.
 * @returns Criteria to evaluate, with a new row keyed by its draft key. A row the person marks met,
 * newly, with `reconfirm`, or with changed text, counts as marked by a person, as the server records it.
 */
export function selectCompletionGateAcceptanceCriteria(
  rows: readonly AcceptanceCriterionDraftRow[] | undefined,
  saved: readonly WorkItemAcceptanceCriterion[] | undefined,
): readonly WorkItemAcceptanceCriterion[] | undefined {
  if (rows === undefined) return saved
  return rows.map((row) => {
    const criterion = { id: row.criterionId ?? row.key, text: row.text, satisfied: row.satisfied }
    if (!row.satisfied) return criterion
    // The server keeps an earlier marker only for a criterion that stays met with the same text.
    const previous = saved?.find((savedCriterion) => savedCriterion.id === row.criterionId)
    const keepsMarker = row.reconfirm !== true && previous?.satisfied === true && previous.text === row.text.trim()
    if (!keepsMarker) return { ...criterion, satisfiedBy: 'person' as const }
    // A criterion saved without a marker keeps none, so it does not count as confirmed by a person.
    return previous.satisfiedBy === undefined ? criterion : { ...criterion, satisfiedBy: previous.satisfiedBy }
  })
}

/**
 * Serializes draft rows for the editor form's hidden field.
 *
 * @param rows - Rows being edited.
 * @returns JSON text of the rows.
 */
export function serializeAcceptanceCriterionDraftRows(rows: readonly AcceptanceCriterionDraftRow[]): string {
  return JSON.stringify(rows)
}

/**
 * Reads an open acceptance criteria draft submitted with the Work Item editor form.
 *
 * @param formData - Submitted editor form data.
 * @returns The request list or a draft error, or undefined when no draft is open.
 */
export function readAcceptanceCriteriaDraftSubmission(formData: FormData): AcceptanceCriteriaDraftParseResult | undefined {
  const value = formData.get(ACCEPTANCE_CRITERIA_DRAFT_FORM_FIELD)
  if (typeof value !== 'string') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return { error: 'invalid-draft' }
  }
  if (!Array.isArray(parsed) || !parsed.every(isAcceptanceCriterionDraftRow)) {
    return { error: 'invalid-draft' }
  }
  return parseAcceptanceCriterionDraftRows(parsed)
}

/**
 * Checks the shape of one serialized draft row.
 *
 * @param value - Parsed JSON entry.
 * @returns Whether the entry is a draft row.
 */
function isAcceptanceCriterionDraftRow(value: unknown): value is AcceptanceCriterionDraftRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const criterionId: unknown = Reflect.get(value, 'criterionId')
  const satisfiedBy: unknown = Reflect.get(value, 'satisfiedBy')
  const reconfirm: unknown = Reflect.get(value, 'reconfirm')
  return typeof Reflect.get(value, 'key') === 'string' &&
    (criterionId === undefined || typeof criterionId === 'string') &&
    typeof Reflect.get(value, 'text') === 'string' &&
    typeof Reflect.get(value, 'satisfied') === 'boolean' &&
    (satisfiedBy === undefined || ACCEPTANCE_CRITERION_MARKERS.some((marker) => marker === satisfiedBy)) &&
    (reconfirm === undefined || typeof reconfirm === 'boolean')
}
