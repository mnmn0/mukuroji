/** Query parameter of `/ask` that carries the question to look up on arrival. */
export const ASK_QUESTION_PARAM = 'q'

/**
 * Builds the address of the current-state search, optionally with a question to look up on arrival.
 *
 * @param question - Question in the member's words; blank opens the empty screen.
 * @returns Application-relative path of `/ask`.
 */
export function createAskPath(question?: string): string {
  const trimmed = question?.trim()
  return trimmed ? `/ask?${new URLSearchParams({ [ASK_QUESTION_PARAM]: trimmed }).toString()}` : '/ask'
}
