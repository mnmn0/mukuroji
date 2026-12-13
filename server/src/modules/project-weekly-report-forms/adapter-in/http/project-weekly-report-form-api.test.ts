import {
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  toWorkspaceLocalDate,
  type MemberWeeklyReportFormsResponse,
  type ProjectWeeklyReportFormResponse,
  type WeeklyReportFormField,
  type WeeklyReportTemplateListResponse,
  type WeeklyReportTemplateResponse,
} from '@mukuroji/contracts'
import type { EnterprisePermissionId } from '@mukuroji/contracts'
import { afterEach, expect, test } from 'bun:test'
import { createApiTestHarness } from '../../../../api/test-support/api-test-harness'
import { InMemoryEnterpriseIdentityClient } from '../../../enterprise-identity/enterprise-identity'

const {
  app,
  configureFakeProjectClients,
  createAccessToken,
  resetTestApp,
  setTestAppDependencies,
  withTestEnvironment,
} = createApiTestHarness()

/** Environment that turns on Enterprise SSO sign-in for the test app. */
const enterpriseEnvironment = {
  COGNITO_HOSTED_UI_DOMAIN: 'https://mukuroji.auth.ap-northeast-1.amazoncognito.com',
  ENTERPRISE_SSO_STATE_SECRET: 'test-sso-state-secret-with-at-least-32-characters',
  COGNITO_CLIENT_ID: 'mukuroji-main-client',
  COGNITO_ENTERPRISE_IDP_NAME: 'EnterpriseOidc',
  COGNITO_SSO_CLIENT_ID: 'mukuroji-sso-client',
  COGNITO_SSO_REDIRECT_URI: 'https://app.example.com/api/auth/sso/callback',
}

afterEach(() => {
  resetTestApp()
})

/** Project of the fake Team the demo user manages. */
const projectId = 'refero'
/** Form endpoint of that Project. */
const formPath = `/api/teams/core-team/projects/${projectId}/weekly-report-form`

/** Written questions every test starts from. */
const fields: WeeklyReportFormField[] = [
  { fieldId: 'highlight', label: '  Biggest win ', kind: 'short-text', required: true },
  { fieldId: 'health', label: 'Project health', kind: 'select', required: false, options: [' green ', 'red'] },
]

/**
 * Sends an authenticated request.
 *
 * @param path - Request path.
 * @param method - HTTP method.
 * @param body - JSON body, if any.
 * @param idempotencyKey - Idempotency key header, if any.
 * @returns The response.
 */
function request(path: string, method = 'GET', body?: unknown, idempotencyKey?: string) {
  return app.request(path, {
    method,
    headers: {
      Authorization: 'Bearer test-token',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/**
 * Adds days to a `YYYY-MM-DD` date.
 *
 * @param date - Calendar date.
 * @param days - Days to add.
 * @returns The shifted date.
 */
function addDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

test('saves a Project form that takes effect from the next Workspace week', async () => {
  configureFakeProjectClients(true)

  const empty = await request(formPath)
  expect(empty.status).toBe(200)
  const before = await empty.json() as ProjectWeeklyReportFormResponse
  expect(before).toMatchObject({ teamId: 'core-team', projectId, current: null, upcoming: null, canEdit: true })
  // The week follows the Workspace calendar, which starts weeks on its week start day.
  expect(new Date(`${before.weekStart}T00:00:00.000Z`).getUTCDay()).toBe(DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay)
  expect(before.weekStart <= toWorkspaceLocalDate(new Date(), DEFAULT_WORKSPACE_CALENDAR_SETTINGS.timeZone)).toBe(true)

  const saved = await request(formPath, 'PUT', { expectedVersion: 0, fields, autoItems: ['completed-work'] })
  expect(saved.status).toBe(200)
  const response = await saved.json() as ProjectWeeklyReportFormResponse
  expect(response.current).toBeNull()
  expect(response.upcoming).toMatchObject({
    teamId: 'core-team',
    projectId,
    version: 1,
    effectiveFromWeek: addDays(response.weekStart, 7),
    autoItems: ['completed-work'],
    updatedBy: 'demo@example.com',
  })
  // Labels and options come back trimmed, and the question IDs are kept as sent.
  expect(response.upcoming?.fields).toEqual([
    { fieldId: 'highlight', label: 'Biggest win', kind: 'short-text', required: true },
    { fieldId: 'health', label: 'Project health', kind: 'select', required: false, options: ['green', 'red'] },
  ])

  const read = await request(formPath)
  const current = await read.json() as ProjectWeeklyReportFormResponse
  expect(current.current).toBeNull()
  expect(current.upcoming).toMatchObject({ version: 1 })
})

test('guards the saved version and recognizes a retried save', async () => {
  configureFakeProjectClients(true)
  const body = { expectedVersion: 0, fields: [], autoItems: [] }
  expect((await request(formPath, 'PUT', body)).status).toBe(200)

  const retried = await request(formPath, 'PUT', body)
  expect(retried.status).toBe(200)
  expect((await retried.json() as ProjectWeeklyReportFormResponse).upcoming).toMatchObject({ version: 1 })

  const changed = await request(formPath, 'PUT', { expectedVersion: 0, fields: [], autoItems: ['recorded-time'] })
  expect(changed.status).toBe(409)
  expect(await changed.json()).toMatchObject({ code: 'WeeklyReportFormConflict' })

  const next = await request(formPath, 'PUT', { expectedVersion: 1, fields: [], autoItems: ['recorded-time'] })
  expect(next.status).toBe(200)
  expect((await next.json() as ProjectWeeklyReportFormResponse).upcoming).toMatchObject({ version: 2 })
})

test('rejects more than five questions, a missing kind, and a select without options', async () => {
  configureFakeProjectClients(true)
  const many = Array.from({ length: 6 }, (_, index) => ({
    fieldId: `q${index}`,
    label: `Question ${index}`,
    kind: 'short-text',
    required: false,
  }))

  const tooMany = await request(formPath, 'PUT', { expectedVersion: 0, fields: many, autoItems: [] })
  expect(tooMany.status).toBe(400)
  expect(await tooMany.json()).toMatchObject({ code: 'InvalidWeeklyReportForm' })

  const unknownKind = await request(formPath, 'PUT', {
    expectedVersion: 0,
    fields: [{ fieldId: 'q', label: 'Q', kind: 'slider', required: false }],
    autoItems: [],
  })
  expect(unknownKind.status).toBe(400)

  const noOptions = await request(formPath, 'PUT', {
    expectedVersion: 0,
    fields: [{ fieldId: 'q', label: 'Q', kind: 'checkbox', required: false }],
    autoItems: [],
  })
  expect(noOptions.status).toBe(400)

  const unknownVersion = await request(formPath, 'PUT', {
    expectedVersion: 0,
    fields: [],
    autoItems: [],
    template: { templateId: 'missing', templateVersion: 1 },
  })
  expect(unknownVersion.status).toBe(400)
})

test('answers 404 for a Project outside the Team and 403 for a member who does not manage it', async () => {
  configureFakeProjectClients(true)
  expect((await request('/api/teams/core-team/projects/not-in-team/weekly-report-form')).status).toBe(404)

  resetTestApp()
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ projectId, role: 'member' }],
  })
  const read = await request(formPath)
  expect(read.status).toBe(200)
  expect(await read.json()).toMatchObject({ canEdit: false })
  const refused = await request(formPath, 'PUT', { expectedVersion: 0, fields: [], autoItems: [] })
  expect(refused.status).toBe(403)
  expect(await refused.json()).toMatchObject({ code: 'WeeklyReportFormForbidden' })
})

test('copies a published template into the Project form and reports a newer template version', async () => {
  configureFakeProjectClients(true)

  const created = await request('/api/weekly-report-templates', 'POST', {
    name: '  Standard weekly ',
    fields: [{ fieldId: 'blockers', label: 'Blockers', kind: 'long-text', required: false }],
    autoItems: ['completed-work', 'recorded-time'],
  }, 'template-1')
  expect(created.status).toBe(201)
  const template = (await created.json() as WeeklyReportTemplateResponse).template
  expect(template).toMatchObject({ name: 'Standard weekly', version: 1, publishedBy: 'demo@example.com' })

  const retried = await request('/api/weekly-report-templates', 'POST', {
    name: '  Standard weekly ',
    fields: [{ fieldId: 'blockers', label: 'Blockers', kind: 'long-text', required: false }],
    autoItems: ['completed-work', 'recorded-time'],
  }, 'template-1')
  expect((await retried.json() as WeeklyReportTemplateResponse).template.templateId).toBe(template.templateId)

  // The manager copies the template's content and may change it before saving.
  const copied = await request(formPath, 'PUT', {
    expectedVersion: 0,
    fields: [...template.fields, { fieldId: 'extra', label: 'Anything else?', kind: 'yes-no', required: false }],
    autoItems: template.autoItems,
    template: { templateId: template.templateId, templateVersion: template.version },
  })
  expect(copied.status).toBe(200)
  const withTemplate = await copied.json() as ProjectWeeklyReportFormResponse
  expect(withTemplate.upcoming?.template).toEqual({
    templateId: template.templateId,
    templateVersion: 1,
    name: 'Standard weekly',
  })
  expect(withTemplate.upcoming?.fields).toHaveLength(2)
  expect(withTemplate.latestTemplate).toBeUndefined()

  const published = await request(`/api/weekly-report-templates/${template.templateId}`, 'PUT', {
    expectedVersion: 1,
    name: 'Standard weekly',
    fields: [{ fieldId: 'blockers', label: 'Blockers', kind: 'long-text', required: true }],
    autoItems: ['completed-work'],
  })
  expect(published.status).toBe(200)
  expect((await published.json() as WeeklyReportTemplateResponse).template.version).toBe(2)

  // Publishing leaves the Project's own questions alone and only offers the newer version.
  const afterPublish = await (await request(formPath)).json() as ProjectWeeklyReportFormResponse
  expect(afterPublish.upcoming?.fields).toHaveLength(2)
  expect(afterPublish.upcoming?.template?.templateVersion).toBe(1)
  expect(afterPublish.latestTemplate).toEqual({ templateId: template.templateId, version: 2 })

  const stale = await request(`/api/weekly-report-templates/${template.templateId}`, 'PUT', {
    expectedVersion: 1,
    name: 'Other',
    fields: [],
    autoItems: [],
  })
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ code: 'WeeklyReportTemplateConflict' })

  const missing = await request('/api/weekly-report-templates/unknown', 'PUT', {
    expectedVersion: 1,
    name: 'Other',
    fields: [],
    autoItems: [],
  })
  expect(missing.status).toBe(404)
})

test('lets any member list the templates but only an administrator publish them', async () => {
  configureFakeProjectClients(true)
  await request('/api/weekly-report-templates', 'POST', { name: 'Standard', fields: [], autoItems: [] }, 'template-1')

  // The same Workspace, now read by a member who administers nothing.
  configureFakeProjectClients(true, { workspaceRole: 'member' })
  const listed = await request('/api/weekly-report-templates')
  expect(listed.status).toBe(200)
  expect(await listed.json() as WeeklyReportTemplateListResponse).toMatchObject({
    templates: [{ name: 'Standard', version: 1 }],
    canEdit: false,
  })

  const refused = await request('/api/weekly-report-templates', 'POST', { name: 'Mine', fields: [], autoItems: [] })
  expect(refused.status).toBe(403)
})

test('lists the forms in force for the caller own Projects of the Team', async () => {
  configureFakeProjectClients(true)
  await request(formPath, 'PUT', { expectedVersion: 0, fields: [], autoItems: ['completed-work'] })

  const thisWeek = await request('/api/teams/core-team/weekly-report-forms')
  expect(thisWeek.status).toBe(200)
  const current = await thisWeek.json() as MemberWeeklyReportFormsResponse
  // The saved version starts next week, so this week still has no questions.
  expect(current).toMatchObject({ teamId: 'core-team', forms: [] })

  const nextWeek = await request(`/api/teams/core-team/weekly-report-forms?week=${addDays(current.weekStart, 7)}`)
  const upcoming = await nextWeek.json() as MemberWeeklyReportFormsResponse
  expect(upcoming.weekStart).toBe(addDays(current.weekStart, 7))
  expect(upcoming.forms.map((form) => form.projectId)).toEqual([projectId])

  const tooFar = await request(`/api/teams/core-team/weekly-report-forms?week=${addDays(current.weekStart, 14)}`)
  expect(tooFar.status).toBe(400)
  expect(await tooFar.json()).toMatchObject({ code: 'InvalidWeeklyReportForm' })

  const invalid = await request('/api/teams/core-team/weekly-report-forms?week=2026-13-01')
  expect(invalid.status).toBe(400)

  // A report kept under an earlier week start day names its week by another day, read as given.
  const midWeek = await request(`/api/teams/core-team/weekly-report-forms?week=${addDays(current.weekStart, 2)}`)
  expect(midWeek.status).toBe(200)
  expect(await midWeek.json()).toMatchObject({ weekStart: addDays(current.weekStart, 2), forms: [] })
})

test('leaves out the Projects the caller is not a member of', async () => {
  configureFakeProjectClients(true)
  await request(formPath, 'PUT', { expectedVersion: 0, fields: [], autoItems: ['completed-work'] })

  // The Project keeps its form, but a viewer is not asked to fill it in.
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ projectId, role: 'viewer' }],
  })
  const current = await (await request('/api/teams/core-team/weekly-report-forms')).json() as MemberWeeklyReportFormsResponse
  const response = await request(`/api/teams/core-team/weekly-report-forms?week=${addDays(current.weekStart, 7)}`)
  expect(response.status).toBe(200)
  expect(await response.json() as MemberWeeklyReportFormsResponse).toMatchObject({ forms: [] })
})

test('lets a Workspace administrator change the form of a Project they are not a member of', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'admin',
    projectAccesses: [],
  })
  const read = await request(formPath)
  expect(read.status).toBe(200)
  expect(await read.json()).toMatchObject({ canEdit: true })
  const saved = await request(formPath, 'PUT', { expectedVersion: 0, fields, autoItems: [] })
  expect(saved.status).toBe(200)
  expect((await request('/api/teams/core-team/projects/not-in-team/weekly-report-form')).status).toBe(404)
  expect((await request('/api/teams/no-such-team/projects/refero/weekly-report-form')).status).toBe(404)
})

/**
 * Signs the fixture member in through Enterprise SSO with one custom role on the fixture Team.
 *
 * @param permissions - Permissions of the custom role granted at the Team.
 * @returns The bearer authorization header for the member.
 */
async function configureEnterpriseTeamRole(permissions: EnterprisePermissionId[]): Promise<string> {
  configureFakeProjectClients(false, {
    workspaceRole: 'member',
    teamProjects: [{ id: projectId, name: 'Refero', tone: 'blue' }],
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const now = '2026-08-10T00:00:00.000Z'
  await identity.putIdentityProvider({
    workspaceId,
    providerId: 'idp-weekly-forms',
    kind: 'oidc',
    displayName: 'Weekly forms directory',
    cognitoProviderName: 'EnterpriseOidc',
    status: 'active',
    revision: 1,
    issuer: 'https://idp.example.com',
    clientId: 'enterprise-client',
    authorizationEndpoint: 'https://idp.example.com/authorize',
    tokenEndpoint: 'https://idp.example.com/token',
    jwksUri: 'https://idp.example.com/jwks',
    scopes: ['openid', 'email'],
    createdAt: now,
    updatedAt: now,
    lastTestedAt: now,
  })
  await identity.putCustomRole({
    workspaceId,
    roleId: 'custom:weekly-forms',
    name: 'Weekly forms',
    permissions,
    guestAssignable: false,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  })
  const user = await identity.upsertScimUser({
    workspaceId,
    identityProviderId: 'idp-weekly-forms',
    externalId: 'weekly-forms-user',
    userName: 'demo@example.com',
    emails: ['demo@example.com'],
    active: true,
    linkedMemberKey: 'demo@example.com',
    idempotencyKey: 'weekly-forms-user',
  })
  const group = await identity.upsertScimGroup({
    workspaceId,
    identityProviderId: 'idp-weekly-forms',
    externalId: 'weekly-forms-group',
    displayName: 'Weekly forms',
    active: true,
    memberUserIds: [user.userId],
    idempotencyKey: 'weekly-forms-group',
  })
  const desiredUser = (await identity.getSnapshot(workspaceId)).scimUsers.find((candidate) =>
    candidate.userId === user.userId
  )
  if (!desiredUser) throw new Error('Expected the SCIM user to exist.')
  await identity.markScimUserApplied(workspaceId, desiredUser.userId, desiredUser.version)
  await identity.markScimGroupApplied(workspaceId, group.groupId, group.version)
  await identity.putGroupMapping({
    workspaceId,
    mappingId: 'weekly-forms-mapping',
    identityProviderId: 'idp-weekly-forms',
    directoryGroupId: group.groupId,
    roleId: 'custom:weekly-forms',
    scope: { workspaceId, kind: 'team', targetId: 'core-team' },
    enabled: true,
    priority: 0,
    revision: 1,
    updatedAt: now,
  })
  setTestAppDependencies({ enterpriseIdentity: identity })
  return `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}`
}

test('lists a Project for an Enterprise member who may write to it, but not for a reader', async () => {
  configureFakeProjectClients(true)
  await request(formPath, 'PUT', { expectedVersion: 0, fields: [], autoItems: ['completed-work'] })
  const current = await (await request('/api/teams/core-team/weekly-report-forms')).json() as MemberWeeklyReportFormsResponse
  const nextWeekPath = `/api/teams/core-team/weekly-report-forms?week=${addDays(current.weekStart, 7)}`

  await withTestEnvironment(enterpriseEnvironment, async () => {
    const writer = await configureEnterpriseTeamRole(['teams.read', 'projects.read', 'projects.write'])
    const listed = await app.request(nextWeekPath, { headers: { Authorization: writer } })
    expect(listed.status).toBe(200)
    expect((await listed.json() as MemberWeeklyReportFormsResponse).forms.map((form) => form.projectId))
      .toEqual([projectId])

    const reader = await configureEnterpriseTeamRole(['teams.read', 'projects.read'])
    const left = await app.request(nextWeekPath, { headers: { Authorization: reader } })
    expect(left.status).toBe(200)
    expect(await left.json() as MemberWeeklyReportFormsResponse).toMatchObject({ forms: [] })
  })
})

test('requires a bearer token', async () => {
  configureFakeProjectClients(true)
  const response = await app.request(formPath)
  expect(response.status).toBe(401)
})
