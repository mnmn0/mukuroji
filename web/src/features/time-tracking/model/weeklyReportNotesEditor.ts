import type { MyWeekReportReads } from './myWeek'
import type { PersonalWeeklyReportNotes } from './personalWeeklyReport'

/**
 * Saved notes of the week. Each Team stores its own draft; the member edits one set of notes,
 * which starts from the most recently saved draft and is saved into every Team.
 */
export type WeeklyReportNotesBase = {
  /** Saved draft revision per Team; 0 for a Team without saved notes. */
  revisions: Readonly<Record<string, number>>
  /** Notes of the most recently saved draft; empty when no Team holds any. */
  notes: PersonalWeeklyReportNotes
}

/** State of the notes editor. */
export type WeeklyReportEditorState = {
  /** Notes as the member is typing them. */
  notes: PersonalWeeklyReportNotes
  /** Saved notes the edit started from; a save expects these revisions. */
  base: WeeklyReportNotesBase
  /** Stored reports the state was last reconciled with. */
  seen: MyWeekReportReads
  /**
   * The latest successful read of each Team: a Team whose read failed keeps what was read before,
   * so a failed read is never taken for a Team without notes.
   */
  known: MyWeekReportReads
  /**
   * Notes of this editor's latest save, so the reads it produced are not taken for a save
   * elsewhere; dropped once the editor follows a save made elsewhere.
   */
  sent?: PersonalWeeklyReportNotes
  /**
   * Set while some Teams stay at older revisions because they hold a save from elsewhere that
   * this editor's save did not take; the notes then never follow a read on their own, so the
   * member chooses about those Teams.
   */
  heldBack?: true
}

/** Notes of a week nothing was saved for. */
const emptyWeeklyReportNotes: PersonalWeeklyReportNotes = { issues: '', reflection: '' }

/**
 * Tells whether two sets of notes are the same once surrounding whitespace is ignored, as the
 * server stores them trimmed.
 *
 * @param left - First notes.
 * @param right - Second notes.
 * @returns Whether both fields match.
 */
export function sameWeeklyReportNotes(left: PersonalWeeklyReportNotes, right: PersonalWeeklyReportNotes) {
  return left.issues.trim() === right.issues.trim() && left.reflection.trim() === right.reflection.trim()
}

/**
 * Tells whether two revision sets name the same saved drafts.
 *
 * @param left - First revisions.
 * @param right - Second revisions.
 * @returns Whether every Team holds the same revision in both.
 */
export function sameWeeklyReportRevisions(left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>) {
  const teams = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...teams].every((teamId) => left[teamId] === right[teamId])
}

/**
 * Reads the saved notes of the week: each Team's draft revision, and the notes of the most
 * recently saved draft when the Teams' drafts differ.
 *
 * @param reads - Stored reports of the Teams that take one.
 * @returns Saved revisions and notes; Teams whose report could not be read are left out.
 */
export function readWeeklyReportNotesBase(reads: MyWeekReportReads): WeeklyReportNotesBase {
  const revisions: Record<string, number> = {}
  let latest: { updatedAt: string; notes: PersonalWeeklyReportNotes } | undefined
  for (const [teamId, read] of Object.entries(reads)) {
    if (read.status !== 'loaded') continue
    const draft = read.report.draft
    revisions[teamId] = draft?.revision ?? 0
    if (draft && (!latest || draft.updatedAt > latest.updatedAt)) latest = { updatedAt: draft.updatedAt, notes: draft.notes }
  }
  return { revisions, notes: latest?.notes ?? emptyWeeklyReportNotes }
}

/**
 * Reconciles the editor with newly read reports, Team by Team. A Team whose new draft holds this
 * editor's latest save moves to that revision even when the member kept typing. Other new drafts
 * were saved elsewhere: notes without unsaved changes follow them, and unsaved changes stay tied
 * to the revisions those Teams had before, so saving over them is refused until the member chooses.
 *
 * @param state - Current state, or undefined before the first read.
 * @param reads - Stored reports just read.
 * @returns The next state.
 */
export function reconcileWeeklyReportEditor(state: WeeklyReportEditorState | undefined, reads: MyWeekReportReads): WeeklyReportEditorState {
  const known = keepLastLoadedReads(state?.known, reads)
  const saved = readWeeklyReportNotesBase(known)
  if (!state || sameWeeklyReportRevisions(state.base.revisions, saved.revisions)) {
    return { notes: state?.notes ?? saved.notes, base: saved, seen: reads, known, ...(state?.sent ? { sent: state.sent } : {}) }
  }
  const sent = state.sent
  const changedTeamIds = Object.keys(saved.revisions).filter((teamId) => saved.revisions[teamId] !== state.base.revisions[teamId])
  const ownTeamIds = new Set(changedTeamIds.filter((teamId) => {
    const read = known[teamId]
    return sent !== undefined && read?.status === 'loaded' && read.report.draft !== undefined &&
      sameWeeklyReportNotes(read.report.draft.notes, sent)
  }))
  const hasExternalSave = changedTeamIds.some((teamId) => !ownTeamIds.has(teamId))
  if (!hasExternalSave) {
    // Every new draft is this editor's own save, so its base moves while the typing stays.
    return { notes: state.notes, base: saved, seen: reads, known, ...(sent ? { sent } : {}) }
  }
  const externalTeamIds = changedTeamIds.filter((teamId) => !ownTeamIds.has(teamId))
  // Each Team saved elsewhere is judged by its own draft, not by the most recent draft of any Team,
  // which may be this editor's own save.
  const everyExternalHoldsTyped = externalTeamIds.every((teamId) => {
    const read = known[teamId]
    return read?.status === 'loaded' && sameWeeklyReportNotes(read.report.draft?.notes ?? emptyWeeklyReportNotes, state.notes)
  })
  const nothingUnsaved = !state.heldBack && ownTeamIds.size === 0 && sameWeeklyReportNotes(state.notes, state.base.notes)
  if (nothingUnsaved || everyExternalHoldsTyped) {
    // Nothing unsaved is lost by following the notes saved elsewhere. This editor's earlier save
    // is history then: keeping it would take another tab restoring those notes for its own save.
    return { notes: everyExternalHoldsTyped ? state.notes : saved.notes, base: saved, seen: reads, known }
  }
  if (ownTeamIds.size === 0) return { ...state, seen: reads, known }
  // Only the Teams that took this editor's save move; the others keep the revisions the typing
  // started from, so the member still chooses about the notes saved there. The base notes stay
  // those the held-back Teams were edited from, so a later read never takes the typing as saved
  // there and quietly moves those Teams past the notes saved elsewhere.
  const revisions = Object.fromEntries(Object.entries(state.base.revisions).map(([teamId, revision]) =>
    [teamId, ownTeamIds.has(teamId) ? saved.revisions[teamId] ?? revision : revision]))
  for (const teamId of ownTeamIds) revisions[teamId] = saved.revisions[teamId] ?? 0
  return { notes: state.notes, base: { revisions, notes: state.base.notes }, seen: reads, known, heldBack: true, ...(sent ? { sent } : {}) }
}

/**
 * Replaces the typing with the most recently saved notes and starts the edit from every Team's
 * saved revision. This ends any tie to this editor's earlier save, so a later save elsewhere that
 * holds those notes is not taken for its own.
 *
 * @param state - Current state.
 * @returns The state editing from the saved notes.
 */
export function loadSavedWeeklyReportNotes(state: WeeklyReportEditorState): WeeklyReportEditorState {
  const latest = readWeeklyReportNotesBase(state.known)
  return { notes: latest.notes, base: latest, seen: state.seen, known: state.known }
}

/**
 * Keeps the last successful read of a Team whose read now failed.
 *
 * @param previous - Reads kept so far, or undefined before the first read.
 * @param reads - Stored reports just read.
 * @returns The reads, with a failed Team's earlier successful read in its place.
 */
function keepLastLoadedReads(previous: MyWeekReportReads | undefined, reads: MyWeekReportReads): MyWeekReportReads {
  if (!previous) return reads
  return Object.fromEntries(Object.entries(reads).map(([teamId, read]) => {
    const earlier = previous[teamId]
    return [teamId, read.status === 'failed' && earlier?.status === 'loaded' ? earlier : read]
  }))
}

/**
 * Lists the Teams whose saved draft differs from the notes, each with the revision a save expects.
 *
 * @param reads - Stored reports of the Teams that take one.
 * @param notes - Notes to save.
 * @param revisions - Revisions the notes were edited from, per Team.
 * @param isSaving - Whether a save is in flight; the drafts read then may not be what the Teams
 *   will hold, so every Team is named and the queued save brings each to these notes.
 * @returns Teams to save into; nothing when every Team already holds the notes.
 */
export function planWeeklyReportNotesSave(
  reads: MyWeekReportReads,
  notes: PersonalWeeklyReportNotes,
  revisions: Readonly<Record<string, number>>,
  isSaving = false,
): Array<{ teamId: string; expectedRevision: number }> {
  return Object.entries(reads).flatMap(([teamId, read]) => {
    if (read.status !== 'loaded') return []
    if (!isSaving && sameWeeklyReportNotes(read.report.draft?.notes ?? emptyWeeklyReportNotes, notes)) return []
    return [{ teamId, expectedRevision: revisions[teamId] ?? read.report.draft?.revision ?? 0 }]
  })
}
