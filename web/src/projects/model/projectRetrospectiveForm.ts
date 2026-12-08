import {
  PROJECT_RETROSPECTIVE_LESSONS_MAX,
  PROJECT_RETROSPECTIVE_UNFINISHED_MAX,
  type CanonicalWorkItem,
  type ProjectDecisionEntry,
  type ProjectRaidEntry,
  type ProjectRetrospective,
  type ProjectRetrospectiveDisposition,
  type ProjectRetrospectiveEvidence,
  type ProjectRetrospectiveInput,
  type ProjectRetrospectiveLessonKind,
} from '@mukuroji/contracts'

/** One lesson while the manager edits it. */
export type RetrospectiveFormLesson = {
  /** Stable key for rendering; not stored. */
  key: string
  /** Change next time, or keep doing. */
  kind: ProjectRetrospectiveLessonKind
  /** The lesson. */
  text: string
  /** Records the lesson rests on. */
  evidence: ProjectRetrospectiveEvidence[]
}

/** Destination of one unfinished Work Item while the manager edits it. */
export type RetrospectiveFormUnfinished = {
  /** Unfinished Work Item. */
  workItemId: string
  /** Title shown in the list. */
  title: string
  /** Where the Work Item goes. */
  disposition: ProjectRetrospectiveDisposition
  /** Project the Work Item moves to; empty until chosen. */
  destinationProjectId: string
}

/** Retrospective form state. */
export type RetrospectiveForm = {
  /** What a later reader should know first. */
  summary: string
  /** Lessons in display order. */
  lessons: RetrospectiveFormLesson[]
  /** Destinations of the Project's unfinished Work Items. */
  unfinished: RetrospectiveFormUnfinished[]
}

/** Counter that keeps lesson keys unique within the page. */
let nextLessonKey = 0

/**
 * Creates a new lesson key.
 *
 * @returns A key unique within the page.
 */
function createLessonKey() {
  nextLessonKey += 1
  return `lesson-${nextLessonKey}`
}

/**
 * Creates an empty lesson of a kind.
 *
 * @param kind - Change or keep.
 * @returns The lesson.
 */
export function createEmptyRetrospectiveLesson(kind: ProjectRetrospectiveLessonKind): RetrospectiveFormLesson {
  return { key: createLessonKey(), kind, text: '', evidence: [] }
}

/**
 * Tells whether a Work Item is still open.
 *
 * @param workItem - Work Item to check.
 * @returns Whether it is neither completed nor canceled.
 */
function isUnfinished(workItem: CanonicalWorkItem): boolean {
  return workItem.statusCategory !== 'completed' && workItem.statusCategory !== 'canceled'
}

/**
 * Lists the unfinished Work Items that have no row yet, in Work Item order.
 *
 * @param rows - Rows already on the form.
 * @param workItems - The Project's Work Items, or `undefined` when the caller cannot read them.
 * @returns New rows, left open, before the storage limit is applied.
 */
function listNewUnfinished(
  rows: readonly RetrospectiveFormUnfinished[],
  workItems: readonly CanonicalWorkItem[] | undefined,
): RetrospectiveFormUnfinished[] {
  const listed = new Set(rows.map((item) => item.workItemId))
  return (workItems ?? [])
    .filter((workItem) => !listed.has(workItem.id) && isUnfinished(workItem))
    .map((workItem) => ({ workItemId: workItem.id, title: workItem.title, disposition: 'left-open', destinationProjectId: '' }))
}

/**
 * Brings the unfinished rows in line with the Project's current Work Items. A row that was never
 * saved disappears once its Work Item is no longer an unfinished Work Item of the Project (it was
 * moved, finished, or reassigned elsewhere since the page opened), so the save does not name a
 * Work Item the server refuses. Without readable Work Items only saved rows stay. Saved rows always
 * stay with their decisions. Every unfinished Work
 * Item without a row gets one, left open, up to the storage limit, so Work Items that load after
 * the form was built join it without dropping edits in progress.
 *
 * @param form - Current form.
 * @param workItems - The Project's Work Items, or `undefined` when the caller cannot read them.
 * @param saved - Stored retrospective whose rows always stay, or `null` before the first save.
 * @returns The form, or the same object when nothing changed.
 */
export function mergeUnfinishedWorkItems(
  form: RetrospectiveForm,
  workItems: readonly CanonicalWorkItem[] | undefined,
  saved: ProjectRetrospective | null,
): RetrospectiveForm {
  const savedIds = new Set((saved?.unfinishedWorkItems ?? []).map((item) => item.workItemId))
  const openIds = new Set((workItems ?? []).filter(isUnfinished).map((workItem) => workItem.id))
  // Without readable Work Items (none loaded yet, or access was lost) only saved rows stay, so the
  // form never shows Work Items the caller can no longer read.
  const kept = form.unfinished.filter((item) => savedIds.has(item.workItemId) || openIds.has(item.workItemId))
  // New rows fill only the room left, so rows already on the form are never cut off here.
  const added = listNewUnfinished(kept, workItems).slice(0, Math.max(0, PROJECT_RETROSPECTIVE_UNFINISHED_MAX - kept.length))
  if (added.length === 0 && kept.length === form.unfinished.length) return form
  return { ...form, unfinished: [...kept, ...added] }
}

/**
 * Adds the rows of a stored retrospective that the form does not have, with their saved decisions,
 * so saving the form on top of that retrospective does not drop them. Rows the form already has
 * keep the decision on the form. When the rows do not fit, rows that are only listed from the
 * Work Items and still left open give way; if that is not enough room, every row stays and the
 * form holds more rows than a save accepts (see `hasTooManyUnfinished`), so nothing is dropped
 * without the manager seeing it.
 *
 * @param form - Current form.
 * @param saved - Stored retrospective read after a conflict, or `null`.
 * @returns The form, or the same object when nothing was added.
 */
export function addSavedUnfinished(form: RetrospectiveForm, saved: ProjectRetrospective | null): RetrospectiveForm {
  const formIds = new Set(form.unfinished.map((item) => item.workItemId))
  const added = (saved?.unfinishedWorkItems ?? []).filter((item) => !formIds.has(item.workItemId)).map(toFormUnfinished)
  if (added.length === 0) return form
  const savedIds = new Set((saved?.unfinishedWorkItems ?? []).map((item) => item.workItemId))
  let excess = form.unfinished.length + added.length - PROJECT_RETROSPECTIVE_UNFINISHED_MAX
  const kept = [...form.unfinished].reverse().filter((item) => {
    if (excess <= 0 || savedIds.has(item.workItemId) || item.disposition !== 'left-open') return true
    excess -= 1
    return false
  }).reverse()
  return { ...form, unfinished: [...kept, ...added] }
}

/**
 * Tells whether the form holds more unfinished rows than a save accepts. This happens only when
 * rows of a later revision were added after a conflict and no row could give way for them.
 *
 * @param form - Current form.
 * @returns Whether the form has more rows than a retrospective can store.
 */
export function hasTooManyUnfinished(form: RetrospectiveForm): boolean {
  return form.unfinished.length > PROJECT_RETROSPECTIVE_UNFINISHED_MAX
}

/**
 * Builds the form row of a stored unfinished Work Item.
 *
 * @param item - Stored row.
 * @returns The form row with the saved decision.
 */
function toFormUnfinished(item: ProjectRetrospective['unfinishedWorkItems'][number]): RetrospectiveFormUnfinished {
  return {
    workItemId: item.workItemId,
    title: item.title,
    disposition: item.disposition,
    destinationProjectId: item.destinationProjectId ?? '',
  }
}

/**
 * Applies an edit or a save response made on the shown form to the stored form. Rows the shown
 * form hides while the Work Items cannot be read stay in the stored form, and so does a decision
 * held back while a locked row shows its saved decision, even when a save response returns another
 * decision for that row, so both come back once the Work Items are read again or until the manager
 * discards them. Other rows the edit changed are taken from the edit. A kept decision takes its
 * title from the edit, so a renamed Work Item shows its current title.
 *
 * @param stored - Form as held, including rows that are hidden or held back now.
 * @param shown - Form the edit was made on.
 * @param next - Form after the edit.
 * @returns The form to hold.
 */
export function keepHiddenUnfinished(
  stored: RetrospectiveForm,
  shown: RetrospectiveForm,
  next: RetrospectiveForm,
): RetrospectiveForm {
  const storedRows = new Map(stored.unfinished.map((item) => [item.workItemId, item]))
  const shownRows = new Map(shown.unfinished.map((item) => [item.workItemId, item]))
  const nextIds = new Set(next.unfinished.map((item) => item.workItemId))
  // A held row, and a row the edit left as shown, keep the decision of the stored form. A hidden
  // row holds a decision unless it is left open (see `hasHiddenDecision`), including when a save
  // response brings it back.
  const unfinished = next.unfinished.map((item) => {
    const shownRow = shownRows.get(item.workItemId)
    const storedRow = storedRows.get(item.workItemId)
    if (!storedRow) return item
    const held = shownRow ? !sameDecision(storedRow, shownRow) : storedRow.disposition !== 'left-open'
    return held || (shownRow && sameDecision(shownRow, item))
      ? { ...item, disposition: storedRow.disposition, destinationProjectId: storedRow.destinationProjectId }
      : item
  })
  const hidden = stored.unfinished.filter((item) => !shownRows.has(item.workItemId) && !nextIds.has(item.workItemId))
  return { ...next, unfinished: [...unfinished, ...hidden] }
}

/**
 * Tells whether two rows hold the same decision.
 *
 * @param left - One row.
 * @param right - The other row.
 * @returns Whether the disposition and the destination match.
 */
function sameDecision(left: RetrospectiveFormUnfinished, right: RetrospectiveFormUnfinished): boolean {
  return left.disposition === right.disposition && left.destinationProjectId === right.destinationProjectId
}

/**
 * Counts unfinished Work Items the form cannot list because a retrospective holds at most
 * `PROJECT_RETROSPECTIVE_UNFINISHED_MAX` rows.
 *
 * @param form - Current form.
 * @param workItems - The Project's Work Items, or `undefined` when the caller cannot read them.
 * @returns How many unfinished Work Items have no row.
 */
export function countUnlistedUnfinished(
  form: RetrospectiveForm,
  workItems: readonly CanonicalWorkItem[] | undefined,
): number {
  return listNewUnfinished(form.unfinished, workItems).length
}

/**
 * Finds the saved rows whose Work Item no longer belongs to the Project. The server accepts a
 * changed decision only for a Work Item that still belongs to the Project, so these rows keep their
 * saved decision. An archived Work Item still belongs to the Project, so the IDs include them.
 *
 * @param saved - Stored retrospective, or `null`.
 * @param projectWorkItemIds - IDs of every Work Item of the Project, archived ones included, or
 *   `undefined` when they could not be read.
 * @returns IDs of the saved rows that can no longer be changed; empty while the Work Items are unread.
 */
export function findMovedOutUnfinished(
  saved: ProjectRetrospective | null,
  projectWorkItemIds: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  if (!saved || projectWorkItemIds === undefined) return new Set()
  return new Set(saved.unfinishedWorkItems.map((item) => item.workItemId).filter((id) => !projectWorkItemIds.has(id)))
}

/**
 * Shows the saved decision on each locked row, so an edit that cannot be checked against the
 * Project now is not sent to a save the server could refuse. The edit stays in the stored form
 * (see `keepHiddenUnfinished`) and counts as a held decision (see `hasHiddenDecision`).
 *
 * @param form - Form shown on the screen.
 * @param saved - Stored retrospective, or `null`.
 * @param locked - IDs of the rows that can no longer be changed (see `findMovedOutUnfinished`).
 * @returns The form with the locked rows as saved, or the same form when nothing differs.
 */
export function keepLockedUnfinished(
  form: RetrospectiveForm,
  saved: ProjectRetrospective | null,
  locked: ReadonlySet<string>,
): RetrospectiveForm {
  if (!saved || locked.size === 0) return form
  const savedRows = new Map(saved.unfinishedWorkItems.map((item) => [item.workItemId, toFormUnfinished(item)]))
  let changed = false
  const unfinished = form.unfinished.map((row) => {
    const savedRow = locked.has(row.workItemId) ? savedRows.get(row.workItemId) : undefined
    if (!savedRow || sameDecision(savedRow, row)) return row
    changed = true
    return savedRow
  })
  return changed ? { ...form, unfinished } : form
}

/**
 * Builds the form from the stored retrospective and the Project's current Work Items. Every saved
 * row stays with its decision, even after the Work Item was moved, cancelled, or completed as
 * recorded; every other unfinished Work Item of the Team's Project gets a new row left open.
 *
 * @param retrospective - Stored retrospective, or `null`.
 * @param workItems - The Project's Work Items, or `undefined` when the caller cannot read them.
 * @returns The form state.
 */
export function createRetrospectiveForm(
  retrospective: ProjectRetrospective | null,
  workItems: readonly CanonicalWorkItem[] | undefined,
): RetrospectiveForm {
  return mergeUnfinishedWorkItems({
    summary: retrospective?.summary ?? '',
    lessons: (retrospective?.lessons ?? []).map((lesson) => ({ ...lesson, key: createLessonKey() })),
    unfinished: (retrospective?.unfinishedWorkItems ?? []).map(toFormUnfinished),
  }, workItems, retrospective)
}

/**
 * Drafts lessons from the Project's records: issues, risks, and approved change requests become
 * things to change next time, and decisions that still hold become things to keep. A record that
 * an existing lesson already cites is skipped, so drafting twice adds nothing.
 *
 * @param form - Current form.
 * @param raidEntries - The Project's risk log.
 * @param decisions - The Project's decision log.
 * @returns Lessons to append, at most up to the lesson limit.
 */
export function draftRetrospectiveLessons(
  form: RetrospectiveForm,
  raidEntries: readonly ProjectRaidEntry[],
  decisions: readonly ProjectDecisionEntry[],
): RetrospectiveFormLesson[] {
  const cited = new Set(form.lessons.flatMap((lesson) => lesson.evidence.map((ref) => `${ref.kind}:${ref.id}`)))
  const drafts: RetrospectiveFormLesson[] = []
  /**
   * Adds a drafted lesson for a record no lesson cites yet.
   *
   * @param kind - Kind of the drafted lesson.
   * @param evidence - Record the lesson cites.
   */
  const add = (kind: ProjectRetrospectiveLessonKind, evidence: ProjectRetrospectiveEvidence) => {
    if (cited.has(`${evidence.kind}:${evidence.id}`)) return
    cited.add(`${evidence.kind}:${evidence.id}`)
    drafts.push({ key: createLessonKey(), kind, text: evidence.label, evidence: [evidence] })
  }
  for (const entry of raidEntries) {
    const isChange = entry.kind !== 'change-request' || entry.decision?.outcome === 'approved'
    if (isChange) add('change', { kind: 'raid', id: entry.id, label: entry.title })
  }
  for (const entry of decisions) {
    if (entry.status === 'active') add('keep', { kind: 'decision', id: entry.id, label: entry.title })
  }
  return drafts.slice(0, Math.max(0, PROJECT_RETROSPECTIVE_LESSONS_MAX - form.lessons.length))
}

/**
 * Builds the save request body from the form. Blank lessons are left out.
 *
 * @param form - Current form.
 * @param confirmed - Whether the manager confirms the retrospective with this save.
 * @returns The retrospective input.
 */
export function createRetrospectiveInput(form: RetrospectiveForm, confirmed: boolean): ProjectRetrospectiveInput {
  return {
    summary: form.summary.trim(),
    lessons: form.lessons
      .filter((lesson) => lesson.text.trim().length > 0)
      .map((lesson) => ({
        kind: lesson.kind,
        text: lesson.text.trim(),
        evidence: lesson.evidence.map(({ kind, id }) => ({ kind, id })),
      })),
    unfinishedWorkItems: form.unfinished.map((item) => item.disposition === 'moved'
      ? { workItemId: item.workItemId, disposition: 'moved', destinationProjectId: item.destinationProjectId }
      : { workItemId: item.workItemId, disposition: item.disposition }),
    confirmed,
  }
}

/**
 * Tells why the form cannot be saved yet.
 *
 * @param form - Current form.
 * @returns `missing-destination` when a moved Work Item has no destination, otherwise `undefined`.
 */
export function findRetrospectiveFormProblem(form: RetrospectiveForm): 'missing-destination' | undefined {
  return form.unfinished.some((item) => item.disposition === 'moved' && item.destinationProjectId === '')
    ? 'missing-destination'
    : undefined
}

/**
 * Tells whether a lesson cites records but has no text yet. Saving drops a lesson without text, so
 * its evidence would be lost; the manager writes the lesson or removes it first.
 *
 * @param form - Current form.
 * @returns Whether any lesson has evidence and no text.
 */
export function hasIncompleteLesson(form: RetrospectiveForm): boolean {
  return form.lessons.some((lesson) => lesson.text.trim().length === 0 && lesson.evidence.length > 0)
}

/**
 * Tells whether a form that was never saved holds anything the manager entered: a summary, a
 * lesson, or a decision other than leaving a Work Item open. Rows listed from the Work Items and
 * left open are not entries, so they may come and go with the Work Items without asking for a save.
 *
 * @param form - Current form.
 * @returns Whether the form holds entries.
 */
export function hasRetrospectiveEntries(form: RetrospectiveForm): boolean {
  const input = createRetrospectiveInput(form, false)
  return input.summary.length > 0
    || input.lessons.length > 0
    || input.unfinishedWorkItems.some((item) => item.disposition !== 'left-open')
}

/**
 * Tells whether the stored form holds a decision the shown form leaves out: a row hidden while the
 * Work Items cannot be read with a decision other than leaving the Work Item open, or a locked row
 * whose edit is held back while its saved decision is shown. A save sends the shown form, so such
 * a decision is not saved yet.
 *
 * @param stored - Form as held, including rows that are hidden or held back now.
 * @param shown - Form on screen.
 * @returns Whether a decision is held back from the shown form.
 */
export function hasHiddenDecision(stored: RetrospectiveForm, shown: RetrospectiveForm): boolean {
  const shownRows = new Map(shown.unfinished.map((item) => [item.workItemId, item]))
  return stored.unfinished.some((item) => {
    const shownRow = shownRows.get(item.workItemId)
    return shownRow ? !sameDecision(shownRow, item) : item.disposition !== 'left-open'
  })
}
