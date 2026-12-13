import { isRecord } from '../../../shared/api/jsonValidation'

/**
 * Reads the error code of a failed response, so the session guard can tell a session-policy
 * refusal from an ordinary permission denial.
 *
 * @param response - Failed response.
 * @returns The code, when the body carries one.
 */
export async function readApiErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json()
    return isRecord(body) && typeof body.code === 'string' ? body.code : undefined
  } catch {
    return undefined
  }
}
