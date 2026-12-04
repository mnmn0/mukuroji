import type { TriageFormSubmission } from '@mukuroji/contracts'
import { RequestIntakeApiError } from './errors'
import { readRecord } from '../../shared/api/jsonValidation'
import { resolveApiBaseUrl } from '../../shared/api/apiBaseUrl'

const requestsApiBaseUrl = resolveApiBaseUrl()

const defaultRequestApiErrorMessage = 'Unable to complete the request intake operation.'

/**
 * Loads the stored form submission behind a Team intake entry, authorized by the Team's intake
 * read access (ADR 0138).
 *
 * @param teamId - Team that owns the intake entry.
 * @param entryId - Form-sourced intake entry.
 * @param accessToken - Access token for the API.
 * @returns The submission with full answers, messages, and attachment metadata.
 */
export function getTriageFormSubmission(teamId: string, entryId: string, accessToken: string) {
  return requestJson<TriageFormSubmission>(
    `${requestsApiBaseUrl}/teams/${encodeURIComponent(teamId)}/triage-entries/${encodeURIComponent(entryId)}/form-submission`,
    { accessToken },
  )
}

/**
 * Request API 共通 fetch helper の入力です。
 */
type RequestJsonOptions = {
  /** Request に付与する任意 access token です。 */
  accessToken?: string
  /** Fetch request options です。 */
  init?: RequestInit
}

/**
 * Sends a request intake API call and returns its JSON body.
 *
 * @param url - API URL.
 * @param options - Access token and fetch options.
 * @returns The parsed response body.
 * @throws RequestIntakeApiError when the API answers with an error status.
 */
async function requestJson<T>(url: string, options: RequestJsonOptions = {}) {
  const response = await fetch(url, {
    ...options.init,
    headers: {
      ...(options.accessToken
        ? { Authorization: `Bearer ${options.accessToken}` }
        : {}),
      ...options.init?.headers,
    },
  })
  const data = await readJson(response)

  if (!response.ok) {
    const error = readApiError(data)
    const retryAfterSeconds = readRetryAfterSeconds(response.headers.get('Retry-After'))

    throw new RequestIntakeApiError(
      response.status,
      error.message,
      error.code,
      retryAfterSeconds,
    )
  }

  return data as T
}

/**
 * Reads the error message and code from an API error body.
 *
 * @param data - Parsed error body.
 * @returns The message, with a generic fallback, and the optional code.
 */
function readApiError(data: unknown) {
  const record = readRecord(data)
  const message = typeof record.message === 'string' && record.message.trim()
    ? record.message
    : defaultRequestApiErrorMessage
  const code = typeof record.code === 'string' && record.code.trim()
    ? record.code
    : undefined

  return { code, message }
}

/**
 * Parses a response body as JSON, treating an empty or invalid body as an empty object.
 *
 * @param response - Fetch response.
 * @returns The parsed value.
 */
async function readJson(response: Response) {
  const text = await response.text()

  if (!text) return {}

  try {
    const parsed: unknown = JSON.parse(text)
    return parsed
  } catch {
    return {}
  }
}

/**
 * Reads a non-negative `Retry-After` value in seconds.
 *
 * @param value - Header value.
 * @returns Seconds to wait, or undefined when the header is missing or invalid.
 */
function readRetryAfterSeconds(value: string | null) {
  if (!value) return undefined

  const seconds = Number(value)

  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}
