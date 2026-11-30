import type { TeamInvestmentAssignments, WorkspaceInvestmentCategorySettings } from '@mukuroji/contracts'

/** One category a select offers: active categories, plus a retired one an item already holds. */
export type InvestmentCategoryChoice = {
  /** Category key. */
  key: string
  /** Whether the category is retired and kept only because an item holds it. */
  retired: boolean
}

/**
 * Sets or clears the category of one Project or Work Item.
 *
 * @param map - Saved categories keyed by ID.
 * @param id - Project or Work Item ID.
 * @param categoryKey - New category key, or an empty string to clear it.
 * @returns A copy of the map with the change.
 */
function setCategory(map: Readonly<Record<string, string>>, id: string, categoryKey: string): Readonly<Record<string, string>> {
  const next = Object.fromEntries(Object.entries(map).filter(([key]) => key !== id))
  return categoryKey === '' ? next : { ...next, [id]: categoryKey }
}

/**
 * Sets or clears a Project's default investment category.
 *
 * @param assignments - Edited assignments.
 * @param projectId - Project ID.
 * @param categoryKey - Category key, or an empty string to clear it.
 * @returns Assignments with the change.
 */
export function setProjectInvestmentCategory(
  assignments: TeamInvestmentAssignments,
  projectId: string,
  categoryKey: string,
): TeamInvestmentAssignments {
  return { ...assignments, projects: setCategory(assignments.projects, projectId, categoryKey) }
}

/**
 * Sets or clears a Work Item's own investment category.
 *
 * @param assignments - Edited assignments.
 * @param workItemId - Work Item ID.
 * @param categoryKey - Category key, or an empty string to clear it.
 * @returns Assignments with the change.
 */
export function setWorkItemInvestmentCategory(
  assignments: TeamInvestmentAssignments,
  workItemId: string,
  categoryKey: string,
): TeamInvestmentAssignments {
  return { ...assignments, workItems: setCategory(assignments.workItems, workItemId, categoryKey) }
}

/**
 * Lists the categories a select offers for one item.
 *
 * The server accepts a retired category only when the item already held it, so a retired
 * category is offered only for the item that holds it.
 *
 * @param settings - Workspace categories.
 * @param heldKey - Category the item holds now, if any.
 * @returns Offered categories in Workspace order.
 */
export function listInvestmentCategoryChoices(
  settings: WorkspaceInvestmentCategorySettings,
  heldKey: string | undefined,
): InvestmentCategoryChoice[] {
  const choices = settings.categories
    .filter((category) => category.active || category.key === heldKey)
    .map((category) => ({ key: category.key, retired: !category.active }))
  if (heldKey !== undefined && !choices.some((choice) => choice.key === heldKey)) {
    choices.push({ key: heldKey, retired: true })
  }
  return choices
}

/** Unsaved edits of a Team's assignments, with the saved assignments they were made from. */
export type InvestmentAssignmentsDraft = {
  /** Revision of the saved assignments the edits started from. */
  revision: number
  /** Saved assignments the edits started from, so only the edited items are reapplied. */
  base: TeamInvestmentAssignments
  /** Edited assignments. */
  value: TeamInvestmentAssignments
}

/**
 * Returns the draft the editor shows, and a draft that a newer save left behind.
 *
 * A draft made from an older revision is not shown as current, because saving it would replace the
 * newer assignments, but it is kept so the editor can offer to reapply or discard it.
 *
 * @param draft - Unsaved edits, if any.
 * @param savedRevision - Revision of the saved assignments, or undefined while they load.
 * @returns The current draft and the stale draft; at most one is set.
 */
export function splitInvestmentAssignmentsDraft(
  draft: InvestmentAssignmentsDraft | undefined,
  savedRevision: number | undefined,
): { current?: TeamInvestmentAssignments; stale?: InvestmentAssignmentsDraft } {
  if (!draft || savedRevision === undefined) return {}
  return draft.revision === savedRevision ? { current: draft.value } : { stale: draft }
}

/**
 * Reapplies a stale draft's edits on top of newer saved assignments.
 *
 * Only the items the manager changed from the draft's base are taken from the draft, including
 * items they cleared; every other item keeps the newer saved value, so another manager's changes to
 * other items survive. Where both changed the same item, the manager's edit wins, because they chose
 * to reapply it.
 *
 * @param draft - Stale draft with the assignments it started from.
 * @param latest - Newer saved assignments.
 * @returns Assignments to edit and save at the newer revision.
 */
export function rebaseInvestmentAssignmentsDraft(
  draft: InvestmentAssignmentsDraft,
  latest: TeamInvestmentAssignments,
): TeamInvestmentAssignments {
  return {
    projects: rebaseCategories(draft.base.projects, draft.value.projects, latest.projects),
    workItems: rebaseCategories(draft.base.workItems, draft.value.workItems, latest.workItems),
  }
}

/**
 * Applies the items a draft map changed from its base onto a newer map.
 *
 * @param base - Map the edits started from.
 * @param edited - Edited map.
 * @param latest - Newer saved map.
 * @returns The newer map with the edited items applied.
 */
function rebaseCategories(
  base: Readonly<Record<string, string>>,
  edited: Readonly<Record<string, string>>,
  latest: Readonly<Record<string, string>>,
): Record<string, string> {
  let result: Readonly<Record<string, string>> = latest
  for (const id of new Set([...Object.keys(base), ...Object.keys(edited)])) {
    const before = Object.hasOwn(base, id) ? base[id] : undefined
    const after = Object.hasOwn(edited, id) ? edited[id] : undefined
    if (before !== after) result = setCategory(result, id, after ?? '')
  }
  return { ...result }
}

/**
 * Returns whether the assignment editor must refuse edits and saves.
 *
 * While a stale draft waits to be reapplied or discarded, an edit or save would start from the
 * newer list and replace the kept edits, so both wait for that choice.
 *
 * @param isSaving - Whether a save is in flight.
 * @param staleDraft - Edits a newer save left behind, if any.
 * @returns Whether the editor's fields and save button are disabled.
 */
export function isInvestmentAssignmentsEditorLocked(
  isSaving: boolean,
  staleDraft: InvestmentAssignmentsDraft | undefined,
): boolean {
  return isSaving || staleDraft !== undefined
}

/**
 * Returns the category a new Work Item override gets.
 *
 * A chosen category the Workspace has since retired falls back to the first active one, so a
 * retired category is never newly assigned.
 *
 * @param settings - Workspace investment category settings, if loaded.
 * @param chosen - Category key the manager chose, or an empty string.
 * @returns The chosen key while it is active, else the first active key, else an empty string.
 */
export function resolveNewOverrideCategoryKey(
  settings: WorkspaceInvestmentCategorySettings | undefined,
  chosen: string,
): string {
  const active = settings?.categories.filter((category) => category.active) ?? []
  return active.some((category) => category.key === chosen) ? chosen : active[0]?.key ?? ''
}

/**
 * Returns whether a Work Item override can be added.
 *
 * @param isLocked - Whether the editor refuses edits.
 * @param workItemId - Chosen Work Item ID, or an empty string.
 * @param categoryKey - Resolved category key, or an empty string when no category is active.
 * @returns Whether the add button is enabled.
 */
export function canAddWorkItemOverride(isLocked: boolean, workItemId: string, categoryKey: string): boolean {
  return !isLocked && workItemId !== '' && categoryKey !== ''
}
