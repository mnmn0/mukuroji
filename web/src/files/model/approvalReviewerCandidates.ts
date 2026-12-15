import type { FileApprovalReviewerCandidate } from '@mukuroji/contracts'

/**
 * Reviewer candidates read from the approval API, with their loading state, so the picker never
 * mistakes a failed or pending read for an empty list.
 */
export type ApprovalReviewerCandidatesState =
  | {
    /** The candidates are being read. */
    status: 'loading'
  }
  | {
    /** The candidates could not be read. */
    status: 'error'
    /** Reads the candidates again. */
    retry: () => void
  }
  | {
    /** The candidates were read. */
    status: 'ready'
    /** Members who can review the files of the Work Item or Project. */
    reviewers: readonly FileApprovalReviewerCandidate[]
  }
