import {
  compareWeeklyReportTemplates,
  parseWeeklyReportTemplate,
  type CreateWeeklyReportTemplateRequest,
  type PublishWeeklyReportTemplateRequest,
  type WeeklyReportTemplate,
  type WeeklyReportTemplateListResponse,
} from '@mukuroji/contracts'
import { isRecord } from '../../../shared/api/jsonValidation'
import { createMutationHeaders, type MutationRequestContext } from '../../../shared/api/mutationHeaders'
import {
  createInvalidWeeklyReportFormResponseError,
  requestWeeklyReportFormJson,
} from './weeklyReportFormRequest'

/** Path of the Workspace's weekly report templates. */
const templatesPath = '/weekly-report-templates'

/**
 * Lists the Workspace's weekly report templates, each at its latest version.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @returns The templates by name, and whether the member may publish them.
 * @throws WeeklyReportFormApiError when the request fails or the response is malformed.
 */
export async function listWeeklyReportTemplates(accessToken: string): Promise<WeeklyReportTemplateListResponse> {
  const body = await requestWeeklyReportFormJson(templatesPath, accessToken)
  return readWeeklyReportTemplateListResponse(body)
}

/**
 * Creates one template at version 1.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param request - Template name and items.
 * @param context - Idempotency context shared with retries, which also derives the template ID.
 * @returns The stored template.
 * @throws WeeklyReportFormApiError when the request fails or the response is malformed.
 */
export async function createWeeklyReportTemplate(
  accessToken: string,
  request: CreateWeeklyReportTemplateRequest,
  context: MutationRequestContext,
): Promise<WeeklyReportTemplate> {
  const body = await requestWeeklyReportFormJson(templatesPath, accessToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
    body: JSON.stringify(request),
  })
  return readWeeklyReportTemplateResponse(body)
}

/**
 * Publishes the next version of one template.
 *
 * @param accessToken - Bearer token of the signed-in member.
 * @param templateId - Template to publish again.
 * @param request - Name, items, and the version read before the change.
 * @param context - Idempotency context shared with retries.
 * @returns The template at its new version.
 * @throws WeeklyReportFormApiError when the request fails or the response is malformed.
 */
export async function publishWeeklyReportTemplate(
  accessToken: string,
  templateId: string,
  request: PublishWeeklyReportTemplateRequest,
  context: MutationRequestContext,
): Promise<WeeklyReportTemplate> {
  const body = await requestWeeklyReportFormJson(`${templatesPath}/${encodeURIComponent(templateId)}`, accessToken, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...createMutationHeaders(context) },
    body: JSON.stringify(request),
  })
  return readWeeklyReportTemplateResponse(body)
}

/**
 * Validates a template list response and sorts it the way the server orders it.
 *
 * @param value - Unknown JSON body.
 * @returns The validated list.
 * @throws WeeklyReportFormApiError when the body does not match the contract.
 */
export function readWeeklyReportTemplateListResponse(value: unknown): WeeklyReportTemplateListResponse {
  if (!isRecord(value) || !Array.isArray(value.templates) || typeof value.canEdit !== 'boolean') throw invalid()
  const parsed = value.templates.map(parseWeeklyReportTemplate)
  const templates = parsed.filter((template): template is WeeklyReportTemplate => template !== undefined)
  if (templates.length !== parsed.length) throw invalid()
  return { templates: [...templates].sort(compareWeeklyReportTemplates), canEdit: value.canEdit }
}

/**
 * Validates a single-template response.
 *
 * @param value - Unknown JSON body.
 * @returns The validated template.
 * @throws WeeklyReportFormApiError when the body does not match the contract.
 */
export function readWeeklyReportTemplateResponse(value: unknown): WeeklyReportTemplate {
  const template = isRecord(value) ? parseWeeklyReportTemplate(value.template) : undefined
  if (!template) throw invalid()
  return template
}

/**
 * Creates the failure reported for a malformed template response.
 *
 * @returns The failure.
 */
function invalid() {
  return createInvalidWeeklyReportFormResponseError('The weekly report templates')
}
