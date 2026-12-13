import type {
  CreateProjectFromPrecedentResponse,
  EnterprisePermissionId,
  EnterpriseRoleAssignment,
  PrecedentSearchResponse,
  ProjectCharterState,
  ProjectPrecedentResponse,
} from '@mukuroji/contracts'
import { WORK_ITEM_HIERARCHY_MAX_ITEMS } from '@mukuroji/contracts'
import { afterEach, expect, test } from 'bun:test'
import { CognitoServiceError } from '../modules/authentication'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import { InMemoryPlanningClient, PlanningError } from '../modules/planning/planning'
import { ProjectDataError } from '../modules/directory'
import { createTeamIssueAuditEntityId, WorkItemConfigurationError } from '../modules/work-items'
import { createAuditEvent } from '../modules/audit'
import { createInMemoryDeveloperPlatformAdapters } from '../modules/developer-platform/adapter-out/in-memory/developer-platform-adapters'
import { createApiTestHarness } from './test-support/api-test-harness'

const {
  app,
  configureFakeAuthenticatedUser,
  configureFakeProjectClients,
  createAccessToken,
  getTestAppDependencies,
  resetTestApp,
  setTestAppDependencies,
  withTestEnvironment,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

/**
 * Sends an authenticated JSON request.
 *
 * @param path - Request path.
 * @param method - HTTP method.
 * @param body - JSON body, if any.
 * @param idempotencyKey - Idempotency key header, if any.
 * @returns The response.
 */
function request(path: string, method: string, body?: unknown, idempotencyKey?: string) {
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
 * Searches precedents with the test token.
 *
 * @param question - Question.
 * @returns The parsed response.
 */
async function search(question: string): Promise<PrecedentSearchResponse> {
  const response = await request('/api/precedents/search', 'POST', { question })
  expect(response.status).toBe(200)
  return await response.json() as PrecedentSearchResponse
}

/** Two Projects with similar names; only Refero is closed. */
const teamProjects = [
  { id: 'refero', name: 'Refero', tone: 'blue' as const },
  { id: 'refero-next', name: 'Refero Next', tone: 'green' as const },
]

test('finds a closed Project by its lessons and name, and leaves open Projects out', async () => {
  configureFakeProjectClients(true, {
    role: 'manager',
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
  })
  const saved = await request('/api/teams/core-team/projects/refero/retrospective', 'PUT', {
    expectedRevision: 0,
    retrospective: {
      summary: 'Moved the billing screens to the new design system.',
      lessons: [{ kind: 'change', text: 'Freeze the design tokens before migrating screens', evidence: [] }],
      unfinishedWorkItems: [],
      confirmed: true,
    },
  })
  expect(saved.status).toBe(200)

  const byLesson = await search('design tokens の移行')
  expect(byLesson.terms).toContain('design')
  expect(byLesson.precedents).toHaveLength(1)
  expect(byLesson.precedents[0]).toMatchObject({
    teamId: 'core-team',
    projectId: 'refero',
    name: 'Refero',
    href: '/projects/refero/precedent?teamId=core-team',
    records: { retrospective: 'confirmed', lessonCount: 1 },
  })
  expect(byLesson.precedents[0]?.matches.map((match) => match.field)).toEqual(expect.arrayContaining(['summary', 'lesson']))
  expect(typeof byLesson.precedents[0]?.records.workItemCount).toBe('number')

  const byName = await search('Refero')
  expect(byName.precedents.map((precedent) => precedent.projectId)).toEqual(['refero'])
  expect(byName.precedents[0]?.matches[0]).toMatchObject({ field: 'name', term: 'refero', text: 'Refero' })
})

test('shows a closed Project without a retrospective as not reviewed at the time', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
  })
  const result = await search('Refero')
  expect(result.precedents[0]?.records).toMatchObject({ retrospective: 'unconfirmed', lessonCount: 0 })
})

test('returns nothing from Projects the caller cannot read', async () => {
  configureFakeProjectClients(false, {
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
  })
  expect((await search('Refero')).precedents).toEqual([])
})

test('rejects a blank question', async () => {
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  const response = await request('/api/precedents/search', 'POST', { question: '  ' })
  expect(response.status).toBe(400)
})

/**
 * Tells whether a response body is a procedure whose steps each name their Work Item.
 *
 * @param value - Parsed response body.
 * @returns Whether the body has a schema version and steps with string Work Item IDs.
 */
function isPrecedentProcedure(value: unknown): value is ProjectPrecedentResponse {
  if (typeof value !== 'object' || value === null) return false
  const steps: unknown = Reflect.get(value, 'steps')
  return typeof Reflect.get(value, 'schemaVersion') === 'number' &&
    Array.isArray(steps) &&
    steps.every((step: unknown) =>
      typeof step === 'object' && step !== null && typeof Reflect.get(step, 'workItemId') === 'string')
}

/**
 * Reads a past Project's procedure through the API, failing here when the read does not answer
 * with a procedure, rather than in a later copy request.
 *
 * @param projectId - The fake Team's Project read.
 * @returns The procedure.
 */
async function readPrecedentProcedure(projectId: string): Promise<ProjectPrecedentResponse> {
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent`, 'GET')
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  if (!isPrecedentProcedure(body)) throw new Error('The precedent read did not answer with a procedure.')
  return body
}

/**
 * Whether a parsed response body is a created copy, so a test reads its fields as sent.
 *
 * @param value - Parsed response body.
 * @returns Whether the body names the copy's Team, Project, name, link, and Work Item count.
 */
function isPrecedentCopy(value: unknown): value is CreateProjectFromPrecedentResponse {
  if (typeof value !== 'object' || value === null) return false
  return ['teamId', 'projectId', 'name', 'href'].every((key) => typeof Reflect.get(value, key) === 'string') &&
    Number.isSafeInteger(Reflect.get(value, 'workItemCount'))
}

/**
 * Reads a copy response, failing here when it does not answer 201 with a created copy.
 *
 * @param response - Response of a copy request.
 * @returns The created copy.
 */
async function readPrecedentCopy(response: Response): Promise<CreateProjectFromPrecedentResponse> {
  expect(response.status).toBe(201)
  const body: unknown = await response.json()
  if (!isPrecedentCopy(body)) throw new Error('The copy request did not answer with a created copy.')
  return body
}

/**
 * Finds a Project of the fake Team with its Work Items.
 *
 * @returns The Project ID and its Work Items.
 */
async function readFakeProject() {
  const { issues } = await getTestAppDependencies().workItems.teamIssues.getTeamIssues('user#demo@example.com', 'core-team')
  const projectId = issues.find((issue) => issue.assignedProjectId !== undefined)?.assignedProjectId
  if (!projectId) throw new Error('The fake Team has no Project Work Item.')
  return { projectId, workItems: issues.filter((issue) => issue.assignedProjectId === projectId) }
}

test('rebuilds a past Project procedure with its decisions, lessons, and members', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const { projectId, workItems } = await readFakeProject()
  const [first] = workItems
  if (!first) throw new Error('The fake Project has no Work Item.')
  const decided = await request(`/api/teams/core-team/projects/${projectId}/decision-log/entries`, 'POST', {
    entry: {
      title: 'Ship weekly',
      content: 'Release every Friday.',
      rationale: 'Smaller releases are easier to roll back.',
      decidedAt: '2026-11-27T01:00:00.000Z',
      relatedWorkItemIds: [first.id],
      status: 'active',
      origin: 'project',
    },
  }, 'precedent-decision-1')
  expect(decided.status).toBe(201)
  setTestAppDependencies({ ...createInMemoryDeveloperPlatformAdapters() })
  const linked = await request(`/api/teams/core-team/issues/${first.id}/web-links`, 'POST', {
    url: 'https://example.com/release-notes',
    title: 'Release notes',
  }, 'precedent-link-1')
  expect(linked.status).toBe(201)
  const saved = await request(`/api/teams/core-team/projects/${projectId}/retrospective`, 'PUT', {
    expectedRevision: 0,
    retrospective: {
      summary: 'Closed on time.',
      lessons: [{ kind: 'keep', text: 'Weekly releases', evidence: [] }],
      unfinishedWorkItems: [],
      confirmed: true,
    },
  })
  expect(saved.status).toBe(200)

  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent`, 'GET')
  expect(response.status).toBe(200)
  const procedure = await response.json() as ProjectPrecedentResponse
  expect(procedure).toMatchObject({
    schemaVersion: 1,
    teamId: 'core-team',
    projectId,
    retrospective: 'confirmed',
    summary: 'Closed on time.',
    lessons: [{ kind: 'keep', text: 'Weekly releases' }],
  })
  const doneIds = procedure.steps.flatMap((step) => step.done.map((workItem) => workItem.workItemId))
  expect(doneIds).toContain(first.id)
  const decisionStep = procedure.steps.find((step) => step.decisions.some((decision) => decision.title === 'Ship weekly'))
  expect(decisionStep?.decisions[0]).toMatchObject({ rationale: 'Smaller releases are easier to roll back.' })
  expect(decisionStep?.done.map((workItem) => workItem.workItemId).concat(decisionStep.workItemId)).toContain(first.id)
  expect(procedure.members.length).toBeGreaterThan(0)
  // The Work Item is still in the Project when read again, so its link is shown.
  const deliverables = procedure.steps.flatMap((step) => step.deliverables).concat(procedure.unplaced.deliverables)
  expect(deliverables.map((deliverable) => deliverable.url)).toContain('https://example.com/release-notes')
})

test('leaves the status updates out and marks the procedure incomplete when the Project is too large to read them', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const { projectId } = await readFakeProject()
  const planning = new InMemoryPlanningClient()
  planning.listUpdates = async () => {
    throw new PlanningError(413, 'PlanningWorkItemLimitExceeded', 'Too many Work Items to read.')
  }
  setTestAppDependencies({ planning })
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent`, 'GET')
  expect(response.status).toBe(200)
  const procedure = await response.json() as ProjectPrecedentResponse
  expect(procedure.incomplete).toBe(true)
  expect(procedure.steps.length).toBeGreaterThan(0)
})

test('refuses a Team the caller cannot read and answers 404 for a Project outside the Team', async () => {
  configureFakeProjectClients(false, { workspaceRole: 'member', teamProjects })
  expect((await request('/api/teams/core-team/projects/refero/precedent', 'GET')).status).toBe(403)
  resetTestApp()
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member', teamProjects })
  expect((await request('/api/teams/core-team/projects/elsewhere/precedent', 'GET')).status).toBe(404)
})

test('creates a proposed Project with the chosen steps of a precedent and keeps the link across charter edits', async () => {
  const createdProjects: Record<string, unknown>[] = []
  // The fake directory reads this list on every call, so a created Project is listed afterwards.
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  // The Work Items the copy creates: their titles and the Project they are created in.
  const createdWorkItems: { title: string, assignedProjectId?: string }[] = []
  configureFakeProjectClients(true, {
    // Two steps, of which only the first is chosen, so a copy of both would show.
    teamIssueCount: 2,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
    projectCreateHook: (input) => {
      createdProjects.push(input)
      if (typeof input.idempotencyResourceId === 'string') {
        directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
      }
    },
    issueCreateHook: (input) => {
      const { title, assignedProjectId } = input
      if (typeof title !== 'string') throw new Error('A created Work Item has no title.')
      createdWorkItems.push({ title, ...(typeof assignedProjectId === 'string' ? { assignedProjectId } : {}) })
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const [firstStep, secondStep] = procedure.steps
  if (!firstStep || !secondStep) throw new Error('The fake Project has fewer than two steps.')
  const body = {
    name: 'Billing again',
    startDate: '2027-01-04',
    stepWorkItemIds: [firstStep.workItemId],
    description: 'Lessons: freeze tokens first.',
  }

  const created = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-1')
  const copy = await readPrecedentCopy(created)
  expect(copy).toMatchObject({ teamId: 'core-team', name: 'Billing again' })
  // Only the chosen step is copied, into the new Project.
  expect(copy.workItemCount).toBe(1)
  expect(createdWorkItems).toEqual([{ title: firstStep.title, assignedProjectId: copy.projectId }])
  expect(copy.href).toBe(`/projects/${copy.projectId}/overview?teamId=core-team`)

  const replay = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-1')
  expect(replay.status).toBe(201)
  expect((await readPrecedentCopy(replay)).projectId).toBe(copy.projectId)
  const changed = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', {
    ...body,
    startDate: '2027-02-01',
  }, 'copy-1')
  expect(changed.status).toBe(409)
  expect(await changed.json()).toMatchObject({ code: 'PrecedentCopyConflict' })

  const charterPath = `/api/teams/core-team/projects/${copy.projectId}/charter`
  const charter = await (await request(charterPath, 'GET')).json() as ProjectCharterState
  expect(createdProjects[0]).toMatchObject({ name: 'Billing again', lifecycleState: 'proposed' })
  expect(charter.charter).toMatchObject({
    precedentProjectId: projectId,
    description: 'Lessons: freeze tokens first.',
    plannedStartDate: '2027-01-04',
  })
  const edited = await request(charterPath, 'PUT', {
    expectedRevision: charter.revision,
    charter: { description: 'Edited', tags: [], repositoryUrls: [] },
  })
  expect(edited.status).toBe(200)
  expect((await edited.json() as ProjectCharterState).charter.precedentProjectId).toBe(projectId)
})

test('writes each copied Work Item only while the caller keeps their authorization', async () => {
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  const workItemCreates: unknown[][] = []
  // Whether the copy created its Project, which advances the caller's member version.
  let projectCreated = false
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
    projectCreateHook: (input) => {
      if (typeof input.idempotencyResourceId === 'string') {
        directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
      }
      projectCreated = true
    },
    // The fake reads every Work Item as existing; the copy's own must be missing to be created.
    detailReadHook: async (issueId) => {
      if (issueId.includes('_wbs_')) throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
    },
    issueCreateHook: (input) => {
      workItemCreates.push([...(input.authorizationConditionChecks ?? [])])
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const body = { name: 'Billing again', startDate: '2027-01-04', stepWorkItemIds: procedure.steps.map((step) => step.workItemId) }
  const workspaceAccess = getTestAppDependencies().workspace.workspaceAccess
  const before = await workspaceAccess.getActiveMember('user#demo@example.com', 'demo@example.com')
  if (!before) throw new Error('The fake has no caller member.')
  const projectDirectory = getTestAppDependencies().workspace.projectDirectory
  const updateProjectCharter = projectDirectory.updateProjectCharter.bind(projectDirectory)
  // The authorization checks each charter save carried.
  const charterSaves: unknown[][] = []
  setTestAppDependencies({
    workspaceAccess: {
      ...workspaceAccess,
      /**
       * Reads the caller one version further once the copy created its Project, as the DynamoDB
       * adapter does after the Project write advanced it.
       *
       * @param workspaceId - The Workspace whose member is read.
       * @param memberKey - The member read.
       * @returns The member, at the advanced version after the Project was created.
       */
      async getActiveMember(workspaceId, memberKey) {
        const member = await workspaceAccess.getActiveMember(workspaceId, memberKey)
        return member && projectCreated ? { ...member, version: member.version + 1 } : member
      },
    },
    projectDirectory: {
      ...projectDirectory,
      /**
       * Records the authorization checks of each charter save before saving it as the fake does.
       *
       * @param args - The save as the fake takes it.
       * @returns The fake's saved charter.
       */
      async updateProjectCharter(...args: Parameters<typeof updateProjectCharter>) {
        charterSaves.push([...(args[7] ?? [])])
        return updateProjectCharter(...args)
      },
    },
  })

  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-lost')
  expect(response.status).toBe(201)
  expect(workItemCreates).toHaveLength((await readPrecedentCopy(response)).workItemCount)
  expect(workItemCreates.length).toBeGreaterThan(0)
  // The caller as the copy writes with them: an active member at the version the Project write
  // advanced them to, for the Work Items and the charter alike.
  const memberAtAdvancedVersion = expect.objectContaining({
    ConditionCheck: expect.objectContaining({
      Key: { workspaceId: 'user#demo@example.com', recordKey: 'MEMBER#demo@example.com' },
      ConditionExpression: expect.stringContaining('#status = :active AND #version = :expectedVersion'),
      ExpressionAttributeNames: expect.objectContaining({ '#status': 'status', '#version': 'version' }),
      ExpressionAttributeValues: expect.objectContaining({ ':active': 'active', ':expectedVersion': before.version + 1 }),
    }),
  })
  for (const checks of workItemCreates) expect(checks).toContainEqual(memberAtAdvancedVersion)
  expect(charterSaves).toHaveLength(1)
  expect(charterSaves[0]).toContainEqual(memberAtAdvancedVersion)
})

test('refuses a precedent copy whose Work Item hierarchy cannot be read whole, before creating anything', async () => {
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const [firstStep] = procedure.steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  // The Team grew past the hierarchy read limit after the procedure was shown.
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  setTestAppDependencies({
    teamIssues: {
      ...teamIssues,
      /**
       * Fails every WBS read as a Team past both the usual and the resume limit would.
       *
       * @returns Never; the read is always refused with 413.
       */
      async getTeamHierarchyEntries() {
        throw new ProjectDataError(413, 'WorkItemListLimitExceeded', 'Too many Work Items to read.')
      },
    },
  })
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-incomplete')
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
  expect(createdProjects).toEqual([])
})

test('refuses a precedent copy when the Work Item list and the WBS name different Work Items', async () => {
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const [firstStep] = procedure.steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  // Each WBS read misses the Project's Work Items, as if they moved out after the list was read.
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const readEntries = teamIssues.getTeamHierarchyEntries?.bind(teamIssues)
  if (!readEntries) throw new Error('The fake has no hierarchy read.')
  let wbsReads = 0
  setTestAppDependencies({
    teamIssues: {
      ...teamIssues,
      /**
       * Reads the Team's WBS without the Project's Work Items, so it never matches the list.
       *
       * @param directoryId - The Workspace whose Team is read.
       * @param teamId - The Team whose WBS is read.
       * @param limit - The most entries the reader accepts.
       * @returns The Team's entries other than the Project's.
       */
      async getTeamHierarchyEntries(directoryId, teamId, limit) {
        wbsReads += 1
        return (await readEntries(directoryId, teamId, limit)).filter((entry) => entry.issue.assignedProjectId !== projectId)
      },
    },
  })
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-mismatch')
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
  expect(createdProjects).toEqual([])
  // The list and the WBS were read again once before the procedure was taken as incomplete.
  expect(wbsReads).toBeGreaterThanOrEqual(2)
})

test('reads the list again after the WBS, and refuses a copy while the Project\'s Work Items keep changing', async () => {
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const [firstStep] = procedure.steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  // Every list read sees the Project's Work Items one edit later, as if a member kept renaming
  // and moving them while the WBS was read.
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const readIssues = teamIssues.getTeamIssues.bind(teamIssues)
  let listReads = 0
  setTestAppDependencies({
    teamIssues: {
      ...teamIssues,
      /**
       * Lists the Team's Work Items with the Project's ones at a new revision on every read.
       *
       * @param directoryId - The Workspace whose Team is read.
       * @param teamId - The Team whose Work Items are listed.
       * @param readOptions - Options passed through to the fake.
       * @returns The Work Items, the Project's ones edited once more.
       */
      async getTeamIssues(directoryId, teamId, readOptions) {
        listReads += 1
        const listed = await readIssues(directoryId, teamId, readOptions)
        return {
          ...listed,
          issues: listed.issues.map((issue) => issue.assignedProjectId === projectId
            ? { ...issue, revision: issue.revision + listReads, title: `${issue.title} (${listReads})` }
            : issue),
        }
      },
    },
  })
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-edited')
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
  expect(createdProjects).toEqual([])
  // Each of the two attempts read the list before and after the WBS.
  expect(listReads).toBeGreaterThanOrEqual(4)
})

test('refuses a copy while parents keep moving after each WBS read', async () => {
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const [firstStep] = procedure.steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  // A parent move lands with every revision read, so no WBS read is of one moment. A move does
  // not change any Work Item's revision, so only the relation graph revision shows it.
  const workItemConfigurations = getTestAppDependencies().workItems.workItemConfigurations
  let graphRevision = 0
  setTestAppDependencies({
    workItemConfigurations: {
      ...workItemConfigurations,
      /**
       * Reads the relation graph revision, which a concurrent move advances every time.
       *
       * @returns A revision newer than the last one read.
       */
      async getRelationGraphRevision() {
        graphRevision += 1
        return graphRevision
      },
    },
  })
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-moving')
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
  expect(createdProjects).toEqual([])
})

test('marks a procedure incomplete and refuses its copy while the relation graph revision cannot be read', async () => {
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const { projectId } = await readFakeProject()
  const [firstStep] = (await readPrecedentProcedure(projectId)).steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  const workItemConfigurations = getTestAppDependencies().workItems.workItemConfigurations
  setTestAppDependencies({
    workItemConfigurations: {
      ...workItemConfigurations,
      /**
       * Fails the revision read the way the adapter reports a throttled read.
       *
       * @returns Never; the read always fails.
       */
      async getRelationGraphRevision() {
        throw new WorkItemConfigurationError(503, 'WorkItemRelationGraphUnavailable', 'Retry the request.')
      },
    },
  })
  // Reading the procedure still answers, marked incomplete.
  expect((await readPrecedentProcedure(projectId)).incomplete).toBe(true)
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-revision-down')
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
  expect(createdProjects).toEqual([])
})

test('fails a procedure read closed when the stored relation graph cannot be read', async () => {
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
  })
  const { projectId } = await readFakeProject()
  const workItemConfigurations = getTestAppDependencies().workItems.workItemConfigurations
  setTestAppDependencies({
    workItemConfigurations: {
      ...workItemConfigurations,
      /**
       * Fails the revision read the way the adapter reports a stored graph of an unknown schema.
       *
       * @returns Never; the read always fails.
       */
      async getRelationGraphRevision() {
        throw new WorkItemConfigurationError(503, 'InvalidWorkItemRelationGraph', 'Stored relation graph is invalid.')
      },
    },
  })
  // A broken stored graph fails the read as a server error, not as a procedure merely incomplete.
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent`, 'GET')
  expect(response.status).toBe(502)
  expect(await response.json()).not.toHaveProperty('steps')
})

test('creates a precedent copy\'s Project only while the precedent stays closed', async () => {
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const projectDirectory = getTestAppDependencies().workspace.projectDirectory
  const getProjectCharter = projectDirectory.getProjectCharter.bind(projectDirectory)
  // Whether a member reopened the precedent after the copy read it as closed.
  let reopened = false
  const closedCheck = {
    ConditionCheck: { TableName: 'DirectoryTable', Key: { directoryId: 'user#demo@example.com', entryKey: 'PROJECT#refero' }, ConditionExpression: 'closed' },
  }
  setTestAppDependencies({
    projectDirectory: {
      ...projectDirectory,
      /**
       * Builds the precedent's closed check the Project creation commits with.
       *
       * @returns A recognizable check.
       */
      async createClosedProjectConditionCheck() {
        return closedCheck
      },
      /**
       * Creates the Project as the DynamoDB adapter would: the reopened precedent fails its check.
       *
       * @param args - The creation as the fake takes it.
       * @returns Never; the creation is refused.
       */
      async createProject(...args: Parameters<typeof projectDirectory.createProject>) {
        expect(args[5]).toContainEqual(closedCheck)
        reopened = true
        throw new ProjectDataError(409, 'ConditionalCheckFailedException', 'The transaction condition failed.')
      },
      /**
       * Reads a charter, the precedent active once a member reopened it.
       *
       * @param args - The read as the fake takes it.
       * @returns The charter state.
       */
      async getProjectCharter(...args: Parameters<typeof getProjectCharter>) {
        const state = await getProjectCharter(...args)
        return reopened && args[2] === projectId ? { ...state, lifecycleState: 'active' } : state
      },
    },
  })
  const response = await request(
    `/api/teams/core-team/projects/${projectId}/precedent/copies`,
    'POST',
    { name: 'Billing again', startDate: '2027-01-04', stepWorkItemIds: [procedure.steps[0]?.workItemId] },
    'copy-reopened',
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'InvalidPrecedentCopy', message: 'Only a closed Project can be copied.' })
})

test('refuses a new precedent copy that would take the Team past the Work Items its outline lists', async () => {
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  let createdWorkItems = 0
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
    projectCreateHook: (input) => {
      if (typeof input.idempotencyResourceId === 'string') {
        directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
      }
    },
    issueCreateHook: () => {
      createdWorkItems += 1
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const readEntries = teamIssues.getTeamHierarchyEntries?.bind(teamIssues)
  if (!readEntries) throw new Error('The fake has no hierarchy read.')
  setTestAppDependencies({
    teamIssues: {
      ...teamIssues,
      /**
       * Reads the Team's WBS padded with other Projects' Work Items to exactly the outline limit,
       * so the past Project is still read whole but no Work Item can be added.
       *
       * @param directoryId - The Workspace whose Team is read.
       * @param teamId - The Team whose WBS is read.
       * @param limit - The most entries the reader accepts.
       * @returns The real entries followed by the padding.
       */
      async getTeamHierarchyEntries(directoryId, teamId, limit) {
        const entries = await readEntries(directoryId, teamId, limit)
        const [template] = entries
        if (!template) return entries
        const padding = Array.from({ length: WORK_ITEM_HIERARCHY_MAX_ITEMS - entries.length }, (_unused, index) => ({
          issue: { ...template.issue, id: `other-${index}`, assignedProjectId: 'other' },
          hierarchyRank: `z${String(index).padStart(5, '0')}`,
        }))
        return [...entries, ...padding]
      },
    },
  })
  const response = await request(
    `/api/teams/core-team/projects/${projectId}/precedent/copies`,
    'POST',
    { name: 'Billing again', startDate: '2027-01-04', stepWorkItemIds: [procedure.steps[0]?.workItemId] },
    'copy-into-full-team',
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'InvalidPrecedentCopy' })
  // Nothing was written.
  expect(directoryProjects).toHaveLength(1)
  expect(createdWorkItems).toBe(0)
})

test('resumes a precedent copy whose own Work Items took the Team past the WBS limit, but starts no new copy there', async () => {
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  let failCreates = true
  let createdWorkItems = 0
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
    projectCreateHook: (input) => {
      if (typeof input.idempotencyResourceId === 'string') {
        directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
      }
    },
    detailReadHook: async (issueId) => {
      if (issueId.includes('_wbs_')) throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
    },
    issueCreateHook: () => {
      if (failCreates) throw new ProjectDataError(503, 'WorkItemWriteUnavailable', 'Work Items cannot be written now.')
      createdWorkItems += 1
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const body = { name: 'Billing again', startDate: '2027-01-04', stepWorkItemIds: procedure.steps.map((step) => step.workItemId) }
  const path = `/api/teams/core-team/projects/${projectId}/precedent/copies`
  // The first attempt creates the Project and stops before its Work Items.
  expect((await request(path, 'POST', body, 'copy-grown')).status).toBeGreaterThanOrEqual(500)
  expect(directoryProjects).toHaveLength(2)
  // A member edits the unfinished copy's charter before it is sent again.
  const charterPath = `/api/teams/core-team/projects/${directoryProjects[1]?.id ?? ''}/charter`
  const edited = await request(charterPath, 'PUT', {
    expectedRevision: 0,
    charter: { description: 'Edited by a member', tags: [], repositoryUrls: [] },
  })
  expect(edited.status).toBe(200)
  // The Team is now one Work Item past the usual WBS limit.
  // Each WBS read with its limit, and whether the copy had created Work Items by then.
  const hierarchyReads: { limit: number, afterCreates: boolean }[] = []
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const readEntries = teamIssues.getTeamHierarchyEntries?.bind(teamIssues)
  if (!readEntries) throw new Error('The fake has no hierarchy read.')
  setTestAppDependencies({
    teamIssues: {
      ...teamIssues,
      /**
       * Reads the Team's WBS padded with other Projects' Work Items to one past the usual limit.
       * Like the DynamoDB adapter, a read whose limit the Team is past is refused with 413, so
       * every WBS read of the copy, the ranks included, has to allow for the copy's Work Items.
       *
       * @param directoryId - The Workspace whose Team is read.
       * @param teamId - The Team whose WBS is read.
       * @param limit - The most entries the reader accepts.
       * @returns The real entries followed by the padding.
       */
      async getTeamHierarchyEntries(directoryId, teamId, limit) {
        hierarchyReads.push({ limit, afterCreates: createdWorkItems > 0 })
        if (limit <= WORK_ITEM_HIERARCHY_MAX_ITEMS) {
          throw new ProjectDataError(413, 'WorkItemListLimitExceeded', 'Too many Work Items to read.')
        }
        const entries = await readEntries(directoryId, teamId, limit)
        const [template] = entries
        if (!template) return entries
        const padding = Array.from({ length: WORK_ITEM_HIERARCHY_MAX_ITEMS + 1 - entries.length }, (_unused, index) => ({
          issue: { ...template.issue, id: `other-${index}`, assignedProjectId: 'other' },
          hierarchyRank: `z${String(index).padStart(5, '0')}`,
        }))
        return [...entries, ...padding]
      },
    },
  })
  failCreates = false
  const resumed = await request(path, 'POST', body, 'copy-grown')
  expect(resumed.status).toBe(201)
  expect((await readPrecedentCopy(resumed)).workItemCount).toBeGreaterThan(0)
  // The past Project's WBS before the Work Items, and the ranks after them, were both read with
  // the room past the usual limit.
  // The past Project's WBS is read first at the usual limit, which tells it is past it.
  const beforeCreates = hierarchyReads.filter((read) => !read.afterCreates).map((read) => read.limit)
  const afterCreates = hierarchyReads.filter((read) => read.afterCreates).map((read) => read.limit)
  expect(beforeCreates).toContain(WORK_ITEM_HIERARCHY_MAX_ITEMS + 200)
  expect(afterCreates.length).toBeGreaterThan(0)
  expect([...new Set(afterCreates)]).toEqual([WORK_ITEM_HIERARCHY_MAX_ITEMS + 200])
  const charter = await (await request(charterPath, 'GET')).json() as ProjectCharterState
  // The charter saved meanwhile stays as it is; only the precedent link is added.
  expect(charter.charter).toEqual({
    precedentProjectId: projectId,
    description: 'Edited by a member',
    tags: [],
    repositoryUrls: [],
  })
  // A new copy in a Team this large is refused before anything is written.
  const fresh = await request(path, 'POST', body, 'copy-new-in-large-team')
  expect(fresh.status).toBe(409)
  expect(await fresh.json()).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
  expect(directoryProjects).toHaveLength(2)
})

/**
 * Copies the fake precedent while the Team's WBS is read cut at the limit, so the first attempt
 * stops before its top-level Work Item is ranked, then sends the copy again.
 *
 * @param archive - When a member archives the copy's top-level Work Item: never, before the
 *   retry, or while the retry reads the WBS for the ranks; deletes it during that read; or
 *   archives it during that read and restores it right after; or archives it before the retry
 *   and restores it before that read; or archives it before the retry and restores it right after
 *   that read; or deletes it before the retry. An archived one, or one
 *   deleted during the read, leaves the retry reading the WBS still cut at the limit; a restored
 *   one, or one deleted before the retry, the whole WBS.
 * @returns The retry's status, the Work Items it placed, the copy's charter afterwards, and a
 *   second retry that reads the WBS whole.
 */
async function copyPrecedentAfterCutRanks(archive: 'never' | 'beforeRetry' | 'duringRetry' | 'deletedDuringRetry' | 'deletedBeforeRetry' | 'restoredAfterRead' | 'restoredBeforeRead' | 'archivedThenRestoredAfterRead') {
  // Whether the retry reads the WBS whole, so it can rank a second top-level Work Item.
  const wholeOnRetry = archive === 'never' || archive === 'restoredAfterRead' || archive === 'restoredBeforeRead' || archive === 'deletedBeforeRetry' ||
    archive === 'archivedThenRestoredAfterRead'
  const stepCount = wholeOnRetry ? 2 : 1
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  let createdWorkItems = 0
  // Whether the copy's Work Items exist, as they do once the first attempt created them.
  let copiedExist = false
  // Whether a member archived the copy's top-level Work Item after the first attempt.
  let archived = false
  // Whether the retry has reached the copy's own Work Items, past reading the past Project.
  let readingCopy = false
  // Whether a member deleted the copy's top-level Work Item, before the retry or while it read the WBS.
  let deleted = false
  // Creation audit events by ID, kept as the audit table keeps them after a Work Item is deleted.
  const auditEvents = new Map<string, ReturnType<typeof createAuditEvent>>()
  // Whether the WBS read for the ranks leaves out the copy's first Work Item, archived and restored around it.
  let hideRestored = archive === 'restoredAfterRead' || archive === 'archivedThenRestoredAfterRead'
  configureFakeProjectClients(true, {
    // Two steps give the copy two top-level Work Items; with one archived or deleted while the WBS
    // stays cut, the other could not be ranked, so those cases copy a single step.
    teamIssueCount: stepCount,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
    projectCreateHook: (input) => {
      if (typeof input.idempotencyResourceId === 'string') {
        directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
      }
    },
    detailReadHook: async (issueId) => {
      // The copy's Work Item is missing only until the first attempt created it.
      if (issueId.includes('_wbs_') && !copiedExist && createdWorkItems === 0) {
        throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
      }
    },
    issueCreateHook: () => {
      createdWorkItems += 1
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  expect(procedure.steps.length).toBe(stepCount)
  const body = { name: 'Billing again', startDate: '2027-01-04', stepWorkItemIds: procedure.steps.map((step) => step.workItemId) }
  const path = `/api/teams/core-team/projects/${projectId}/precedent/copies`
  let truncateRanks = true
  let copyId = ''
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const readEntries = teamIssues.getTeamHierarchyEntries?.bind(teamIssues)
  const readDetail = teamIssues.getTeamIssueDetail.bind(teamIssues)
  if (!readEntries) throw new Error('The fake has no hierarchy read.')
  const workItemConfigurations = getTestAppDependencies().workItems.workItemConfigurations
  const replaceParent = workItemConfigurations.replaceParent.bind(workItemConfigurations)
  const createTeamIssue = teamIssues.createTeamIssue.bind(teamIssues)
  const workspaceAuditEvents = getTestAppDependencies().workspace.auditEvents
  // Each placement the copy wrote: the Work Item, the Project it was placed under, and its rank.
  const placements: { workItemId: string, assignedProjectId?: string, hierarchyRank?: string }[] = []
  // The condition checks each placement committed with.
  const placementChecks: unknown[][] = []
  setTestAppDependencies({
    auditEvents: {
      ...workspaceAuditEvents,
      /**
       * Reads a creation audit event the copy's Work Items were created with.
       *
       * @param _workspaceId - The Workspace whose event is read.
       * @param eventId - The event's deterministic ID.
       * @returns The event, or undefined when none was recorded under that ID.
       */
      async getEvent(_workspaceId, eventId) {
        return auditEvents.get(eventId)
      },
    },
    workItemConfigurations: {
      ...workItemConfigurations,
      /**
       * Records each placement and the authorization checks it commits with, before applying it
       * as the fake does.
       *
       * @param args - The placement as the fake takes it: Workspace, Team, placement, configuration
       *   checks, audit, and authorization checks.
       * @returns The fake's placement result.
       */
      async replaceParent(...args: Parameters<typeof replaceParent>) {
        const [, , input, , , authorizationChecks] = args
        placementChecks.push([...(authorizationChecks ?? [])])
        placements.push({
          workItemId: input.child.workItemId,
          ...(input.child.assignedProjectId ? { assignedProjectId: input.child.assignedProjectId } : {}),
          ...(input.hierarchyRank ? { hierarchyRank: input.hierarchyRank } : {}),
        })
        return replaceParent(...args)
      },
    },
    teamIssues: {
      ...teamIssues,
      /**
       * Creates a Work Item and records its creation audit event as the DynamoDB adapter does. A
       * deleted Work Item cannot be created again under its ID while that event remains, as the
       * event's conditional write refuses it.
       *
       * @param args - The creation as the fake takes it: Workspace, Team, Work Item, member, and
       *   the creation's audit context.
       * @returns The fake's creation result.
       */
      async createTeamIssue(...args: Parameters<typeof createTeamIssue>) {
        const [, teamId, input, , context] = args
        const workItemId = input.idempotencyResourceId
        if (typeof workItemId === 'string' && typeof teamId === 'string' && context) {
          const event = createAuditEvent({
            context,
            eventType: 'work-item.created',
            entity: { type: 'work-item', id: createTeamIssueAuditEntityId(teamId, workItemId) },
            expiresAt: 4_102_444_800,
          })
          if (deleted && auditEvents.has(event.eventId)) {
            throw new ProjectDataError(409, 'ConditionalCheckFailedException', 'The transaction condition failed.')
          }
          auditEvents.set(event.eventId, event)
        }
        return createTeamIssue(...args)
      },
      /**
       * Reads a Work Item, with the copy's first one archived or deleted once a member did so.
       *
       * @param directoryId - The Workspace whose Team is read.
       * @param teamId - The Team that owns the Work Item.
       * @param issueId - The Work Item read.
       * @param readOptions - Options passed through to the fake.
       * @returns The Work Item, archived when it is the copy's first one; a deleted one is not found.
       */
      async getTeamIssueDetail(directoryId, teamId, issueId, readOptions) {
        if (copyId !== '' && issueId.startsWith(`${copyId}_wbs_`)) readingCopy = true
        if (deleted && issueId === `${copyId}_wbs_0`) {
          throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
        }
        const detail = await readDetail(directoryId, teamId, issueId, readOptions)
        return archived && issueId === `${copyId}_wbs_0`
          ? { ...detail, issue: { ...detail.issue, archivedAt: '2027-01-01T00:00:00.000Z' } }
          : detail
      },
      /**
       * Reads the Team's WBS as the DynamoDB adapter does once the Team grew past the limit after
       * the copy's Work Items were created: one entry past the limit, other Projects' Work Items
       * first, so the new top-level Work Items are cut off.
       *
       * @param directoryId - The Workspace whose Team is read.
       * @param teamId - The Team whose WBS is read.
       * @param limit - The most entries the reader accepts.
       * @returns The stored entries, or other Work Items cut at one past the limit.
       */
      async getTeamHierarchyEntries(directoryId, teamId, limit) {
        const entries = await readEntries(directoryId, teamId, limit)
        const [template] = entries
        if (!template) return entries
        // Restored after the retry read it as archived, and before this read for the ranks.
        if (archive === 'restoredBeforeRead' && readingCopy) archived = false
        if (!truncateRanks) {
          // The whole WBS holds the copy's unarchived Work Items, which the fake lists once created;
          // one archived while this read ran, and restored right after it, is left out too.
          const hidden = archived || hideRestored || deleted
          // Read as archived before the retry, and restored right after this read left it out.
          if (archive === 'archivedThenRestoredAfterRead' && readingCopy) archived = false
          return entries.filter((entry) => !hidden || entry.issue.id !== `${copyId}_wbs_0`)
        }
        // The past Project is read whole; only the ranks, read after the copy's Work Items, are cut.
        if (createdWorkItems === 0 || (copiedExist && !readingCopy)) return entries
        // Archived after the retry read the copy's Work Items, and before this read for the ranks.
        if (archive === 'duringRetry' && readingCopy) archived = true
        if (archive === 'deletedDuringRetry' && readingCopy) deleted = true
        return Array.from({ length: limit + 1 }, (_unused, index) => ({
          issue: { ...template.issue, id: `other-${index}`, assignedProjectId: 'other' },
          hierarchyRank: `a${String(index).padStart(5, '0')}`,
        }))
      },
    },
  })
  const cut = await request(path, 'POST', body, 'copy-cut')
  expect(cut.status).toBe(409)
  expect(await cut.json()).toMatchObject({ code: 'WorkItemHierarchyTooLarge' })
  copyId = directoryProjects[1]?.id ?? ''
  // The copy is not recorded as finished, so a retry places its steps.
  const charterPath = `/api/teams/core-team/projects/${copyId}/charter`
  const unfinished = await (await request(charterPath, 'GET')).json() as ProjectCharterState
  expect(unfinished.charter.precedentProjectId).toBeUndefined()
  const created = createdWorkItems
  copiedExist = true
  archived = archive === 'beforeRetry' || archive === 'restoredBeforeRead' || archive === 'archivedThenRestoredAfterRead'
  deleted = archive === 'deletedBeforeRetry'
  // Without the archived Work Item to leave out, the retry reads the WBS whole.
  truncateRanks = !wholeOnRetry
  placements.length = 0
  const resumed = await request(path, 'POST', body, 'copy-cut')
  // Nothing was created again.
  expect(createdWorkItems).toBe(created)
  const finished = await (await request(charterPath, 'GET')).json() as ProjectCharterState
  /**
   * Sends the copy once more, with the WBS listing every unarchived Work Item.
   *
   * @returns The status, the Work Items placed with a rank, and the charter's precedent link.
   */
  const retryAgain = async () => {
    hideRestored = false
    placements.length = 0
    const again = await request(path, 'POST', body, 'copy-cut')
    const charter = await (await request(charterPath, 'GET')).json() as ProjectCharterState
    return {
      status: again.status,
      ranked: placements.filter((placement) => placement.hierarchyRank !== undefined),
      precedentProjectId: charter.charter.precedentProjectId,
    }
  }
  return { status: resumed.status, placements, placementChecks, copyId, precedentProjectId: projectId, charter: finished.charter, retryAgain }
}

/**
 * Expects both of a copy's top-level Work Items ranked, in the order of the past Project's steps.
 *
 * @param copyId - The copy's Project ID, which its Work Item IDs start with.
 * @param placements - Placements the copy wrote.
 */
function expectBothStepsRankedInOrder(copyId: string, placements: readonly { workItemId: string, hierarchyRank?: string }[]) {
  /**
   * Finds the rank a placement gave a Work Item.
   *
   * @param workItemId - The Work Item looked up.
   * @returns Its rank, or undefined when no placement named it or the placement carried no rank.
   */
  const rankOf = (workItemId: string) => placements.find((placement) => placement.workItemId === workItemId)?.hierarchyRank
  const first = rankOf(`${copyId}_wbs_0`)
  const second = rankOf(`${copyId}_wbs_1`)
  expect(first).toEqual(expect.any(String))
  expect(second).toEqual(expect.any(String))
  expect((first ?? '') < (second ?? '')).toBe(true)
}

test('does not finish a precedent copy whose top-level Work Items could not all be ranked, and ranks them on a retry', async () => {
  const retry = await copyPrecedentAfterCutRanks('never')
  expect(retry.status).toBe(201)
  expectBothStepsRankedInOrder(retry.copyId, retry.placements)
  // Every placement names the copy's Project, never the past one.
  expect(retry.placements.map((placement) => placement.assignedProjectId)).toEqual(retry.placements.map(() => retry.copyId))
  // Each placement commits only while the Team is still active, so archiving it midway stops them.
  expect(retry.placementChecks.length).toBeGreaterThan(0)
  for (const checks of retry.placementChecks) {
    expect(checks).toContainEqual(expect.objectContaining({
      ConditionCheck: expect.objectContaining({ Key: { directoryId: 'user#demo@example.com', entryKey: 'TEAM#core-team' } }),
    }))
  }
  expect(retry.charter.precedentProjectId).toBe(retry.precedentProjectId)
})

test('finishes a precedent copy whose only top-level Work Item a member archived, though the WBS is still cut', async () => {
  const retry = await copyPrecedentAfterCutRanks('beforeRetry')
  expect(retry.status).toBe(201)
  expect(retry.placements.map((placement) => placement.workItemId)).not.toContain(`${retry.copyId}_wbs_0`)
  expect(retry.charter.precedentProjectId).toBe(retry.precedentProjectId)
})

test('finishes a precedent copy whose only top-level Work Item a member archived while the retry read the WBS', async () => {
  const retry = await copyPrecedentAfterCutRanks('duringRetry')
  expect(retry.status).toBe(201)
  expect(retry.placements.map((placement) => placement.workItemId)).not.toContain(`${retry.copyId}_wbs_0`)
  expect(retry.charter.precedentProjectId).toBe(retry.precedentProjectId)
})

test('finishes a precedent copy whose only top-level Work Item a member deleted while the retry read the WBS', async () => {
  const retry = await copyPrecedentAfterCutRanks('deletedDuringRetry')
  expect(retry.status).toBe(201)
  expect(retry.placements.map((placement) => placement.workItemId)).not.toContain(`${retry.copyId}_wbs_0`)
  expect(retry.charter.precedentProjectId).toBe(retry.precedentProjectId)
})

test('finishes a precedent copy whose top-level Work Item a member deleted before the retry, without creating it again', async () => {
  const retry = await copyPrecedentAfterCutRanks('deletedBeforeRetry')
  expect(retry.status).toBe(201)
  // The deleted Work Item is neither created again nor placed; the other is ranked.
  expect(retry.placements.map((placement) => placement.workItemId)).not.toContain(`${retry.copyId}_wbs_0`)
  expect(retry.placements).toContainEqual({
    workItemId: `${retry.copyId}_wbs_1`,
    assignedProjectId: retry.copyId,
    hierarchyRank: expect.any(String),
  })
  expect(retry.charter.precedentProjectId).toBe(retry.precedentProjectId)
})

test('does not finish a precedent copy whose top-level Work Item was restored after the WBS read left it out', async () => {
  const retry = await copyPrecedentAfterCutRanks('restoredAfterRead')
  // The other top-level Work Item was in the WBS, but the copy still stops before its charter.
  expect(retry.status).toBe(409)
  expect(retry.charter.precedentProjectId).toBeUndefined()
  // Once the WBS lists both, a retry ranks both and finishes.
  const again = await retry.retryAgain()
  expect(again.status).toBe(201)
  expectBothStepsRankedInOrder(retry.copyId, again.ranked)
  expect(again.precedentProjectId).toBe(retry.precedentProjectId)
})

test('does not finish a precedent copy whose top-level Work Item, read as archived, was restored after the WBS read left it out', async () => {
  const retry = await copyPrecedentAfterCutRanks('archivedThenRestoredAfterRead')
  // Read again, it is unarchived and must be ranked, so the copy stops before its charter.
  expect(retry.status).toBe(409)
  expect(retry.charter.precedentProjectId).toBeUndefined()
  // Once the WBS lists both, a retry ranks both and finishes.
  const again = await retry.retryAgain()
  expect(again.status).toBe(201)
  expectBothStepsRankedInOrder(retry.copyId, again.ranked)
  expect(again.precedentProjectId).toBe(retry.precedentProjectId)
})

test('ranks a precedent copy\'s top-level Work Item restored after the retry read it as archived', async () => {
  const retry = await copyPrecedentAfterCutRanks('restoredBeforeRead')
  expect(retry.status).toBe(201)
  expect(retry.placements).toContainEqual({
    workItemId: `${retry.copyId}_wbs_0`,
    assignedProjectId: retry.copyId,
    hierarchyRank: expect.any(String),
  })
  expect(retry.charter.precedentProjectId).toBe(retry.precedentProjectId)
})

test('fills the charter of a copy whose lifecycle moved before it finished, and returns the finished copy once the Team outgrew its WBS', async () => {
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  let failCreates = true
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
    projectCreateHook: (input) => {
      if (typeof input.idempotencyResourceId === 'string') {
        directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
      }
    },
    detailReadHook: async (issueId) => {
      if (issueId.includes('_wbs_')) throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
    },
    issueCreateHook: () => {
      if (failCreates) throw new ProjectDataError(503, 'WorkItemWriteUnavailable', 'Work Items cannot be written now.')
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const body = {
    name: 'Billing again',
    startDate: '2027-01-04',
    stepWorkItemIds: procedure.steps.map((step) => step.workItemId),
    description: 'Lessons first',
  }
  const path = `/api/teams/core-team/projects/${projectId}/precedent/copies`
  expect((await request(path, 'POST', body, 'copy-moved')).status).toBeGreaterThanOrEqual(500)
  const copyId = directoryProjects[1]?.id ?? ''
  // An administrator moves the unfinished copy's lifecycle without saving its charter.
  const moved = await request(`/api/teams/core-team/projects/${copyId}/lifecycle`, 'POST', {
    expectedRevision: 0,
    state: 'on-hold',
  })
  expect(moved.status).toBe(200)
  failCreates = false
  const resumed = await request(path, 'POST', body, 'copy-moved')
  expect(resumed.status).toBe(201)
  const { workItemCount } = await readPrecedentCopy(resumed)
  expect(workItemCount).toBe(1)
  const charter = await (await request(`/api/teams/core-team/projects/${copyId}/charter`, 'GET')).json() as ProjectCharterState
  // Only the lifecycle moved, so the copy's fields fill the charter nobody saved.
  expect(charter.charter).toMatchObject({ precedentProjectId: projectId, description: 'Lessons first', plannedStartDate: '2027-01-04' })
  // The Team then grew past every WBS limit, and a member moved the copied Work Items out and added
  // a task; the finished copy is still returned for its key, with the Work Items it created.
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const readProjectIssues = teamIssues.getProjectIssues.bind(teamIssues)
  setTestAppDependencies({
    teamIssues: {
      ...teamIssues,
      /**
       * Fails every WBS read as a Team past both the usual and the resume limit would.
       *
       * @returns Never; the read is always refused with 413.
       */
      async getTeamHierarchyEntries() {
        throw new ProjectDataError(413, 'WorkItemListLimitExceeded', 'Too many Work Items to read.')
      },
      /**
       * Lists the copy's Project as if a member moved every copied Work Item to another Project
       * and added two tasks of their own after the copy finished, so the listed count differs
       * from the copy's.
       *
       * @param directoryId - The Workspace whose Project is read.
       * @param readProjectId - The Project whose Work Items are listed.
       * @param readOptions - Options passed through to the fake.
       * @returns Only the added tasks.
       */
      async getProjectIssues(directoryId, readProjectId, readOptions) {
        const listed = await readProjectIssues(directoryId, readProjectId, readOptions)
        const [first] = listed.issues
        return first
          ? { ...listed, issues: [{ ...first, id: 'added-by-member' }, { ...first, id: 'added-by-member-2' }] }
          : listed
      },
    },
  })
  const again = await request(path, 'POST', body, 'copy-moved')
  expect(again.status).toBe(201)
  expect(await again.json()).toMatchObject({ projectId: copyId, workItemCount })
  // Other input with the same key is not a finished copy, so the incomplete read refuses it.
  const other = await request(path, 'POST', { ...body, name: 'Other name' }, 'copy-moved')
  expect(other.status).toBe(409)
  expect(await other.json()).toMatchObject({ code: 'PrecedentProcedureIncomplete' })
})

test('refuses to copy a Project that is not closed', async () => {
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  // Its procedure can still be read; only copying it is refused.
  const [firstStep] = procedure.steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-open')
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'InvalidPrecedentCopy' })
  expect(createdProjects).toEqual([])
})

test('refuses a finished copy again once the past Project was reopened, read consistently', async () => {
  const directoryProjects: { id: string, name: string, tone: 'blue' }[] = [{ id: 'refero', name: 'Refero', tone: 'blue' }]
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    teamProjects: directoryProjects,
    projectCreateHook: (input) => {
      if (typeof input.idempotencyResourceId === 'string') {
        directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
      }
    },
  })
  const { projectId } = await readFakeProject()
  const procedure = await readPrecedentProcedure(projectId)
  const [firstStep] = procedure.steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const path = `/api/teams/core-team/projects/${projectId}/precedent/copies`
  expect((await request(path, 'POST', body, 'copy-reopened')).status).toBe(201)
  // The directory listing still says closed, but the consistent charter read already sees the reopen.
  const projectDirectory = getTestAppDependencies().workspace.projectDirectory
  const readCharter = projectDirectory.getProjectCharter.bind(projectDirectory)
  setTestAppDependencies({
    projectDirectory: {
      ...projectDirectory,
      /**
       * Reads a charter, with the past Project already moved back to active.
       *
       * @param directoryId - The Workspace whose Project is read.
       * @param teamId - The Team that owns the Project.
       * @param readProjectId - The Project whose charter is read.
       * @returns The stored charter state, the past Project's as active.
       */
      async getProjectCharter(directoryId, teamId, readProjectId) {
        const state = await readCharter(directoryId, teamId, readProjectId)
        return readProjectId === projectId ? { ...state, lifecycleState: 'active' } : state
      },
    },
  })
  const again = await request(path, 'POST', body, 'copy-reopened')
  expect(again.status).toBe(400)
  expect(await again.json()).toMatchObject({ code: 'InvalidPrecedentCopy', message: 'Only a closed Project can be copied.' })
})

test('refuses a new precedent copy when the past Project is reopened between its two consistent reads', async () => {
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const { projectId } = await readFakeProject()
  const [firstStep] = (await readPrecedentProcedure(projectId)).steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  // The first consistent read sees the past Project closed; it is reopened before the procedure
  // reads it again, while the directory listing still says closed.
  const projectDirectory = getTestAppDependencies().workspace.projectDirectory
  const readCharter = projectDirectory.getProjectCharter.bind(projectDirectory)
  let pastCharterReads = 0
  setTestAppDependencies({
    projectDirectory: {
      ...projectDirectory,
      /**
       * Reads a charter, with the past Project reopened after its first read.
       *
       * @param directoryId - The Workspace whose Project is read.
       * @param teamId - The Team that owns the Project.
       * @param readProjectId - The Project whose charter is read.
       * @returns The stored charter state, the past Project's as active from the second read on.
       */
      async getProjectCharter(directoryId, teamId, readProjectId) {
        const state = await readCharter(directoryId, teamId, readProjectId)
        if (readProjectId !== projectId) return state
        pastCharterReads += 1
        return pastCharterReads === 1 ? state : { ...state, lifecycleState: 'active' }
      },
    },
  })
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }
  const response = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-reopened-midway')
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'InvalidPrecedentCopy', message: 'Only a closed Project can be copied.' })
  expect(pastCharterReads).toBeGreaterThanOrEqual(2)
  expect(createdProjects).toEqual([])
})

test('refuses a precedent copy from a member who cannot create Projects, or with an unknown step', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'member' })
  const { projectId } = await readFakeProject()
  const body = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: ['missing'] }
  expect((await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-2')).status).toBe(403)
  resetTestApp()
  // The past Project is closed, so the unknown step is what refuses the copy.
  const createdProjects: unknown[] = []
  configureFakeProjectClients(true, {
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    role: 'manager',
    workspaceRole: 'admin',
    projectCreateHook: (input) => {
      createdProjects.push(input)
    },
  })
  const unknown = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', body, 'copy-3')
  expect(unknown.status).toBe(400)
  expect(await unknown.json()).toEqual({
    code: 'InvalidPrecedentCopy',
    message: 'Every chosen step must be a step of the past Project.',
  })
  // A copy of a real step without the Idempotency-Key header is refused for the key alone.
  const [firstStep] = (await readPrecedentProcedure(projectId)).steps
  if (!firstStep) throw new Error('The fake Project has no step.')
  const keyless = await request(`/api/teams/core-team/projects/${projectId}/precedent/copies`, 'POST', {
    ...body,
    stepWorkItemIds: [firstStep.workItemId],
  })
  expect(keyless.status).toBe(400)
  expect(await keyless.json()).toMatchObject({ code: 'IdempotencyKeyRequired' })
  expect(createdProjects).toEqual([])
})

test('answers 401 to an invalid or expired token', async () => {
  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  for (const code of ['NotAuthorizedException', 'CognitoAccessTokenInvalid']) {
    configureFakeAuthenticatedUser({}, () => {
      throw new CognitoServiceError(400, code, 'Invalid token')
    })
    expect((await request('/api/precedents/search', 'POST', { question: 'Refero' })).status).toBe(401)
    expect((await app.request('/api/teams/core-team/projects/refero/precedent', {
      headers: { Authorization: 'Bearer test-token' },
    })).status).toBe(401)
    const copy = { name: 'Again', startDate: '2027-01-04', stepWorkItemIds: ['missing'] }
    expect((await request('/api/teams/core-team/projects/refero/precedent/copies', 'POST', copy, `copy-401-${code}`)).status).toBe(401)
  }
})

/** Environment that turns the test session into an Enterprise session. */
const enterpriseEnvironment = {
  COGNITO_CLIENT_ID: 'mukuroji-main-client',
  COGNITO_ENTERPRISE_IDP_NAME: 'EnterpriseOidc',
  COGNITO_SSO_CLIENT_ID: 'mukuroji-sso-client',
  COGNITO_SSO_REDIRECT_URI: 'https://app.example.com/api/auth/sso/callback',
  COGNITO_HOSTED_UI_DOMAIN: 'https://mukuroji.auth.ap-northeast-1.amazoncognito.com',
  ENTERPRISE_SSO_STATE_SECRET: 'test-sso-state-secret-with-at-least-32-characters',
}

/**
 * Grants the demo user `workspace.read` on the Workspace and the given permissions on `refero`,
 * and optionally on its Team `core-team`.
 *
 * @param projectPermissions - Permissions of the role on `refero`.
 * @param teamPermissions - Permissions of a role on `core-team`; none when left out.
 */
function grantEnterpriseRoles(projectPermissions: EnterprisePermissionId[], teamPermissions: EnterprisePermissionId[] = []) {
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const teamGrant: EnterpriseRoleAssignment = {
    workspaceId,
    assignmentId: 'team-grant',
    principalKind: 'member',
    principalId: 'demo@example.com',
    roleId: 'custom:team-writer',
    scope: { workspaceId, kind: 'team', targetId: 'core-team' },
    source: 'direct',
  }
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (currentWorkspaceId) => ({
    ...await readSnapshot(currentWorkspaceId),
    customRoles: [
      ['custom:workspace-reader', ['workspace.read']] as const,
      ['custom:refero-reader', projectPermissions] as const,
      ['custom:team-writer', teamPermissions] as const,
    ].map(([roleId, permissions]) => ({
      workspaceId,
      roleId,
      name: roleId,
      permissions: [...permissions],
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })),
    roleAssignments: [
      {
        workspaceId,
        assignmentId: 'workspace-grant',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:workspace-reader',
        scope: { workspaceId, kind: 'workspace' },
        source: 'direct',
      },
      {
        workspaceId,
        assignmentId: 'refero-grant',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: 'custom:refero-reader',
        scope: { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' },
        source: 'direct',
      },
      ...(teamPermissions.length === 0 ? [] : [teamGrant]),
    ],
  })
  setTestAppDependencies({ enterpriseIdentity: identity })
}

test('shows an Enterprise reader only the closed Projects granted projects.read', async () => {
  await withTestEnvironment(enterpriseEnvironment, async () => {
    const calls = configureFakeProjectClients(true, {
      workspaceRole: 'member',
      projectAccesses: [],
      teamProjects,
      projectLifecycleStates: { 'core-team/refero': 'closed', 'core-team/refero-next': 'closed' },
    })
    const searchAsEnterprise = async () => {
      const response = await app.request('/api/precedents/search', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ question: 'Refero' }),
      })
      expect(response.status).toBe(200)
      return await response.json() as PrecedentSearchResponse
    }
    grantEnterpriseRoles(['projects.read'])
    calls.issueReads.length = 0
    const withoutWorkItems = await searchAsEnterprise()
    // No Project's Work Items may be read, so the Team's Work Items are not read at all.
    expect(calls.issueReads).toEqual([])
    expect(withoutWorkItems.precedents.map((precedent) => precedent.projectId)).toEqual(['refero'])
    // Without work-items.read the Work Items were not compared, which is not the same as none.
    expect(withoutWorkItems.precedents[0]?.records.workItemCount).toBeUndefined()
    expect(withoutWorkItems.incomplete).toBeUndefined()
    // Project-scoped grants are enumerated for the search, so the Project's Work Items are read too.
    grantEnterpriseRoles(['projects.read', 'work-items.read'])
    const withWorkItems = await searchAsEnterprise()
    expect(withWorkItems.incomplete).toBeUndefined()
    expect(withWorkItems.precedents[0]?.records.workItemCount).toBeGreaterThan(0)
    grantEnterpriseRoles(['work-items.read'])
    expect((await searchAsEnterprise()).precedents).toEqual([])
  })
})

test('opens a past Project procedure for an Enterprise reader only with projects.read at the Project', async () => {
  await withTestEnvironment(enterpriseEnvironment, async () => {
    configureFakeProjectClients(true, {
      workspaceRole: 'member',
      projectAccesses: [],
      teamProjects,
      projectLifecycleStates: { 'core-team/refero': 'closed' },
    })
    /** Opens the procedure as the Enterprise caller and returns the HTTP status. */
    const openAsEnterprise = async () => (await app.request('/api/teams/core-team/projects/refero/precedent', {
      headers: { Authorization: `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}` },
    })).status
    grantEnterpriseRoles(['teams.read', 'work-items.read'])
    expect(await openAsEnterprise()).toBe(403)
    grantEnterpriseRoles(['projects.read'])
    expect(await openAsEnterprise()).toBe(200)
  })
})

test('refuses an Enterprise copy without projects.write at the Team the new Project joins', async () => {
  await withTestEnvironment(enterpriseEnvironment, async () => {
    configureFakeProjectClients(true, {
      workspaceRole: 'admin',
      projectAccesses: [],
      teamProjects,
      projectLifecycleStates: { 'core-team/refero': 'closed' },
    })
    // Both permissions are granted at the past Project only, not at its Team.
    grantEnterpriseRoles(['projects.read', 'projects.write'])
    const response = await app.request('/api/teams/core-team/projects/refero/precedent/copies', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'copy-enterprise',
      },
      body: JSON.stringify({ name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [] }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'WorkspacePermissionDenied' })
  })
})

test('fences the new Project of an Enterprise copy with the caller\'s Enterprise authorization', async () => {
  await withTestEnvironment({ ...enterpriseEnvironment, ENTERPRISE_IDENTITY_TABLE_NAME: 'enterprise-identity' }, async () => {
    const projectCreateItems: unknown[][] = []
    // The fake directory reads this list on every call, so the new Project accepts its Work Items.
    const directoryProjects = [...teamProjects]
    configureFakeProjectClients(true, {
      workspaceRole: 'admin',
      projectAccesses: [],
      teamProjects: directoryProjects,
      projectLifecycleStates: { 'core-team/refero': 'closed' },
      async projectCreateHook(input, completionTransactItems) {
        projectCreateItems.push([...completionTransactItems])
        if (typeof input.idempotencyResourceId === 'string') {
          directoryProjects.push({ id: input.idempotencyResourceId, name: String(input.name), tone: 'blue' })
        }
      },
    })
    grantEnterpriseRoles(['projects.read', 'work-items.read'], ['projects.write'])
    const headers = {
      Authorization: `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}`,
      'Content-Type': 'application/json',
    }
    const opened = await app.request('/api/teams/core-team/projects/refero/precedent', { headers })
    const [firstStep] = (await opened.json() as ProjectPrecedentResponse).steps
    if (!firstStep) throw new Error('The fake Project has no step.')
    const response = await app.request('/api/teams/core-team/projects/refero/precedent/copies', {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'copy-enterprise-fence' },
      body: JSON.stringify({ name: 'Again', startDate: '2027-01-04', stepWorkItemIds: [firstStep.workItemId] }),
    })
    expect(response.status).toBe(201)
    // A grant revoked after the route was authorized fails the Project creation transaction itself.
    expect(projectCreateItems).toHaveLength(1)
    expect(projectCreateItems[0]).toContainEqual(expect.objectContaining({
      ConditionCheck: expect.objectContaining({
        TableName: 'enterprise-identity',
        Key: { scopeKey: 'WORKSPACE#user#demo@example.com', recordKey: 'CONTROL' },
      }),
    }))
  })
})

test('shows a past Project status updates to an Enterprise reader only with planning.read at the Project', async () => {
  await withTestEnvironment(enterpriseEnvironment, async () => {
    configureFakeProjectClients(true, {
      workspaceRole: 'member',
      projectAccesses: [],
      teamProjects,
      projectLifecycleStates: { 'core-team/refero': 'closed' },
    })
    const planning = new InMemoryPlanningClient(() => new Date('2026-08-07T00:00:00.000Z'))
    const target = { type: 'project' as const, teamId: 'core-team', projectId: 'refero' }
    await planning.configureUpdateCadence('user#demo@example.com', { target, expectedRevision: 0, cadence: {
      updateOwnerMemberKey: 'demo@example.com', cadence: { unit: 'week', count: 1 }, timeZone: 'UTC', nextDueAt: '2026-08-10T00:00:00.000Z', reminderHoursBefore: 24,
    } }, { workItems: [] })
    await planning.publishUpdate('user#demo@example.com', {
      target, expectedRevision: 1, id: 'report', health: 'on-track', risk: 'none', summary: 'Weekly report',
      riskSummary: '', decisionSummary: '', helpNeeded: '', nextAction: '', evidence: [],
    }, 'demo@example.com', { workItems: [] })
    /** Reads the procedure as the Enterprise caller and returns the summaries of its status updates. */
    const readUpdates = async () => {
      setTestAppDependencies({ planning })
      const response = await app.request('/api/teams/core-team/projects/refero/precedent', {
        headers: { Authorization: `Bearer ${createAccessToken([], { client_id: 'mukuroji-main-client', token_use: 'access' })}` },
      })
      expect(response.status).toBe(200)
      const procedure = await response.json() as ProjectPrecedentResponse
      return [...procedure.steps.flatMap((step) => step.updates), ...procedure.unplaced.updates].map((update) => update.summary)
    }
    grantEnterpriseRoles(['projects.read', 'work-items.read'])
    expect(await readUpdates()).toEqual([])
    grantEnterpriseRoles(['projects.read', 'work-items.read', 'planning.read'])
    expect(await readUpdates()).toEqual(['Weekly report'])
  })
})

test('reads the caller Project ACLs once for a search over several closed Projects', async () => {
  const projects = Array.from({ length: 4 }, (_, index) => ({ id: `closed-${index}`, name: `Closed ${index}`, tone: 'blue' as const }))
  const calls = configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects: projects,
    projectAccesses: projects.map((project) => ({ projectId: project.id, role: 'viewer' as const })),
    projectLifecycleStates: Object.fromEntries(projects.map((project) => [`core-team/${project.id}`, 'closed' as const])),
  })
  calls.accessChecks.length = 0
  const result = await search('Closed')
  expect(result.precedents).toHaveLength(projects.length)
  // Once for the charter checks and once for the Team's Work Item read, not once per Project.
  expect(calls.accessChecks.filter((check) => check.projectId === '*')).toHaveLength(2)
})

test('leaves out a Project reopened after the directory listing was read', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    workspaceRole: 'member',
    teamProjects,
    projectLifecycleStates: { 'core-team/refero': 'closed' },
    chartersReadLifecycleStates: { 'core-team/refero': 'active' },
  })
  expect((await search('Refero')).precedents).toEqual([])
})

test('keeps words shaped like Work Item keys as search terms', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects: [{ id: 'iso-audit', name: 'ISO-27001 audit', tone: 'blue' as const }],
    projectAccesses: [{ projectId: 'iso-audit', role: 'viewer' }],
    projectLifecycleStates: { 'core-team/iso-audit': 'closed' },
  })
  const result = await search('ISO-27001')
  expect(result.terms).toEqual(['27001', 'iso'])
  expect(result.precedents.map((precedent) => precedent.projectId)).toEqual(['iso-audit'])
})
