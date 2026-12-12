/**
 * Why the server refused a precedent copy in a way that sending it again cannot fix: `invalid`
 * for the request itself, such as too many Work Items or steps that are gone, and `incomplete`
 * for a past Project whose Work Items are too many to read whole.
 */
export type PrecedentCopyRefusal = 'invalid' | 'incomplete'

/**
 * Reads the refusal a precedent copy error code stands for.
 *
 * @param code - Error code of the refused copy, if the response had one.
 * @returns The refusal, or undefined for a failure that a retry may get past.
 */
export function readPrecedentCopyRefusal(code: string | undefined): PrecedentCopyRefusal | undefined {
  if (code === 'InvalidPrecedentCopy') return 'invalid'
  if (code === 'PrecedentProcedureIncomplete') return 'incomplete'
  return undefined
}
