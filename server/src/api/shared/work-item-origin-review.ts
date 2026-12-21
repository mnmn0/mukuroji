import { ProjectDataError } from '../../modules/directory'

/** Web Work Item update body split into the ordinary fields and a person's check of external text. */
export type WorkItemOriginReviewRequest = {
  /** Update body without `originReviewed`; still untrusted. */
  body: unknown
  /** Whether the person marked the externally written text as checked. */
  reviewed: boolean
}

/**
 * Separates `originReviewed: true` from an untrusted Web Work Item update body. The Public API never
 * calls this, so it rejects the field as server-owned and an agent cannot check its own task.
 *
 * @param input - Untrusted update body.
 * A check covers the text the person read at the expected revision, so it is refused together with
 * a title or description change: the new text would otherwise be saved as already checked.
 *
 * @returns The remaining body and whether the check was asked for.
 * @throws ProjectDataError `400 InvalidWorkItemOriginReview` when `originReviewed` is anything but `true`,
 *   or when the same update also sends a title or description.
 */
export function readWorkItemOriginReviewRequest(input: unknown): WorkItemOriginReviewRequest {
  if (typeof input !== 'object' || input === null || Array.isArray(input) || !('originReviewed' in input)) {
    return { body: input, reviewed: false }
  }
  const { originReviewed, ...body } = input
  if (originReviewed !== true) {
    throw new ProjectDataError(400, 'InvalidWorkItemOriginReview', 'originReviewed accepts only true.')
  }
  if ('title' in body || 'description' in body) {
    throw new ProjectDataError(
      400,
      'InvalidWorkItemOriginReview',
      'originReviewed checks the saved text, so send it without a title or description change.',
    )
  }
  return { body, reviewed: true }
}
