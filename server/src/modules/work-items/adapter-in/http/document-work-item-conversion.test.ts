import { afterEach, expect, test } from 'bun:test'
import {
  createDefaultDueDateWorkItemSchedule,
  type DocumentDetail,
  type DocumentWorkItemSource,
} from '@mukuroji/contracts'
import { createApiTestHarness } from '../../../../api/test-support/api-test-harness'
import { ProjectDataError } from '../../../directory/project-data-error'
import { DocumentError } from '../../../documents/errors'
import type { PrepareDocumentWorkItemConversionRequest } from '../../../documents'
import type { CreateTeamIssueRequestBody } from '../../adapter-out/dynamodb/work-item-client'

const {
  app,
  configureFakeProjectClients,
  createDocumentFake,
  getTestAppDependencies,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

const source: DocumentWorkItemSource = {
  kind: 'checklist-item',
  documentId: 'minutes',
  blockId: 'actions',
  itemId: 'item-1',
}

const minutes: DocumentDetail = {
  schemaVersion: 1,
  id: 'minutes',
  kind: 'page',
  scope: { type: 'workspace' },
  title: 'Minutes',
  position: 'a0',
  revision: 3,
  permission: { mode: 'inherit', memberGrants: [] },
  relations: [],
  favorite: false,
  capabilities: {
    canView: true,
    canEdit: true,
    canComment: true,
    canShare: false,
    canManagePermissions: false,
    canArchive: false,
    canRestore: false,
    canExport: true,
  },
  createdByUserId: 'demo@example.com',
  updatedByUserId: 'demo@example.com',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  blocks: [],
}

const reservationPut = {
  Put: { TableName: 'DocumentsTable', Item: { recordKey: 'DOCUMENT_WORK_ITEM#minutes#item:actions:item-1' } },
}

/** Fake condition check that the new Work Item ID was never deleted. */
const deletedWorkItemGuard = {
  ConditionCheck: {
    TableName: 'DocumentsTable',
    Key: { recordKey: 'BACKLINK_TARGET_FENCE#work-item#new' },
    ConditionExpression: 'attribute_not_exists(deletedAt)',
  },
}

/**
 * Sends a Web create for the checklist item.
 *
 * @param headers - Extra request headers.
 * @param documentSource - Element the Work Item is made from.
 * @returns The response.
 */
function create(
  headers: Record<string, string> = { 'Idempotency-Key': 'item-1-key' },
  documentSource: unknown = source,
) {
  return app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      assigneeUserId: 'sato@example.com',
      priority: 'medium',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
      title: 'Send the minutes',
      workflowStatusId: 'todo',
      documentSource,
    }),
  })
}

test('reserves the element in the same transaction as the Work Item it creates', async () => {
  const sends: CreateTeamIssueRequestBody[] = []
  const reservations: PrepareDocumentWorkItemConversionRequest[] = []
  configureFakeProjectClients(true, {
    issueCreateHook(input) {
      sends.push({ ...input })
    },
  })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        return undefined
      },
      async prepareWorkItemConversionTransactWrite(request) {
        reservations.push(request)
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(201)
  expect(reservations).toHaveLength(1)
  expect(reservations[0]).toMatchObject({ source, teamId: 'core-team', workItemId: sends[0]?.idempotentIssueId })
  expect(reservations[0]).not.toHaveProperty('replacing')
  expect(sends[0]?.documentConversionTransactItems).toEqual([reservationPut])
  // The member's generations behind the Document access are fenced by the Work Item create.
  expect(sends[0]?.authorizationSnapshot).toMatchObject({ memberKey: expect.any(String), planningRevision: expect.any(Number) })
})

test('gives one Idempotency-Key used for two elements two creates', async () => {
  const sends: CreateTeamIssueRequestBody[] = []
  const auditKeys: (string | undefined)[] = []
  configureFakeProjectClients(true, {
    issueCreateHook(input, auditContext) {
      sends.push({ ...input })
      auditKeys.push(auditContext?.idempotencyKeyHash)
    },
  })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        return undefined
      },
      async prepareWorkItemConversionTransactWrite() {
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  await create()
  await create(undefined, { ...source, itemId: 'item-2' })

  expect(sends).toHaveLength(2)
  expect(sends[0]?.idempotentIssueId).not.toBe(sends[1]?.idempotentIssueId)
  // The audit event ID comes from the audit idempotency key hash, so it is scoped to the element too.
  expect(auditKeys[0]).toBeDefined()
  expect(auditKeys[0]).not.toBe(auditKeys[1])
})

test('returns the Work Item another member already made from the element without creating one', async () => {
  const calls = configureFakeProjectClients(true)
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion(_workspaceId, requested) {
        expect(requested).toEqual(source)
        return { teamId: 'core-team', workItemId: 'web-first' }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({ issue: { id: 'web-first', teamId: 'core-team' } })
  expect(calls.issueCreates).toEqual([])
})

test('reports an authorization change while the editor check reads access as a conflict', async () => {
  const calls = configureFakeProjectClients(true)
  const { planning } = getTestAppDependencies().workItems
  let reservationLookedUp = false
  let bump = 0
  setTestAppDependencies({
    planning: {
      ...planning,
      // After the reservation lookup, Planning keeps changing while access is read.
      async getAuthorizationRevision(...args: Parameters<typeof planning.getAuthorizationRevision>) {
        if (reservationLookedUp) bump += 1
        return (await planning.getAuthorizationRevision(...args)) + bump
      },
    },
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        reservationLookedUp = true
        return { teamId: 'core-team', workItemId: 'web-first' }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'DocumentAuthorizationChanged' })
  expect(calls.issueCreates).toEqual([])
})

test('refuses to hand back a Work Item the Document would not accept as the element\'s link', async () => {
  // The reservation names a Work Item the creator can read, but the Documents relation check,
  // which the caller's link must pass next, refuses it. Here the ID is not a linkable target.
  const calls = configureFakeProjectClients(true)
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        return { teamId: 'core-team', workItemId: 'web/first' }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'InvalidDocumentRelationTarget' })
  expect(calls.issueCreates).toEqual([])
})

test('does not reserve the element for a Work Item the creator can no longer create in its Team', async () => {
  const calls = configureFakeProjectClients(true)
  const directory = getTestAppDependencies().workspace.projectDirectory
  let reservationLookedUp = false
  const reservations: unknown[] = []
  setTestAppDependencies({
    projectDirectory: {
      ...directory,
      // Once the create is first authorized, the creator loses the Team. The reservation step
      // checks the create permission again from the generation it fences, before the Documents
      // relation check.
      async getProjectDirectory(...args: Parameters<typeof directory.getProjectDirectory>) {
        const read = await directory.getProjectDirectory(...args)
        return reservationLookedUp
          ? { ...read, teams: read.teams.filter((team) => team.id !== 'core-team') }
          : read
      },
    },
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        reservationLookedUp = true
        return undefined
      },
      async prepareWorkItemConversionTransactWrite(request) {
        reservations.push(request)
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(404)
  expect(await response.json()).toMatchObject({ message: 'Team was not found.' })
  expect(reservations).toEqual([])
  expect(calls.issueCreates).toEqual([])
})

test('reports a Planning change between the target check and the reservation instead of fencing past it', async () => {
  const calls = configureFakeProjectClients(true)
  const { projectDirectory: directory } = getTestAppDependencies().workspace
  const { planning } = getTestAppDependencies().workItems
  let reservationLookedUp = false
  let targetChecked = false
  const reservations: unknown[] = []
  setTestAppDependencies({
    projectDirectory: {
      ...directory,
      async getProjectDirectory(...args: Parameters<typeof directory.getProjectDirectory>) {
        // The first directory read after the reservation lookup is the Document target check.
        if (reservationLookedUp) targetChecked = true
        return directory.getProjectDirectory(...args)
      },
    },
    planning: {
      ...planning,
      // A role change lands right after the target check.
      async getAuthorizationRevision(...args: Parameters<typeof planning.getAuthorizationRevision>) {
        return (await planning.getAuthorizationRevision(...args)) + (targetChecked ? 1 : 0)
      },
    },
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        reservationLookedUp = true
        return undefined
      },
      async prepareWorkItemConversionTransactWrite(request) {
        reservations.push(request)
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'DocumentAuthorizationChanged' })
  expect(reservations).toEqual([])
  expect(calls.issueCreates).toEqual([])
})

test('does not replay a member\'s own conversion the Document could no longer link', async () => {
  let replayRead = false
  const calls = configureFakeProjectClients(true, {
    idempotentCreateReplay: ({ issueId }) => {
      replayRead = true
      return {
        issue: {
          schemaVersion: 2,
          revision: 1,
          id: issueId,
          teamId: 'core-team',
          title: 'Send the minutes',
          assigneeUserId: 'sato@example.com',
          workflowSchemaVersion: 1,
          workflowStatusId: 'todo',
          statusCategory: 'unstarted',
          customFieldValues: {},
          relationIds: [],
          schedule: createDefaultDueDateWorkItemSchedule('2026-06-20'),
          priority: 'medium',
          dueDate: '2026-06-20',
          creatorMemberKey: 'demo@example.com',
          source: 'dynamodb',
          createdAt: '2026-06-08T00:00:00.000Z',
          updatedAt: '2026-06-08T00:00:00.000Z',
        },
      }
    },
  })
  const directory = getTestAppDependencies().workspace.projectDirectory
  const { planning } = getTestAppDependencies().workItems
  let linkChecking = false
  setTestAppDependencies({
    planning: {
      ...planning,
      // The Documents principal reads the Planning revision once the read check has passed.
      async getAuthorizationRevision(...args: Parameters<typeof planning.getAuthorizationRevision>) {
        if (replayRead) linkChecking = true
        return planning.getAuthorizationRevision(...args)
      },
    },
    projectDirectory: {
      ...directory,
      async getProjectDirectory(...args: Parameters<typeof directory.getProjectDirectory>) {
        const read = await directory.getProjectDirectory(...args)
        return linkChecking
          ? { ...read, teams: read.teams.filter((team) => team.id !== 'core-team') }
          : read
      },
    },
    documents: createDocumentFake({
      async get() {
        return minutes
      },
    }),
  })

  const response = await create()

  expect(replayRead).toBe(true)
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'InvalidDocumentRelationTarget' })
  expect(calls.issueCreates).toEqual([])
})

test('does not tell a member who cannot edit the Document which Work Item its element became', async () => {
  const calls = configureFakeProjectClients(true)
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return { ...minutes, capabilities: { ...minutes.capabilities, canEdit: false } }
      },
      async findWorkItemConversion() {
        return { teamId: 'core-team', workItemId: 'web-first' }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code: 'DocumentEditDenied' })
  expect(calls.issueCreates).toEqual([])
})

test('does not replay a member\'s own conversion once they can no longer edit the Document', async () => {
  configureFakeProjectClients(true, {
    idempotentCreateReplay: () => {
      throw new Error('The replay must not run before the Document edit check.')
    },
  })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return { ...minutes, capabilities: { ...minutes.capabilities, canEdit: false } }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code: 'DocumentEditDenied' })
})

test('refuses a member who cannot read the Document as access denied', async () => {
  const calls = configureFakeProjectClients(true)
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        throw new DocumentError(403, 'DocumentViewDenied', 'Document access is denied.')
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code: 'DocumentViewDenied' })
  expect(calls.issueCreates).toEqual([])
})

test('reports a Planning conflict of a conversion without retrying it', async () => {
  let attempts = 0
  configureFakeProjectClients(true, {
    issueCreateHook() {
      attempts += 1
      throw new ProjectDataError(409, 'PlanningRevisionConflict', 'Planning changed. Reload and try again.')
    },
  })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        return undefined
      },
      async prepareWorkItemConversionTransactWrite() {
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'PlanningRevisionConflict' })
  expect(attempts).toBe(1)
})

test('returns the racing member\'s Work Item when the reservation is taken during the create', async () => {
  let reserved: { teamId: string, workItemId: string } | undefined
  configureFakeProjectClients(true, {
    issueCreateHook() {
      // The other member's transaction committed first.
      reserved = { teamId: 'core-team', workItemId: 'web-other' }
      throw new ProjectDataError(409, 'DocumentWorkItemSourceConverted', 'Converted meanwhile.')
    },
  })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        return reserved
      },
      async prepareWorkItemConversionTransactWrite() {
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({ issue: { id: 'web-other' } })
})

test('converts the element again when the Work Item it named no longer exists', async () => {
  const reservations: PrepareDocumentWorkItemConversionRequest[] = []
  const calls = configureFakeProjectClients(true, { detailMissingIssueIds: ['web-deleted'] })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        return { teamId: 'core-team', workItemId: 'web-deleted' }
      },
      async prepareWorkItemConversionTransactWrite(request) {
        reservations.push(request)
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(201)
  expect(calls.issueCreates).toHaveLength(1)
  expect(reservations[0]?.replacing).toEqual({ teamId: 'core-team', workItemId: 'web-deleted' })
})

test('refuses a same-key resend whose own Work Item was deleted instead of creating it again', async () => {
  const sends: CreateTeamIssueRequestBody[] = []
  configureFakeProjectClients(true, {
    issueCreateHook(input) {
      sends.push({ ...input })
    },
  })
  const documents = {
    async get() {
      return minutes
    },
    async findWorkItemConversion() {
      return undefined
    },
    async prepareWorkItemConversionTransactWrite() {
      return { transactItems: [reservationPut], deletedWorkItemGuard }
    },
  }
  setTestAppDependencies({ documents: createDocumentFake(documents) })
  // The first send learns the Work Item ID this key and element derive.
  await create()
  const ownWorkItemId = sends[0]?.idempotentIssueId
  expect(ownWorkItemId).toBeDefined()

  // That Work Item was deleted before the same request is sent again.
  const calls = configureFakeProjectClients(true, { detailMissingIssueIds: [ownWorkItemId ?? ''] })
  const reservations: unknown[] = []
  setTestAppDependencies({
    documents: createDocumentFake({
      ...documents,
      async findWorkItemConversion() {
        return { teamId: 'core-team', workItemId: ownWorkItemId ?? '' }
      },
      async prepareWorkItemConversionTransactWrite(request) {
        reservations.push(request)
        return { transactItems: [reservationPut], deletedWorkItemGuard }
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(404)
  expect(await response.json()).toMatchObject({ code: 'DocumentWorkItemDeleted' })
  expect(reservations).toEqual([])
  expect(calls.issueCreates).toEqual([])
})

test('refuses a resend whose deleted Work Item the reservation no longer names', async () => {
  // The reservation moved to another Work Item, which was deleted too; Documents still knows
  // this request's own Work Item ID was deleted.
  const calls = configureFakeProjectClients(true, { detailMissingIssueIds: ['web-replacement'] })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return minutes
      },
      async findWorkItemConversion() {
        return { teamId: 'core-team', workItemId: 'web-replacement' }
      },
      async prepareWorkItemConversionTransactWrite() {
        throw new DocumentError(404, 'DocumentWorkItemDeleted', 'The Work Item this request created was deleted.')
      },
    }),
  })

  const response = await create()

  expect(response.status).toBe(404)
  expect(await response.json()).toMatchObject({ code: 'DocumentWorkItemDeleted' })
  expect(calls.issueCreates).toEqual([])
})

test('refuses a create from an element without an Idempotency-Key or with a malformed source', async () => {
  const calls = configureFakeProjectClients(true)
  setTestAppDependencies({ documents: createDocumentFake() })

  const withoutKey = await create({})
  expect(withoutKey.status).toBe(400)
  expect(await withoutKey.json()).toMatchObject({ code: 'DocumentWorkItemSourceRequiresIdempotencyKey' })

  const malformed = await create(undefined, { kind: 'checklist-item', documentId: 'minutes' })
  expect(malformed.status).toBe(400)
  expect(await malformed.json()).toMatchObject({ code: 'InvalidDocumentWorkItemSource' })
  expect(calls.issueCreates).toEqual([])
})
