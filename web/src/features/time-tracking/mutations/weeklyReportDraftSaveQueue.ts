import type { WeeklyReportNotes } from '@mukuroji/contracts'
import type { WeeklyReportActionResult } from '../model/myWeekSubmission'

/** One Team a save of the notes goes to, with the draft revision the save expects. */
export type WeeklyReportDraftTarget = {
  /** Team whose draft is saved. */
  teamId: string
  /** Draft revision the save expects. */
  expectedRevision: number
}

/** Outcome of one save of the notes into one Team. */
export type WeeklyReportDraftSaveResult = {
  /** Team the save went to. */
  teamId: string
  /** Outcome. */
  result: WeeklyReportActionResult
  /** Draft revision the Team holds after a successful save. */
  revision?: number
}

/**
 * Saves the notes into one Team's draft.
 *
 * @param target - Team and expected revision.
 * @param notes - Notes to save.
 * @returns The outcome and, on success, the new revision.
 */
export type SaveWeeklyReportDraft = (target: WeeklyReportDraftTarget, notes: WeeklyReportNotes) => Promise<WeeklyReportDraftSaveResult>

/**
 * Saves the notes into several Teams.
 *
 * @param targets - Teams with the revisions the save expects.
 * @param notes - Notes to save.
 * @returns The combined outcome of every save asked for until the queue emptied.
 */
export type QueuedWeeklyReportDraftSave = (targets: readonly WeeklyReportDraftTarget[], notes: WeeklyReportNotes) => Promise<WeeklyReportActionResult>

/**
 * Combines the outcomes of one save round: any conflict wins, then any other failure.
 *
 * @param results - Outcome per Team.
 * @returns The combined outcome.
 */
function combine(results: readonly WeeklyReportDraftSaveResult[]): WeeklyReportActionResult {
  return results.find((entry) => entry.result === 'conflict')?.result ??
    results.find((entry) => entry.result !== 'done')?.result ??
    'done'
}

/**
 * Creates the queue that keeps saves of the notes in order: a save asked for while another runs
 * waits, keeps only the latest notes, and expects the revisions the running save produced, so the
 * member's last words are saved without a false conflict. A save that fails stops the queue, and
 * the notes still waiting are left for the member to save again.
 *
 * @param save - Saves the notes into one Team.
 * @param afterDrain - Runs once when the queue empties, such as reading the reports again.
 * @returns The queued save.
 */
export function createWeeklyReportDraftSaveQueue(save: SaveWeeklyReportDraft, afterDrain: () => Promise<unknown>): QueuedWeeklyReportDraftSave {
  let running: Promise<WeeklyReportActionResult> | undefined
  let waiting: { targets: readonly WeeklyReportDraftTarget[]; notes: WeeklyReportNotes } | undefined

  /**
   * Saves rounds until nothing waits or a round fails.
   *
   * @param first - Targets and notes of the first round.
   * @returns The outcome of the last round.
   */
  const drain = async (first: { targets: readonly WeeklyReportDraftTarget[]; notes: WeeklyReportNotes }) => {
    const revisions = new Map<string, number>()
    let round: typeof first | undefined = first
    // A save that threw counts as failed, so the reports are still read again.
    let outcome: WeeklyReportActionResult = 'failed'
    try {
      while (round) {
        const { notes, targets } = round
        const results = await Promise.all(targets.map((target) =>
          save({ teamId: target.teamId, expectedRevision: revisions.get(target.teamId) ?? target.expectedRevision }, notes)))
        for (const entry of results) if (entry.revision !== undefined) revisions.set(entry.teamId, entry.revision)
        outcome = combine(results)
        if (outcome === 'done' && !waiting) {
          // The queue stays busy while the reports are read again, so a save asked for meanwhile
          // still expects the revisions these writes returned.
          await afterDrain()
        }
        round = outcome === 'done' ? waiting : undefined
        waiting = undefined
      }
      return outcome
    } finally {
      running = undefined
      if (outcome !== 'done') await afterDrain()
    }
  }

  return (targets, notes) => {
    if (running) {
      waiting = { targets, notes }
      return running
    }
    running = drain({ targets, notes })
    return running
  }
}
