import {
  PRECEDENT_MATCH_FIELDS,
  PRECEDENT_MAX_MATCHED_WORK_ITEMS,
  PRECEDENT_MAX_MATCHES,
  PRECEDENT_SEARCH_MAX_RESULTS,
  PRECEDENT_SEARCH_SCHEMA_VERSION,
  type Precedent,
  type PrecedentMatch,
  type PrecedentMatchField,
  type PrecedentRecords,
  type PrecedentSearchResponse,
  type PrecedentWorkItem,
} from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'
import { isRecord } from '../../../shared/api/jsonValidation'
import { isSafeApplicationPath } from '../../../shared/routing/applicationPath'

/** Base URL of the Workspace API. */
const precedentApiBaseUrl = resolveApiBaseUrl('workspaceWithoutProjects')

/** Error of a precedent search request with its HTTP status. */
export class PrecedentSearchApiError extends Error {
  /** HTTP status of the response, or 0 when the request did not reach the server. */
  readonly status: number
  /** Error code of the response, such as an Enterprise session-policy code, when it sent one. */
  readonly code?: string

  /**
   * Creates the error.
   *
   * @param status - HTTP status.
   * @param message - Safe message.
   * @param code - Error code of the response, when known.
   */
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'PrecedentSearchApiError'
    this.status = status
    if (code !== undefined) this.code = code
  }
}

/**
 * Reads the error code of a failed response, so the session guard can tell a session-policy
 * refusal from an ordinary permission denial.
 *
 * @param response - Failed response.
 * @returns The code, when the body carries one.
 */
async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json()
    return isRecord(body) && typeof body.code === 'string' ? body.code : undefined
  } catch {
    return undefined
  }
}

/**
 * Finds closed Projects close to a question, among those the signed-in member can read (ADR 0136).
 *
 * @param accessToken - Access token of the member.
 * @param question - What the member is looking for.
 * @returns Precedents, closest first.
 */
export async function searchPrecedents(
  accessToken: string,
  question: string,
): Promise<PrecedentSearchResponse> {
  let response: Response
  try {
    response = await fetch(`${precedentApiBaseUrl}/precedents/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question }),
    })
  } catch {
    throw new PrecedentSearchApiError(0, 'The precedent search request failed.')
  }
  if (!response.ok) {
    throw new PrecedentSearchApiError(response.status, 'The precedent search request failed.', await readErrorCode(response))
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new PrecedentSearchApiError(response.status, 'The precedent search response was malformed.')
  }
  return parsePrecedentSearchResponse(body)
}

/**
 * Throws the malformed-response error.
 *
 * @returns Never.
 */
function malformed(): never {
  throw new PrecedentSearchApiError(200, 'The precedent search response was malformed.')
}

/**
 * Reports whether a value is a count.
 *
 * @param value - Value.
 * @returns Whether it is a non-negative integer.
 */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Reads an optional string field.
 *
 * @param value - Value.
 * @returns The string, or undefined when absent.
 */
function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return typeof value === 'string' ? value : malformed()
}

/**
 * Validates a precedent search response, keeping only links inside Mukuroji.
 *
 * @param value - Raw response body.
 * @returns The response.
 * @throws PrecedentSearchApiError When the body has another shape.
 */
export function parsePrecedentSearchResponse(value: unknown): PrecedentSearchResponse {
  if (
    !isRecord(value) ||
    value.schemaVersion !== PRECEDENT_SEARCH_SCHEMA_VERSION ||
    !Array.isArray(value.terms) ||
    !Array.isArray(value.precedents) ||
    value.precedents.length > PRECEDENT_SEARCH_MAX_RESULTS ||
    (value.incomplete !== undefined && value.incomplete !== true)
  ) {
    return malformed()
  }
  return {
    schemaVersion: PRECEDENT_SEARCH_SCHEMA_VERSION,
    terms: value.terms.map((term) => typeof term === 'string' ? term : malformed()),
    precedents: value.precedents.map(parsePrecedent),
    ...(value.incomplete === true ? { incomplete: true as const } : {}),
  }
}

/**
 * Validates one precedent.
 *
 * @param value - Raw precedent.
 * @returns The precedent.
 */
function parsePrecedent(value: unknown): Precedent {
  if (
    !isRecord(value) ||
    typeof value.teamId !== 'string' ||
    typeof value.projectId !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.href !== 'string' ||
    !isSafeApplicationPath(value.href) ||
    !Array.isArray(value.tags) ||
    !Array.isArray(value.matches) ||
    value.matches.length > PRECEDENT_MAX_MATCHES ||
    !Array.isArray(value.matchedWorkItems) ||
    value.matchedWorkItems.length > PRECEDENT_MAX_MATCHED_WORK_ITEMS
  ) {
    return malformed()
  }
  const plannedStartDate = optionalString(value.plannedStartDate)
  const plannedEndDate = optionalString(value.plannedEndDate)
  const closedAt = optionalString(value.closedAt)
  return {
    teamId: value.teamId,
    projectId: value.projectId,
    name: value.name,
    href: value.href,
    tags: value.tags.map((tag) => typeof tag === 'string' ? tag : malformed()),
    ...(plannedStartDate ? { plannedStartDate } : {}),
    ...(plannedEndDate ? { plannedEndDate } : {}),
    ...(closedAt ? { closedAt } : {}),
    matches: value.matches.map(parseMatch),
    matchedWorkItems: value.matchedWorkItems.map(parseWorkItem),
    records: parseRecords(value.records),
  }
}

/**
 * Reports whether a value is a match field.
 *
 * @param value - Value.
 * @returns Whether it names a known field.
 */
function isMatchField(value: unknown): value is PrecedentMatchField {
  return PRECEDENT_MATCH_FIELDS.some((field) => field === value)
}

/**
 * Validates one match.
 *
 * @param value - Raw match.
 * @returns The match.
 */
function parseMatch(value: unknown): PrecedentMatch {
  if (!isRecord(value) || !isMatchField(value.field) || typeof value.term !== 'string' || typeof value.text !== 'string') {
    return malformed()
  }
  return { field: value.field, term: value.term, text: value.text }
}

/**
 * Validates one matched Work Item.
 *
 * @param value - Raw Work Item.
 * @returns The Work Item.
 */
function parseWorkItem(value: unknown): PrecedentWorkItem {
  if (
    !isRecord(value) ||
    typeof value.workItemId !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.href !== 'string' ||
    !isSafeApplicationPath(value.href)
  ) {
    return malformed()
  }
  return { workItemId: value.workItemId, title: value.title, href: value.href }
}

/**
 * Validates what a precedent kept.
 *
 * @param value - Raw records.
 * @returns The records.
 */
function parseRecords(value: unknown): PrecedentRecords {
  if (
    !isRecord(value) ||
    (value.retrospective !== 'confirmed' && value.retrospective !== 'unconfirmed') ||
    !isCount(value.lessonCount)
  ) {
    return malformed()
  }
  const counts = [value.workItemCount, value.completedWorkItemCount, value.actualDatesCount]
  if (counts.some((count) => count !== undefined && !isCount(count))) return malformed()
  return {
    retrospective: value.retrospective,
    lessonCount: value.lessonCount,
    ...(isCount(value.workItemCount) ? { workItemCount: value.workItemCount } : {}),
    ...(isCount(value.completedWorkItemCount) ? { completedWorkItemCount: value.completedWorkItemCount } : {}),
    ...(isCount(value.actualDatesCount) ? { actualDatesCount: value.actualDatesCount } : {}),
  }
}
