import type {
  CustomFieldValue,
  FileScanStatus,
  RequestAnswerValue,
  RequestAttachment,
  RequestFormOption,
  RequestLocale,
  RequestLocalizedText,
  RequestSubmissionMessage,
  TriageFormSubmission,
  TriageFormSubmissionAnswer,
} from '@mukuroji/contracts'
import { RequestIntakeApiError } from './errors'
import { isRecord, isStringArray, readRecord } from '../../shared/api/jsonValidation'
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
export async function getTriageFormSubmission(
  teamId: string,
  entryId: string,
  accessToken: string,
): Promise<TriageFormSubmission> {
  const data = await requestJson(
    `${requestsApiBaseUrl}/teams/${encodeURIComponent(teamId)}/triage-entries/${encodeURIComponent(entryId)}/form-submission`,
    { accessToken },
  )
  const submission = parseTriageFormSubmission(data)
  if (!submission) {
    throw new RequestIntakeApiError(502, defaultRequestApiErrorMessage, 'InvalidRequestIntakeResponse')
  }
  return submission
}

const fileScanStatuses: readonly FileScanStatus[] = ['pending', 'scanning', 'available', 'blocked', 'failed']
const messageDirections: readonly RequestSubmissionMessage['direction'][] = ['requester', 'internal']
const messageSources: readonly RequestSubmissionMessage['source'][] = ['web', 'email', 'internal']

/**
 * Validates an untrusted form-submission response and copies only the expected fields.
 *
 * @param value - Parsed response body.
 * @returns The submission, or undefined when a required field or array element is malformed.
 */
function parseTriageFormSubmission(value: unknown): TriageFormSubmission | undefined {
  if (!isRecord(value)) return undefined
  const formDefaultLocale = readLocale(value.formDefaultLocale)
  if (typeof value.id !== 'string' || !formDefaultLocale) return undefined
  const answers = readEvery(value.answers, readAnswer)
  const attachments = readEvery(value.attachments, readAttachment)
  const messages = readEvery(value.messages, readMessage)
  const customFieldValues = readCustomFieldValues(value.customFieldValues)
  if (!answers || !attachments || !messages || !customFieldValues) return undefined
  if (value.workItemTypeId !== undefined && typeof value.workItemTypeId !== 'string') return undefined
  if (value.workflowStatusId !== undefined && typeof value.workflowStatusId !== 'string') return undefined
  return {
    id: value.id,
    formDefaultLocale,
    answers,
    attachments,
    messages,
    customFieldValues,
    ...(typeof value.workItemTypeId === 'string' ? { workItemTypeId: value.workItemTypeId } : {}),
    ...(typeof value.workflowStatusId === 'string' ? { workflowStatusId: value.workflowStatusId } : {}),
  }
}

/**
 * Reads every element of an array, failing when the value is not an array or any element is malformed.
 *
 * @param value - Untrusted value.
 * @param read - Reader for one element.
 * @returns The read elements, or undefined.
 */
function readEvery<T>(value: unknown, read: (entry: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: T[] = []
  for (const entry of value) {
    const parsed = read(entry)
    if (parsed === undefined) return undefined
    result.push(parsed)
  }
  return result
}

/**
 * Reads a supported request locale.
 *
 * @param value - Untrusted value.
 * @returns The locale, or undefined.
 */
function readLocale(value: unknown): RequestLocale | undefined {
  return value === 'ja' || value === 'en' ? value : undefined
}

/**
 * Reads localized text, keeping only string translations.
 *
 * @param value - Untrusted value.
 * @returns The localized text, or undefined when it is not an object or a translation is not a string.
 */
function readLocalizedText(value: unknown): RequestLocalizedText | undefined {
  if (!isRecord(value)) return undefined
  if (value.ja !== undefined && typeof value.ja !== 'string') return undefined
  if (value.en !== undefined && typeof value.en !== 'string') return undefined
  return {
    ...(typeof value.ja === 'string' ? { ja: value.ja } : {}),
    ...(typeof value.en === 'string' ? { en: value.en } : {}),
  }
}

/**
 * Reads one choice of a form field.
 *
 * @param value - Untrusted value.
 * @returns The option, or undefined.
 */
function readOption(value: unknown): RequestFormOption | undefined {
  if (!isRecord(value) || typeof value.id !== 'string') return undefined
  const label = readLocalizedText(value.label)
  return label ? { id: value.id, label } : undefined
}

/**
 * Reads a stored answer value or custom field value.
 *
 * @param value - Untrusted value.
 * @returns The value, or undefined when it is not a string, finite number, boolean, or string array.
 */
function readAnswerValue(value: unknown): RequestAnswerValue | undefined {
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  return isStringArray(value) ? [...value] : undefined
}

/**
 * Reads one stored answer with its label and choices.
 *
 * @param value - Untrusted value.
 * @returns The answer, or undefined.
 */
function readAnswer(value: unknown): TriageFormSubmissionAnswer | undefined {
  if (!isRecord(value) || typeof value.fieldId !== 'string') return undefined
  const label = readLocalizedText(value.label)
  const options = readEvery(value.options, readOption)
  const answerValue = readAnswerValue(value.value)
  if (!label || !options || answerValue === undefined) return undefined
  return { fieldId: value.fieldId, label, options, value: answerValue }
}

/**
 * Reads one attachment's metadata.
 *
 * @param value - Untrusted value.
 * @returns The attachment, or undefined.
 */
function readAttachment(value: unknown): RequestAttachment | undefined {
  if (!isRecord(value)) return undefined
  const scanStatus = fileScanStatuses.find((candidate) => candidate === value.scanStatus)
  if (
    typeof value.id !== 'string' ||
    typeof value.fieldId !== 'string' ||
    typeof value.fileName !== 'string' ||
    typeof value.contentType !== 'string' ||
    typeof value.sizeBytes !== 'number' ||
    !Number.isFinite(value.sizeBytes) ||
    !scanStatus
  ) return undefined
  return {
    id: value.id,
    fieldId: value.fieldId,
    fileName: value.fileName,
    contentType: value.contentType,
    sizeBytes: value.sizeBytes,
    scanStatus,
  }
}

/**
 * Reads one message of the request conversation.
 *
 * @param value - Untrusted value.
 * @returns The message, or undefined.
 */
function readMessage(value: unknown): RequestSubmissionMessage | undefined {
  if (!isRecord(value)) return undefined
  const direction = messageDirections.find((candidate) => candidate === value.direction)
  const source = messageSources.find((candidate) => candidate === value.source)
  if (
    typeof value.id !== 'string' ||
    typeof value.body !== 'string' ||
    typeof value.createdAt !== 'string' ||
    !direction ||
    !source
  ) return undefined
  return { id: value.id, direction, source, body: value.body, createdAt: value.createdAt }
}

/**
 * Reads custom field values keyed by custom field ID.
 *
 * @param value - Untrusted value.
 * @returns The values, or undefined when it is not an object or a value is malformed.
 */
function readCustomFieldValues(value: unknown): Record<string, CustomFieldValue> | undefined {
  if (!isRecord(value)) return undefined
  const result: Record<string, CustomFieldValue> = {}
  for (const [key, entry] of Object.entries(value)) {
    const parsed = readAnswerValue(entry)
    if (parsed === undefined) return undefined
    result[key] = parsed
  }
  return result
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
async function requestJson(url: string, options: RequestJsonOptions = {}): Promise<unknown> {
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

  return data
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
