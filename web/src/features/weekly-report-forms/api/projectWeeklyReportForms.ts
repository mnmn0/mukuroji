import {
  isWeeklyReportDate,
  parseProjectWeeklyReportForm,
  type ProjectWeeklyReportForm,
  type ProjectWeeklyReportFormResponse,
  type SaveProjectWeeklyReportFormRequest,
} from '@mukuroji/contracts'
import { isPositiveSafeInteger, isRecord } from '../../../shared/api/jsonValidation'
import { createMutationHeaders, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import {
  createInvalidWeeklyReportFormResponseError,
  requestWeeklyReportFormJson,
} from './weeklyReportFormRequest'

/**
 * Builds the path of one Project's weekly report items.
 *
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @returns Path under the API base URL.
 */
function projectFormPath(teamId: string, projectId: string): string {
  return `/teams/${encodeURIComponent(teamId)}/projects/${encodeURIComponent(projectId)}/weekly-report-form`
}

/**
 * Reads the items in force this week for one Project, with any change waiting for next week.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @returns The validated response.
 * @throws WeeklyReportFormApiError when the request fails or the response is malformed.
 */
export async function readProjectWeeklyReportForm(
  accessToken: string,
  teamId: string,
  projectId: string,
): Promise<ProjectWeeklyReportFormResponse> {
  const body = await requestWeeklyReportFormJson(projectFormPath(teamId, projectId), accessToken)
  return readProjectWeeklyReportFormResponse(body, teamId, projectId)
}

/**
 * Saves a new version of one Project's weekly report items, in force from next week.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param teamId - Team that owns the Project.
 * @param projectId - Project identifier.
 * @param request - Items, template reference, and the head version read before the change.
 * @param context - Idempotency context shared with retries.
 * @returns The response the save answered with, which holds the saved version as `upcoming`.
 * @throws WeeklyReportFormApiError when the request fails or the response is malformed.
 */
export async function saveProjectWeeklyReportForm(
  accessToken: string,
  teamId: string,
  projectId: string,
  request: SaveProjectWeeklyReportFormRequest,
  context: MutationRequestContext,
): Promise<ProjectWeeklyReportFormResponse> {
  const body = await requestWeeklyReportFormJson(projectFormPath(teamId, projectId), accessToken, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
    body: JSON.stringify(request),
  })
  return readProjectWeeklyReportFormResponse(body, teamId, projectId)
}

/**
 * Validates a Project weekly report form response against the contract.
 *
 * @param value - Unknown JSON body.
 * @param teamId - Team the request asked about.
 * @param projectId - Project the request asked about.
 * @returns The validated response.
 * @throws WeeklyReportFormApiError when the body does not match the contract.
 */
export function readProjectWeeklyReportFormResponse(
  value: unknown,
  teamId: string,
  projectId: string,
): ProjectWeeklyReportFormResponse {
  if (!isRecord(value) || value.teamId !== teamId || value.projectId !== projectId) throw invalid()
  if (!isWeeklyReportDate(value.weekStart) || typeof value.canEdit !== 'boolean') throw invalid()
  return {
    teamId,
    projectId,
    weekStart: value.weekStart,
    current: readFormVersion(value.current),
    upcoming: readFormVersion(value.upcoming),
    ...readLatestTemplate(value.latestTemplate),
    canEdit: value.canEdit,
  }
}

/**
 * Validates one form version of a response.
 *
 * @param value - Raw `current` or `upcoming` value.
 * @returns The version, or `null` when the response reports none.
 * @throws WeeklyReportFormApiError when a version is present but malformed.
 */
function readFormVersion(value: unknown): ProjectWeeklyReportForm | null {
  if (value === null || value === undefined) return null
  const form = parseProjectWeeklyReportForm(value)
  if (!form) throw invalid()
  return form
}

/**
 * Validates the newer template version a response reports.
 *
 * @param value - Raw `latestTemplate` value.
 * @returns The field to spread into the response, empty when no newer version was reported.
 * @throws WeeklyReportFormApiError when the field is present but malformed.
 */
function readLatestTemplate(
  value: unknown,
): Pick<ProjectWeeklyReportFormResponse, 'latestTemplate'> | Record<string, never> {
  if (value === null || value === undefined) return {}
  if (!isRecord(value) || typeof value.templateId !== 'string' || !isPositiveSafeInteger(value.version)) throw invalid()
  return { latestTemplate: { templateId: value.templateId, version: value.version } }
}

/**
 * Creates the failure reported for a malformed Project form response.
 *
 * @returns The failure.
 */
function invalid() {
  return createInvalidWeeklyReportFormResponseError('The Project weekly report items')
}
