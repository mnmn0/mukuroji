import { isRecord } from '../../../shared/api/jsonValidation'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'

/** Base URL shared by the Project weekly report form and the Workspace template endpoints. */
export const weeklyReportFormApiBaseUrl = resolveApiBaseUrl()

/** Error code the API answers when the form or the template moved on before the save. */
export const weeklyReportFormConflictCodes: readonly string[] = [
  'WeeklyReportFormConflict',
  'WeeklyReportTemplateConflict',
]

/** Failure of a weekly report form request, with its HTTP status and stable code. */
export class WeeklyReportFormApiError extends Error {
  /** HTTP status of the response, or 0 when the request did not reach the API. */
  readonly status: number
  /** Stable API error code, when the response carried one. */
  readonly code?: string

  /**
   * Creates the error.
   *
   * @param status - HTTP status, or 0 for a request that never reached the API.
   * @param message - Message to report.
   * @param code - Stable API error code, when the response carried one.
   */
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'WeeklyReportFormApiError'
    this.status = status
    this.code = code
  }
}

/**
 * Tells whether a failure means another manager saved first, so the screen must be reloaded.
 *
 * @param error - Failure of a save.
 * @returns Whether the failure is a version conflict.
 */
export function isWeeklyReportFormConflict(error: unknown): boolean {
  if (!(error instanceof WeeklyReportFormApiError)) return false
  return error.status === 409 || (error.code !== undefined && weeklyReportFormConflictCodes.includes(error.code))
}

/**
 * Sends an authenticated request and returns its untrusted JSON body.
 *
 * A request that never arrived, and a response whose body is cut off, are reported with status 0,
 * so a retry keeps the same idempotency key.
 *
 * @param path - Path under the API base URL, starting with a slash.
 * @param accessToken - Bearer token of the signed-in member.
 * @param init - Fetch options.
 * @returns The parsed body, or an empty object for an empty body.
 * @throws WeeklyReportFormApiError when the request fails.
 */
export async function requestWeeklyReportFormJson(
  path: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`${weeklyReportFormApiBaseUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${accessToken}`, ...init.headers },
    })
  } catch {
    throw new WeeklyReportFormApiError(0, 'The weekly report items could not be reached.', 'NetworkUnavailable')
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    throw new WeeklyReportFormApiError(0, 'The weekly report items response was interrupted.', 'NetworkUnavailable')
  }
  let body: unknown = {}
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = {}
    }
  }
  if (!response.ok) {
    const failure = isRecord(body) ? body : {}
    throw new WeeklyReportFormApiError(
      response.status,
      typeof failure.message === 'string' && failure.message.trim()
        ? failure.message
        : 'The weekly report items request failed.',
      typeof failure.code === 'string' ? failure.code : undefined,
    )
  }
  return body
}

/**
 * Creates the failure used when a response does not match its contract.
 *
 * @param subject - Endpoint subject named in the message.
 * @returns The failure, reported as a bad gateway.
 */
export function createInvalidWeeklyReportFormResponseError(subject: string): WeeklyReportFormApiError {
  return new WeeklyReportFormApiError(502, `${subject} returned an unexpected response.`)
}
