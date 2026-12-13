import type { CreateProjectFromPrecedentResponse } from '@mukuroji/contracts'

/** Steps of one precedent copy, given by the screen that sent it. */
export type PrecedentCopySteps = {
  /** Sends the copy request. */
  send: () => Promise<CreateProjectFromPrecedentResponse>
  /** Reloads the shared Project directory, so the new Project can be opened right away. */
  onProjectCreated: () => Promise<void>
  /** Opens the new Project. */
  onOpen: (created: CreateProjectFromPrecedentResponse) => Promise<void> | void
  /** Whether the screen that sent the copy is still shown. */
  isCurrent: () => boolean
}

/** How one precedent copy ended. */
export type PrecedentCopyOutcome =
  | {
    /** The new Project was opened. */
    kind: 'opened'
  }
  | {
    /** The copy finished after its screen was left, so nothing was opened. */
    kind: 'left'
  }
  | {
    /** The request or the reload failed. */
    kind: 'failed'
    /** The failure. */
    error: unknown
  }

/**
 * Sends a precedent copy, reloads the Project directory, and opens the new Project only while
 * the screen that sent it is still shown.
 *
 * @param steps - Request, reload, opening, and the screen check.
 * @returns How the copy ended.
 */
export async function runPrecedentCopy(steps: PrecedentCopySteps): Promise<PrecedentCopyOutcome> {
  try {
    const created = await steps.send()
    await steps.onProjectCreated()
    // Checked after the reload, which is what the member may have left the screen during.
    if (!steps.isCurrent()) return { kind: 'left' }
    await steps.onOpen(created)
    return { kind: 'opened' }
  } catch (error) {
    return { kind: 'failed', error }
  }
}
