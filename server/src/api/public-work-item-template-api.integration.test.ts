import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  AUTOMATION_SCHEMA_VERSION,
  createDefaultUnscheduledWorkItemSchedule,
  type AutomationTemplate,
  type CreatePublicWorkItemRequest,
} from '@mukuroji/contracts'
import { createApiTestHarness } from './test-support/api-test-harness'
import { createCanonicalPublicWorkItemService } from './api-router'
import {
  createWorkspaceSearchDocument,
  DynamoDbWorkspaceSearchClient,
} from '../modules/workspace-search/workspace-search'
import type { AuthenticatedDeveloperCredential } from '../modules/developer-platform/application/ports'

const {
  configureFakeProjectClients,
  getTestAppDependencies,
  resetTestApp,
  runWithTestAppDependencies,
  setTestAppDependencies,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

const credential: AuthenticatedDeveloperCredential = {
  kind: 'api-key',
  workspaceId: 'user#demo@example.com',
  credentialId: 'agent-key',
  subjectUserId: 'demo@example.com',
  scopes: ['work-items:read', 'work-items:write'],
}

/**
 * Builds a Work Item template version.
 *
 * @param overrides - Template fields replacing the defaults.
 * @param payload - Payload fields replacing the defaults.
 * @returns The template.
 */
function workItemTemplate(
  overrides: Partial<Omit<AutomationTemplate, 'kind' | 'payload'>> = {},
  payload: Record<string, unknown> = {},
): AutomationTemplate {
  return {
    schemaVersion: AUTOMATION_SCHEMA_VERSION,
    id: 'release-check',
    workspaceId: credential.workspaceId,
    name: 'Release check',
    enabled: true,
    version: 3,
    revision: 3,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
    kind: 'work-item',
    payload: {
      title: 'Release check',
      description: 'Check the release.',
      priority: 'high',
      acceptanceCriteria: ['Tests pass', 'Docs updated'],
      assigneeUserId: 'someone-else@example.com',
      schedule: createDefaultUnscheduledWorkItemSchedule(),
      ...payload,
    },
  }
}

/**
 * Serves the given templates from the Automation template store and records created Work Items.
 *
 * @param templates - Templates the Workspace holds.
 * @param workspaceRole - Workspace role of the credential's user.
 * @returns Create inputs sent to storage.
 */
function configureTemplates(
  templates: AutomationTemplate[],
  workspaceRole: 'member' | 'guest' = 'member',
): Record<string, unknown>[] {
  const creates: Record<string, unknown>[] = []
  configureFakeProjectClients(true, {
    directoryId: credential.workspaceId,
    role: 'member',
    workspaceRole,
    issueCreateHook(input) {
      creates.push({ ...input })
    },
  })
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const stored = new Map<string, Awaited<ReturnType<typeof teamIssues.createTeamIssue>>>()
  setTestAppDependencies({
    // Like the storage adapter, a deterministic Work Item ID is created once and then returned again.
    teamIssues: {
      ...teamIssues,
      async getTeamIssueDetail(workspaceId, teamId, issueId, readOptions) {
        if (issueId.startsWith('api-') && !stored.has(issueId)) {
          throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
        }
        return await teamIssues.getTeamIssueDetail(workspaceId, teamId, issueId, readOptions)
      },
      async createTeamIssue(workspaceId, teamId, input, actorUserId, auditContext) {
        const issueId = input.idempotentIssueId
        const existing = issueId === undefined ? undefined : stored.get(issueId)
        if (existing) {
          creates.push({ ...input })
          return existing
        }
        const response = await teamIssues.createTeamIssue(workspaceId, teamId, input, actorUserId, auditContext)
        const created = issueId === undefined ? response : { ...response, issue: { ...response.issue, id: issueId } }
        if (issueId !== undefined) stored.set(issueId, created)
        return created
      },
    },
    ruleTemplates: new Proxy(getTestAppDependencies().automation.ruleTemplates, {
      get(target, property, receiver) {
        if (property === 'listTemplates') return async () => templates
        if (property === 'getTemplate') {
          return async (_workspaceId: string, templateId: string) =>
            templates.find((template) => template.id === templateId)
        }
        return Reflect.get(target, property, receiver)
      },
    }),
  })
  return creates
}

/** Workspace Search client that records the entity of each projected document. */
class RecordingWorkspaceSearchClient extends DynamoDbWorkspaceSearchClient {
  /** Entity IDs of the documents projected so far. */
  private readonly projected: string[]

  /**
   * Creates a client that never touches a table.
   *
   * @param projected - List that receives each projected document's entity ID.
   */
  constructor(projected: string[]) {
    super('recording-workspace-search', undefined, undefined, false)
    this.projected = projected
  }

  /**
   * Records the projected document instead of writing it.
   *
   * @param input - Document to project.
   * @returns The document as it would be stored.
   */
  override async upsertDocument(input: Parameters<DynamoDbWorkspaceSearchClient['upsertDocument']>[0]) {
    const document = createWorkspaceSearchDocument(input)
    this.projected.push(document.entityId)
    return document
  }

  /**
   * Records the deleted document instead of deleting it.
   *
   * @param _workspaceId - Workspace of the document.
   * @param _entityType - Entity type of the document.
   * @param entityId - Entity ID of the document.
   * @returns Always true.
   */
  override async deleteDocument(
    _workspaceId: string,
    _entityType: Parameters<DynamoDbWorkspaceSearchClient['deleteDocument']>[1],
    entityId: string,
  ) {
    this.projected.push(`deleted:${entityId}`)
    return true
  }
}

/**
 * Creates a Work Item through the Public API service.
 *
 * @param fields - Body fields beyond the Team, title, and assignee.
 * @param key - Idempotency key.
 * @returns The created Work Item.
 */
async function createWorkItem(fields: Partial<CreatePublicWorkItemRequest>, key: string) {
  const workItems = createCanonicalPublicWorkItemService()
  return await runWithTestAppDependencies(() => workItems.create(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com', ...fields },
    { requestId: key, idempotencyKey: key },
  ))
}

test('fills a created Work Item from its template while the body wins', async () => {
  const creates = configureTemplates([workItemTemplate()])

  await createWorkItem({ templateId: 'release-check' }, 'template-defaults')
  await createWorkItem({ templateId: 'release-check', priority: 'low', description: 'Own text' }, 'template-body-wins')

  expect(creates).toHaveLength(2)
  expect(creates[0]).toMatchObject({
    title: 'Ship 1.2',
    assigneeUserId: 'demo@example.com',
    description: 'Check the release.',
    priority: 'high',
    acceptanceCriteria: [
      { id: expect.stringMatching(/^[0-9a-f]{32}$/u), text: 'Tests pass', satisfied: false },
      { id: expect.stringMatching(/^[0-9a-f]{32}$/u), text: 'Docs updated', satisfied: false },
    ],
  })
  expect(creates[0]).not.toHaveProperty('templateId')
  expect(creates[1]).toMatchObject({ description: 'Own text', priority: 'low' })
})

test('rejects a disabled, other-Team, or non-Work-Item template before writing', async () => {
  const creates = configureTemplates([
    workItemTemplate({ id: 'disabled', enabled: false }),
    workItemTemplate({ id: 'other-team' }, { teamId: 'other-team' }),
    workItemTemplate({ id: 'owned-by-other', ownerTeamId: 'other-team' }),
  ])

  for (const templateId of ['disabled', 'other-team', 'owned-by-other', 'missing']) {
    await expect(createWorkItem({ templateId }, `template-${templateId}`)).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    })
  }
  expect(creates).toEqual([])
})

test('lists the enabled Work Item templates of a Team', async () => {
  configureTemplates([
    workItemTemplate({ id: 'z-check', name: 'Z check' }),
    workItemTemplate({ id: 'a-check', name: 'A check' }, { acceptanceCriteria: undefined }),
    workItemTemplate({ id: 'disabled', enabled: false }),
    workItemTemplate({ id: 'other-team' }, { teamId: 'other-team' }),
    workItemTemplate({ id: 'owned-by-other', ownerTeamId: 'other-team' }),
  ])

  const catalog = await runWithTestAppDependencies(() =>
    createCanonicalPublicWorkItemService().listWorkItemTemplates(credential, 'core-team'))

  expect(catalog.teamId).toBe('core-team')
  expect(catalog.templates).toEqual([
    { id: 'a-check', version: 3, name: 'A check', title: 'Release check', description: 'Check the release.', priority: 'high', acceptanceCriteria: [] },
    { id: 'z-check', version: 3, name: 'Z check', title: 'Release check', description: 'Check the release.', priority: 'high', acceptanceCriteria: ['Tests pass', 'Docs updated'] },
  ])
  expect(JSON.stringify(catalog.templates)).not.toContain('someone-else')
})

test('keeps templates from guests, who cannot read Workspace business data', async () => {
  const creates = configureTemplates([workItemTemplate()], 'guest')

  const catalog = await runWithTestAppDependencies(() =>
    createCanonicalPublicWorkItemService().listWorkItemTemplates(credential, 'core-team'))
  expect(catalog.templates).toEqual([])
  await expect(createWorkItem({ templateId: 'release-check' }, 'template-guest')).rejects.toMatchObject({ status: 403 })
  expect(creates).toEqual([])
})

test('authorizes a replay from the request as sent, even after its template is gone', async () => {
  configureTemplates([])

  await expect(runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com', templateId: 'release-check' },
  ))).resolves.toBeUndefined()
})

test('restores the search document of the Work Item a stored receipt replay returns', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay')
  const projected: string[] = []
  setTestAppDependencies({ workspaceSearch: new RecordingWorkspaceSearchClient(projected) })

  await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
    { id: created.id, teamId: 'core-team' },
  ))

  expect(projected).toEqual([`team/core-team/issue/${created.id}`])
})

test('reads the replayed Work Item strongly right after it is created', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay-consistent')
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const readOptions: unknown[] = []
  const projected: string[] = []
  setTestAppDependencies({
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
    teamIssues: {
      ...teamIssues,
      async getTeamIssueDetail(workspaceId, teamId, issueId, options) {
        readOptions.push(options)
        return await teamIssues.getTeamIssueDetail(workspaceId, teamId, issueId, options)
      },
    },
  })

  await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
    { id: created.id, teamId: 'core-team' },
  ))

  expect(readOptions).toContainEqual(expect.objectContaining({ consistentIssueRead: true }))
  expect(projected).toEqual([`team/core-team/issue/${created.id}`])
})

test('removes the search document when a stored receipt replay returns an archived Work Item', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay-archived')
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const projected: string[] = []
  setTestAppDependencies({
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
    teamIssues: {
      ...teamIssues,
      async getTeamIssueDetail(workspaceId, teamId, issueId, options) {
        const detail = await teamIssues.getTeamIssueDetail(workspaceId, teamId, issueId, options)
        return { ...detail, issue: { ...detail.issue, archivedAt: '2026-12-07T00:00:00.000Z' } }
      },
    },
  })

  await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
    { id: created.id, teamId: 'core-team' },
  ))

  expect(projected).toEqual([`deleted:team/core-team/issue/${created.id}`])
})

test('keeps a restored search document when the archived replay repair cannot read again', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay-restored')
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const entityId = `team/core-team/issue/${created.id}`
  const projected: string[] = []
  const deleteFences: (number | undefined)[] = []
  const archived = await teamIssues.getTeamIssueDetail(credential.workspaceId, 'core-team', created.id, { includeEvents: false })
  // A restore already projected the document from a newer revision than the archive the repair reads.
  const storedRevision = archived.issue.revision + 1
  let reads = 0
  setTestAppDependencies({
    /** A search store that keeps the newer restore's revision and refuses an older fenced delete. */
    workspaceSearch: new (class extends RecordingWorkspaceSearchClient {
      /**
       * Refuses a delete fenced below the stored revision, like the table's condition.
       *
       * @param workspaceId - Workspace of the document.
       * @param entityType - Entity type of the document.
       * @param id - Entity ID of the document.
       * @param options - Write options with the fencing revision.
       * @returns Whether the document was deleted.
       */
      override async deleteDocument(
        workspaceId: string,
        entityType: Parameters<DynamoDbWorkspaceSearchClient['deleteDocument']>[1],
        id: string,
        options?: Parameters<DynamoDbWorkspaceSearchClient['deleteDocument']>[3],
      ) {
        deleteFences.push(options?.sourceRevision)
        if (options?.sourceRevision !== undefined && options.sourceRevision < storedRevision) return false
        return await super.deleteDocument(workspaceId, entityType, id)
      }
    })(projected),
    teamIssues: {
      ...teamIssues,
      async getTeamIssueDetail() {
        reads += 1
        if (reads > 1) throw new Error('ProvisionedThroughputExceededException')
        return { ...archived, issue: { ...archived.issue, archivedAt: '2026-12-07T00:00:00.000Z' } }
      },
    },
  })

  await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
    { id: created.id, teamId: 'core-team' },
  ))

  // The delete names the archived revision, so the restored document stays.
  expect(deleteFences).toEqual([archived.issue.revision])
  expect(projected).not.toContain(`deleted:${entityId}`)
})

test('removes the search document again when the replayed Work Item is deleted during the repair', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay-deleted')
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const entityId = `team/core-team/issue/${created.id}`
  const projected: string[] = []
  let reads = 0
  setTestAppDependencies({
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
    teamIssues: {
      ...teamIssues,
      async getTeamIssueDetail(workspaceId, teamId, issueId, options) {
        reads += 1
        // The deletion lands after the repair read the Work Item and before it read it again.
        if (reads > 1) throw Object.assign(new Error('Not found'), { status: 404, code: 'TeamIssueNotFound' })
        return await teamIssues.getTeamIssueDetail(workspaceId, teamId, issueId, options)
      },
    },
  })

  await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
    { id: created.id, teamId: 'core-team' },
  ))

  // The document written back from the earlier read is removed again.
  expect(projected).toEqual([entityId, `deleted:${entityId}`])
})

test('projects the newer state when the replayed Work Item is archived during the repair', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay-race')
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const projected: string[] = []
  let reads = 0
  setTestAppDependencies({
    workspaceSearch: new RecordingWorkspaceSearchClient(projected),
    teamIssues: {
      ...teamIssues,
      async getTeamIssueDetail(workspaceId, teamId, issueId, options) {
        reads += 1
        const detail = await teamIssues.getTeamIssueDetail(workspaceId, teamId, issueId, options)
        // The archive lands after the first read, so every later read sees it.
        return reads === 1
          ? detail
          : {
              ...detail,
              issue: { ...detail.issue, revision: detail.issue.revision + 1, archivedAt: '2026-12-08T00:00:00.000Z' },
            }
      },
    },
  })

  await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
    { id: created.id, teamId: 'core-team' },
  ))

  expect(projected).toEqual([
    `team/core-team/issue/${created.id}`,
    `deleted:team/core-team/issue/${created.id}`,
  ])
  expect(reads).toBe(3)
})

test('projects the relations again when one is added during the repair', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay-relation-race')
  const projectedRelationIds: (string[] | undefined)[] = []
  setTestAppDependencies({
    /** A search store that records the relations each projected document carries. */
    workspaceSearch: new (class extends RecordingWorkspaceSearchClient {
      /**
       * Records the relation IDs of each projected document.
       *
       * @param input - Document to project.
       * @returns The document as it would be stored.
       */
      override async upsertDocument(input: Parameters<DynamoDbWorkspaceSearchClient['upsertDocument']>[0]) {
        const document = await super.upsertDocument(input)
        projectedRelationIds.push(document.relationIds)
        return document
      }
    })([]),
  })
  const configurations = getTestAppDependencies().workItems.workItemConfigurations
  const listRelations = configurations.listRelations.bind(configurations)
  let relationReads = 0
  // A relation is added right after the repair read the relations for its first write; it does not
  // advance the Work Item revision.
  spyOn(configurations, 'listRelations').mockImplementation(async (workspaceId, teamId, workItemId, options) => {
    relationReads += 1
    const response = await listRelations(workspaceId, teamId, workItemId, options)
    return relationReads === 1
      ? response
      : {
          ...response,
          relations: [...response.relations, { sourceWorkItemId: workItemId, type: 'blocks', targetWorkItemId: 'WI-900' }],
        }
  })

  await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
    credential,
    { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
    { id: created.id, teamId: 'core-team' },
  ))

  expect(projectedRelationIds.at(-1)).toEqual(['blocks:WI-900'])
  expect(projectedRelationIds).toHaveLength(2)
})

test('logs a failed replay repair write with the request ID and no error message', async () => {
  configureTemplates([])
  const created = await createWorkItem({}, 'receipt-replay-failure')
  const failing = new RecordingWorkspaceSearchClient([])
  failing.upsertDocument = async () => {
    throw Object.assign(new Error('stored title: Ship 1.2'), { name: 'ProvisionedThroughputExceededException' })
  }
  setTestAppDependencies({ workspaceSearch: failing })
  const errors = spyOn(console, 'error').mockImplementation(() => {})

  try {
    await runWithTestAppDependencies(() => createCanonicalPublicWorkItemService().authorizeCreate(
      credential,
      { teamId: 'core-team', title: 'Ship 1.2', assigneeUserId: 'demo@example.com' },
      { id: created.id, teamId: 'core-team' },
      'request-1',
    ))

    expect(errors.mock.calls).toEqual([[
      'Workspace search projection failed after Public Work Item creation replay.',
      { correlationId: 'request-1', errorName: 'ProvisionedThroughputExceededException' },
    ]])
  } finally {
    errors.mockRestore()
  }
})

test('returns an already-created Work Item on retry after its template is disabled', async () => {
  const templates = [workItemTemplate()]
  const creates = configureTemplates(templates)

  const first = await createWorkItem({ templateId: 'release-check' }, 'template-retry')
  templates[0] = workItemTemplate({ enabled: false })
  const retry = await createWorkItem({ templateId: 'release-check' }, 'template-retry')

  expect(retry.id).toBe(first.id)
  expect(retry.acceptanceCriteria).toEqual(first.acceptanceCriteria)
  expect(creates).toHaveLength(2)
  expect(creates[1]?.idempotentRequestDigest).toBe(creates[0]?.idempotentRequestDigest)
  await expect(createWorkItem({ templateId: 'release-check' }, 'template-retry-new')).rejects.toMatchObject({
    status: 404,
    code: 'not_found',
  })
})
