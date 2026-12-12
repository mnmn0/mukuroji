import {
  PROJECT_PRECEDENT_SCHEMA_VERSION,
  type CreateProjectFromPrecedentRequest,
  type CreateProjectFromPrecedentResponse,
  PROJECT_RAID_ENTRY_KINDS,
  type PlanningHealth,
  type ProjectPrecedentDecision,
  type ProjectPrecedentDeliverable,
  type ProjectPrecedentLesson,
  type ProjectPrecedentMember,
  type ProjectPrecedentResponse,
  type ProjectPrecedentStep,
  type ProjectPrecedentStumble,
  type ProjectPrecedentUpdate,
  type ProjectPrecedentWorkItem,
  type WorkflowStatusCategory,
} from '@mukuroji/contracts'
import { resolveApiBaseUrl } from '../../../shared/api/apiBaseUrl'
import { createMutationHeaders, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import { isNonnegativeSafeInteger, isRecord, isStringArray } from '../../../shared/api/jsonValidation'
import { isSafeApplicationPath } from '../../../shared/routing/applicationPath'
import { readApiErrorCode } from './readApiErrorCode'

/** Base URL of the Workspace API. */
const projectPrecedentApiBaseUrl = resolveApiBaseUrl('workspaceWithoutProjects')

/** Status categories a Work Item can have. */
const STATUS_CATEGORIES: readonly WorkflowStatusCategory[] = ['backlog', 'unstarted', 'started', 'completed', 'canceled']

/** Health values a status update can report. */
const HEALTHS: readonly PlanningHealth[] = ['unknown', 'on-track', 'at-risk', 'off-track']

/** Error of a past Project procedure request with its HTTP status. */
export class ProjectPrecedentApiError extends Error {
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
    this.name = 'ProjectPrecedentApiError'
    this.status = status
    if (code !== undefined) this.code = code
  }
}

/**
 * Reads a past Project's procedure, rebuilt from its records (#865).
 *
 * @param accessToken - Access token of the member.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project ID.
 * @returns The procedure.
 */
export async function getProjectPrecedent(
  accessToken: string,
  teamId: string,
  projectId: string,
): Promise<ProjectPrecedentResponse> {
  let response: Response
  try {
    response = await fetch(
      `${projectPrecedentApiBaseUrl}/teams/${encodeURIComponent(teamId)}/projects/${encodeURIComponent(projectId)}/precedent`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    )
  } catch {
    throw new ProjectPrecedentApiError(0, 'The past Project request failed.')
  }
  if (!response.ok) {
    throw new ProjectPrecedentApiError(response.status, 'The past Project request failed.', await readApiErrorCode(response))
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ProjectPrecedentApiError(response.status, 'The past Project response was malformed.')
  }
  return parseProjectPrecedentResponse(body)
}

/**
 * Creates a proposed Project with the chosen steps of a past Project (#865). Only Workspace
 * administrators may, as for any new Project.
 *
 * @param accessToken - Access token of the member.
 * @param teamId - Team that owns the past Project.
 * @param projectId - The past Project.
 * @param request - Name, start date, chosen steps, and description.
 * @param context - Idempotency key and correlation ID shared by retries of the same submission.
 * @returns The new Project.
 */
export async function createProjectFromPrecedent(
  accessToken: string,
  teamId: string,
  projectId: string,
  request: CreateProjectFromPrecedentRequest,
  context: MutationRequestContext,
): Promise<CreateProjectFromPrecedentResponse> {
  let response: Response
  try {
    response = await fetch(
      `${projectPrecedentApiBaseUrl}/teams/${encodeURIComponent(teamId)}/projects/${encodeURIComponent(projectId)}/precedent/copies`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...createMutationHeaders(context),
        },
        body: JSON.stringify(request),
      },
    )
  } catch {
    throw new ProjectPrecedentApiError(0, 'The new Project could not be created.')
  }
  if (!response.ok) {
    throw new ProjectPrecedentApiError(response.status, 'The new Project could not be created.', await readApiErrorCode(response))
  }
  /** Error for a created response that cannot be read, keeping its real status. */
  const malformedCopy = () => new ProjectPrecedentApiError(response.status, 'The new Project response was malformed.')
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw malformedCopy()
  }
  if (!isRecord(body) || !isNonnegativeSafeInteger(body.workItemCount)) throw malformedCopy()
  try {
    return {
      teamId: text(body.teamId),
      projectId: text(body.projectId),
      name: text(body.name),
      href: appPath(body.href),
      workItemCount: body.workItemCount,
    }
  } catch (error) {
    if (error instanceof ProjectPrecedentApiError) throw malformedCopy()
    throw error
  }
}

/**
 * Throws the malformed-response error.
 *
 * @returns Never.
 */
function malformed(): never {
  throw new ProjectPrecedentApiError(200, 'The past Project response was malformed.')
}

/**
 * Reads a required string field.
 *
 * @param value - Value.
 * @returns The string.
 */
function text(value: unknown): string {
  return typeof value === 'string' ? value : malformed()
}

/**
 * Reads an optional string field.
 *
 * @param value - Value.
 * @returns The string, or undefined when absent.
 */
function optionalText(value: unknown): string | undefined {
  return value === undefined ? undefined : text(value)
}

/**
 * Reads one of a fixed set of values.
 *
 * @param value - Value.
 * @param allowed - Allowed values.
 * @returns The value.
 */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  const found = allowed.find((candidate) => candidate === value)
  return found ?? malformed()
}

/**
 * Reads a list.
 *
 * @param value - Value.
 * @param parse - Parser of one entry.
 * @returns The entries.
 */
function list<T>(value: unknown, parse: (entry: unknown) => T): T[] {
  return Array.isArray(value) ? value.map(parse) : malformed()
}

/**
 * Reads a link inside Mukuroji.
 *
 * @param value - Value.
 * @returns The path.
 */
function appPath(value: unknown): string {
  return typeof value === 'string' && isSafeApplicationPath(value) ? value : malformed()
}

/**
 * Reads an `http` or `https` URL, so a stored link can never run script.
 *
 * @param value - Value.
 * @returns The URL.
 */
function webUrl(value: unknown): string {
  if (typeof value !== 'string') return malformed()
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : malformed()
  } catch {
    return malformed()
  }
}

/**
 * Validates a past Project's procedure, keeping only safe links.
 *
 * @param value - Raw response body.
 * @returns The procedure.
 * @throws ProjectPrecedentApiError When the body has another shape.
 */
export function parseProjectPrecedentResponse(value: unknown): ProjectPrecedentResponse {
  if (
    !isRecord(value) ||
    value.schemaVersion !== PROJECT_PRECEDENT_SCHEMA_VERSION ||
    !isStringArray(value.tags) ||
    typeof value.closed !== 'boolean' ||
    !isRecord(value.unplaced) ||
    (value.incomplete !== undefined && value.incomplete !== true)
  ) {
    return malformed()
  }
  const purpose = optionalText(value.purpose)
  const summary = optionalText(value.summary)
  return {
    schemaVersion: PROJECT_PRECEDENT_SCHEMA_VERSION,
    teamId: text(value.teamId),
    projectId: text(value.projectId),
    name: text(value.name),
    tags: value.tags,
    ...(purpose ? { purpose } : {}),
    closed: value.closed,
    retrospective: oneOf(value.retrospective, ['confirmed', 'unconfirmed']),
    ...(summary ? { summary } : {}),
    lessons: list(value.lessons, parseLesson),
    steps: list(value.steps, parseStep),
    unplaced: {
      stumbles: list(value.unplaced.stumbles, parseStumble),
      decisions: list(value.unplaced.decisions, parseDecision),
      updates: list(value.unplaced.updates, parseUpdate),
      deliverables: list(value.unplaced.deliverables, parseDeliverable),
    },
    members: list(value.members, parseMember),
    ...(value.incomplete === true ? { incomplete: true as const } : {}),
  }
}

/**
 * Validates one lesson.
 *
 * @param value - Raw lesson.
 * @returns The lesson.
 */
function parseLesson(value: unknown): ProjectPrecedentLesson {
  if (!isRecord(value)) return malformed()
  return { kind: oneOf(value.kind, ['change', 'keep']), text: text(value.text) }
}

/**
 * Validates one step.
 *
 * @param value - Raw step.
 * @returns The step.
 */
function parseStep(value: unknown): ProjectPrecedentStep {
  if (!isRecord(value)) return malformed()
  const actualStartDate = optionalText(value.actualStartDate)
  const actualEndDate = optionalText(value.actualEndDate)
  return {
    workItemId: text(value.workItemId),
    wbsNumber: text(value.wbsNumber),
    title: text(value.title),
    href: appPath(value.href),
    ...(actualStartDate ? { actualStartDate } : {}),
    ...(actualEndDate ? { actualEndDate } : {}),
    done: list(value.done, parseWorkItem),
    stumbles: list(value.stumbles, parseStumble),
    decisions: list(value.decisions, parseDecision),
    deliverables: list(value.deliverables, parseDeliverable),
    updates: list(value.updates, parseUpdate),
  }
}

/**
 * Validates one Work Item of a step.
 *
 * @param value - Raw Work Item.
 * @returns The Work Item.
 */
function parseWorkItem(value: unknown): ProjectPrecedentWorkItem {
  if (!isRecord(value) || (value.agentReady !== undefined && value.agentReady !== true)) return malformed()
  const actualStartDate = optionalText(value.actualStartDate)
  const actualEndDate = optionalText(value.actualEndDate)
  return {
    workItemId: text(value.workItemId),
    title: text(value.title),
    href: appPath(value.href),
    statusCategory: oneOf(value.statusCategory, STATUS_CATEGORIES),
    ...(actualStartDate ? { actualStartDate } : {}),
    ...(actualEndDate ? { actualEndDate } : {}),
    ...(value.agentReady === true ? { agentReady: true as const } : {}),
  }
}

/**
 * Validates one risk, issue, or change request.
 *
 * @param value - Raw entry.
 * @returns The entry.
 */
function parseStumble(value: unknown): ProjectPrecedentStumble {
  if (!isRecord(value)) return malformed()
  const response = optionalText(value.response)
  return {
    id: text(value.id),
    kind: oneOf(value.kind, PROJECT_RAID_ENTRY_KINDS),
    title: text(value.title),
    ...(response ? { response } : {}),
    createdAt: text(value.createdAt),
  }
}

/**
 * Validates one decision.
 *
 * @param value - Raw decision.
 * @returns The decision.
 */
function parseDecision(value: unknown): ProjectPrecedentDecision {
  if (!isRecord(value)) return malformed()
  const rationale = optionalText(value.rationale)
  return {
    id: text(value.id),
    title: text(value.title),
    ...(rationale ? { rationale } : {}),
    decidedAt: text(value.decidedAt),
  }
}

/**
 * Validates one deliverable.
 *
 * @param value - Raw deliverable.
 * @returns The deliverable.
 */
function parseDeliverable(value: unknown): ProjectPrecedentDeliverable {
  if (!isRecord(value)) return malformed()
  const title = optionalText(value.title)
  return { url: webUrl(value.url), ...(title ? { title } : {}), workItemId: text(value.workItemId) }
}

/**
 * Validates one status update.
 *
 * @param value - Raw update.
 * @returns The update.
 */
function parseUpdate(value: unknown): ProjectPrecedentUpdate {
  if (!isRecord(value)) return malformed()
  return {
    id: text(value.id),
    createdAt: text(value.createdAt),
    health: oneOf(value.health, HEALTHS),
    summary: text(value.summary),
  }
}

/**
 * Validates one member.
 *
 * @param value - Raw member.
 * @returns The member.
 */
function parseMember(value: unknown): ProjectPrecedentMember {
  if (!isRecord(value) || typeof value.active !== 'boolean' || !isNonnegativeSafeInteger(value.workItemCount)) {
    return malformed()
  }
  const name = optionalText(value.name)
  return {
    memberKey: text(value.memberKey),
    ...(name ? { name } : {}),
    active: value.active,
    workItemCount: value.workItemCount,
  }
}
