/** Query parameter of `/precedents` that carries what to look for on arrival. */
export const PRECEDENTS_QUESTION_PARAM = 'q'

/**
 * Builds the address of the precedent search, optionally with a question to look up on arrival.
 *
 * @param question - What the member is looking for; blank opens the empty screen.
 * @returns Application-relative path of `/precedents`.
 */
export function createPrecedentsPath(question?: string): string {
  const trimmed = question?.trim()
  return trimmed ? `/precedents?${new URLSearchParams({ [PRECEDENTS_QUESTION_PARAM]: trimmed }).toString()}` : '/precedents'
}
