import { afterEach, expect, test } from 'bun:test'
import type {
  ApprovalRequest,
  DocumentDetail,
  DocumentVersion,
  EnterprisePermissionId,
  EnterpriseRoleAssignment,
} from '@mukuroji/contracts'
import { DocumentError, type GetDocumentRequest } from '../modules/documents'
import { resolveDocumentCapabilities } from '../modules/documents/domain/document-access'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import { createApiTestHarness } from './test-support/api-test-harness'
import type { CreateDocumentVersionApprovalInput, FileProofingScope } from '../modules/files/file-proofing'

const {
  app,
  configureFakeProjectClients,
  createDocumentFake,
  createFileProofingStub,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

const document: DocumentDetail = {
  schemaVersion: 1,
  id: 'document-1',
  kind: 'page',
  scope: { type: 'workspace' },
  title: 'Design spec',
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

const pinnedVersion: DocumentVersion = {
  schemaVersion: 1,
  id: 'document-1:2',
  documentId: 'document-1',
  revision: 2,
  kind: 'page',
  title: 'Design spec',
  reason: 'edit',
  createdByUserId: 'demo@example.com',
  createdAt: '2026-11-01T00:00:00.000Z',
  name: 'v1.0',
}

/**
 * Builds a Document version approval on the fake Work Item.
 *
 * @param issueId - Work Item the approval belongs to.
 * @param teamId - Team of the Work Item.
 * @returns The approval request.
 */
function createDocumentApproval(issueId: string, teamId = 'core-team'): ApprovalRequest {
  return {
    id: `approval-${issueId}`,
    subjectType: 'document-version',
    documentId: 'document-1',
    versionId: 'document-1:2',
    teamId,
    issueId,
    revision: 1,
    status: 'pending',
    reviewers: [{ memberKey: 'sato@example.com', status: 'pending' }],
    dueAt: '2099-07-20T00:00:00.000Z',
    requestedByMemberKey: 'demo@example.com',
    requestedByKind: 'member',
    createdAt: '2026-11-02T00:00:00.000Z',
    updatedAt: '2026-11-02T00:00:00.000Z',
    capabilities: { canDecide: false, canCancel: true },
  }
}

test('requests approval of a pinned Document version on the deliverable Work Item', async () => {
  configureFakeProjectClients(true, { role: 'member', guestWorkspaceMemberKeys: ['guest@example.com'] })
  const created: Array<{
    scope: FileProofingScope
    input: CreateDocumentVersionApprovalInput
    subjectConditionChecks: unknown
  }> = []
  const preparedFor: Array<{ documentId: string; versionId: string; memberKey: string }> = []
  const documentCondition = {
    ConditionCheck: {
      TableName: 'documents',
      Key: { workspaceId: 'demo-workspace', recordKey: 'DOCUMENT#document-1' },
      ConditionExpression: 'attribute_exists(workspaceId)',
    },
  }
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return document
      },
      async getVersion() {
        return { version: pinnedVersion, document }
      },
      async prepareVersionApprovalTransactWrite(request) {
        preparedFor.push({
          documentId: request.documentId,
          versionId: request.versionId,
          memberKey: request.access.memberKey,
        })
        return { conditionChecks: [documentCondition] }
      },
    }),
    fileProofing: createFileProofingStub({
      async createDocumentVersionApproval(scope, _actor, input, _auditContext, subjectConditionChecks) {
        created.push({ scope, input, subjectConditionChecks })
        return createDocumentApproval(scope.issueId ?? '')
      },
    }),
  })
  const request = (reviewerMemberKeys: string[]) => app.request('/api/documents/document-1/versions/2/approvals', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      teamId: 'core-team',
      issueId: 'issue-1',
      reviewerMemberKeys,
      dueAt: '2099-07-20T00:00:00.000Z',
    }),
  })

  const guest = await request(['guest@example.com'])
  expect(guest.status).toBe(409)
  expect(await guest.json()).toMatchObject({ code: 'ApprovalGuestDocumentAccessDenied' })
  expect(created).toEqual([])

  const response = await request([' Sato@Example.com '])
  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({
    approval: { subjectType: 'document-version', documentId: 'document-1', versionId: 'document-1:2' },
  })
  expect(created).toEqual([{
    scope: expect.objectContaining({ kind: 'work-item', teamId: 'core-team', issueId: 'issue-1' }),
    input: {
      documentId: 'document-1',
      versionId: 'document-1:2',
      reviewerMemberKeys: ['sato@example.com'],
      dueAt: '2099-07-20T00:00:00.000Z',
    },
    // The Document edit permission and pin are re-checked in the approval transaction.
    subjectConditionChecks: [documentCondition],
  }])
  expect(preparedFor.at(-1)).toEqual({
    documentId: 'document-1',
    versionId: 'document-1:2',
    memberKey: 'demo@example.com',
  })
})

test('rejects a Document version approval without Work Item write access', async () => {
  configureFakeProjectClients(true, { role: 'viewer' })
  let createCalls = 0
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return document
      },
      async getVersion() {
        return { version: pinnedVersion, document }
      },
    }),
    fileProofing: createFileProofingStub({
      async createDocumentVersionApproval() {
        createCalls += 1
        return createDocumentApproval('issue-1')
      },
    }),
  })

  const response = await app.request('/api/documents/document-1/versions/2/approvals', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      teamId: 'core-team',
      issueId: 'issue-1',
      reviewerMemberKeys: ['sato@example.com'],
      dueAt: '2099-07-20T00:00:00.000Z',
    }),
  })

  expect(response.status).toBe(403)
  expect(createCalls).toBe(0)
})

test('lists Document version approvals only for Work Items the viewer can read', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  setTestAppDependencies({
    documents: createDocumentFake({
      async get() {
        return document
      },
    }),
    fileProofing: createFileProofingStub({
      async listDocumentApprovals(_workspaceId, documentId) {
        expect(documentId).toBe('document-1')
        return [createDocumentApproval('issue-1'), createDocumentApproval('issue-2', 'hidden-team')]
      },
    }),
  })

  const response = await app.request('/api/documents/document-1/approvals', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.approvals.map((approval: ApprovalRequest) => approval.issueId)).toEqual(['issue-1'])
})

/**
 * Creates an Enterprise identity that grants the test member one custom role per Project.
 *
 * @param grants - Permissions, the Project each role is assigned at, and the member it is assigned
 *   to (the test member by default).
 * @returns Enterprise Identity fake with only those Project-scoped assignments.
 */
async function createProjectRoleIdentity(
  grants: ReadonlyArray<{
    roleId: `custom:${string}`
    permissions: EnterprisePermissionId[]
    projectId: string
    memberKey?: string
  }>,
) {
  const identity = new InMemoryEnterpriseIdentityClient()
  const now = '2026-11-01T00:00:00.000Z'
  for (const grant of grants) {
    await identity.putCustomRole({
      workspaceId: 'workspace-documents',
      roleId: grant.roleId,
      name: grant.roleId,
      permissions: grant.permissions,
      guestAssignable: false,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    })
  }
  return new Proxy(identity, {
    get(target, property, receiver) {
      if (property === 'getSnapshot') {
        return async (workspaceId: string) => ({
          ...await target.getSnapshot(workspaceId),
          roleAssignments: grants.map((grant): EnterpriseRoleAssignment => ({
            workspaceId,
            assignmentId: `${grant.roleId}-assignment`,
            principalKind: 'member',
            principalId: grant.memberKey ?? 'demo@example.com',
            roleId: grant.roleId,
            scope: { workspaceId, kind: 'project', targetId: grant.projectId },
            source: 'direct',
          })),
        })
      }
      const value = Reflect.get(target, property, target)
      // Binding to the proxy keeps the patched reads visible to combined reads.
      return typeof value === 'function' ? value.bind(receiver) : value
    },
  })
}

test('authorizes the Work Item in another Project than the Document access', async () => {
  // Document access comes from the Docs Project; Work Item and approval access from Refero.
  configureFakeProjectClients(false, {
    directoryId: 'workspace-documents',
    workspaceRole: 'admin',
    projectAccesses: [],
    teamProjects: [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'docs', name: 'Docs', tone: 'green' },
    ],
  })
  const created: string[] = []
  setTestAppDependencies({
    enterpriseIdentity: await createProjectRoleIdentity([
      { roleId: 'custom:docs-editor', permissions: ['documents.read', 'documents.write'], projectId: 'docs' },
      {
        roleId: 'custom:work-item-approver',
        permissions: ['work-items.read', 'work-items.write', 'files.read', 'files.write', 'files.approve'],
        projectId: 'refero',
      },
    ]),
    documents: createDocumentFake({
      async get() {
        return document
      },
      async getVersion() {
        return { version: pinnedVersion, document }
      },
    }),
    fileProofing: createFileProofingStub({
      async createDocumentVersionApproval(scope) {
        created.push(scope.issueId ?? '')
        return createDocumentApproval(scope.issueId ?? '')
      },
      async listDocumentApprovals() {
        return [createDocumentApproval('onboarding-friction')]
      },
    }),
  })

  const requested = await app.request('/api/documents/document-1/versions/2/approvals', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      teamId: 'core-team',
      issueId: 'onboarding-friction',
      reviewerMemberKeys: ['demo@example.com'],
      dueAt: '2099-07-20T00:00:00.000Z',
    }),
  })
  const listed = await app.request('/api/documents/document-1/approvals', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(requested.status).toBe(201)
  expect(created).toEqual(['onboarding-friction'])
  expect(listed.status).toBe(200)
  expect((await listed.json()).approvals.map((approval: ApprovalRequest) => approval.issueId))
    .toEqual(['onboarding-friction'])
})

/**
 * Sends a Document version approval request for one reviewer on the given Work Item.
 *
 * @param issueId - Deliverable Work Item.
 * @param reviewerMemberKey - Reviewer to name.
 * @returns The API response.
 */
function requestVersionApproval(issueId: string, reviewerMemberKey: string) {
  return app.request('/api/documents/document-1/versions/2/approvals', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      teamId: 'core-team',
      issueId,
      reviewerMemberKeys: [reviewerMemberKey],
      dueAt: '2099-07-20T00:00:00.000Z',
    }),
  })
}

test('rejects a reviewer whom the Document ACL hides, unless a system administrator', async () => {
  configureFakeProjectClients(true, { role: 'member', systemAdminMemberKeys: [] })
  const created: string[] = []
  const readers: Array<{ memberKey: string; isSystemAdmin: boolean }> = []
  setTestAppDependencies({
    documents: createDocumentFake({
      // The Document is private to the requester, as its ACL would make it.
      async get(request: GetDocumentRequest) {
        readers.push({ memberKey: request.access.memberKey, isSystemAdmin: request.access.isSystemAdmin === true })
        if (request.access.memberKey !== 'demo@example.com' && request.access.isSystemAdmin !== true) {
          throw new DocumentError(403, 'DocumentViewDenied', 'Document access is denied.')
        }
        return document
      },
      async getVersion() {
        return { version: pinnedVersion, document }
      },
    }),
    fileProofing: createFileProofingStub({
      async createDocumentVersionApproval(scope, _actor, _input, _auditContext, _checks, verifyNewRequest) {
        await verifyNewRequest?.()
        created.push(scope.issueId ?? '')
        return createDocumentApproval(scope.issueId ?? '')
      },
    }),
  })

  const denied = await requestVersionApproval('issue-1', 'sato@example.com')

  expect(denied.status).toBe(409)
  expect(await denied.json()).toMatchObject({
    code: 'ApprovalReviewerDocumentAccessDenied',
    message: 'Reviewers cannot read the Document: sato@example.com.',
    details: { reviewerMemberKeys: ['sato@example.com'] },
  })
  expect(created).toEqual([])
  expect(readers).toContainEqual({ memberKey: 'sato@example.com', isSystemAdmin: false })

  configureFakeProjectClients(true, { role: 'member', systemAdminMemberKeys: ['sato@example.com'] })
  const allowed = await requestVersionApproval('issue-1', 'sato@example.com')

  expect(allowed.status).toBe(201)
  expect(created).toEqual(['issue-1'])
})

test('checks a reviewer\'s Enterprise Document permissions, not only Work Item access', async () => {
  configureFakeProjectClients(false, {
    directoryId: 'workspace-documents',
    workspaceRole: 'admin',
    projectAccesses: [],
    teamProjects: [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'docs', name: 'Docs', tone: 'green' },
    ],
  })
  const docsDocument: DocumentDetail = { ...document, scope: { type: 'project', projectId: 'docs' } }
  const created: string[] = []
  const workItemApprover = {
    permissions: ['work-items.read', 'work-items.write', 'files.read', 'files.write', 'files.approve'],
    projectId: 'refero',
  } satisfies { permissions: EnterprisePermissionId[]; projectId: string }
  const reviewerDocsRoleId: `custom:${string}` = 'custom:reviewer-docs'
  /**
   * Installs the app dependencies for one case: the reviewer may approve the Work Item and gets
   * the given Document permissions in the Docs project.
   *
   * @param reviewerDocumentPermissions - Document permissions granted to the reviewer; empty grants none.
   * @returns Resolves once the dependencies are installed.
   */
  const configure = async (reviewerDocumentPermissions: EnterprisePermissionId[]) => setTestAppDependencies({
    enterpriseIdentity: await createProjectRoleIdentity([
      { roleId: 'custom:docs-editor', permissions: ['documents.read', 'documents.write'], projectId: 'docs' },
      { roleId: 'custom:work-item-approver', ...workItemApprover },
      { roleId: 'custom:reviewer-approver', ...workItemApprover, memberKey: 'sato@example.com' },
      ...reviewerDocumentPermissions.length === 0
        ? []
        : [{
            roleId: reviewerDocsRoleId,
            permissions: reviewerDocumentPermissions,
            projectId: 'docs',
            memberKey: 'sato@example.com',
          }],
    ]),
    documents: createDocumentFake({
      /**
       * Reads the Docs Document with the real access policy applied to the caller's access.
       *
       * @param request - Read request with the access to check.
       * @returns The Document with its capabilities.
       * @throws DocumentError 403 when the access cannot view the Document.
       */
      async get(request: GetDocumentRequest) {
        const { access } = request
        const capabilities = resolveDocumentCapabilities({
          principal: {
            memberKey: access.memberKey,
            workspaceRole: access.workspaceRole,
            isSystemAdmin: access.isSystemAdmin === true,
          },
          document: docsDocument,
          ...(access.projectRoles?.docs === undefined ? {} : { projectRole: access.projectRoles.docs }),
          ...(access.restrictToAuthorizedScopes === undefined
            ? {}
            : { restrictToAuthorizedScopes: access.restrictToAuthorizedScopes }),
          ...(access.workspaceScopeRole === undefined ? {} : { workspaceScopeRole: access.workspaceScopeRole }),
        })
        if (!capabilities.canView) {
          throw new DocumentError(403, 'DocumentViewDenied', 'Document access is denied.')
        }
        return { ...docsDocument, capabilities }
      },
      /**
       * Returns the pinned version of the Docs Document.
       *
       * @returns The pinned version and its snapshot.
       */
      async getVersion() {
        return { version: pinnedVersion, document: docsDocument }
      },
    }),
    fileProofing: createFileProofingStub({
      /**
       * Records the created request after running the new-request check, as the real store does
       * before it writes.
       *
       * @param scope - Work Item the request belongs to.
       * @param _actor - Unused requester.
       * @param _input - Unused request body.
       * @param _auditContext - Unused audit context.
       * @param _checks - Unused checklist.
       * @param verifyNewRequest - Check that must pass before the request is recorded.
       * @returns The created approval.
       */
      async createDocumentVersionApproval(scope, _actor, _input, _auditContext, _checks, verifyNewRequest) {
        await verifyNewRequest?.()
        created.push(scope.issueId ?? '')
        return createDocumentApproval(scope.issueId ?? '')
      },
    }),
  })

  await configure([])
  const denied = await requestVersionApproval('onboarding-friction', 'sato@example.com')

  expect(denied.status).toBe(409)
  expect(await denied.json()).toMatchObject({ code: 'ApprovalReviewerDocumentAccessDenied' })
  expect(created).toEqual([])

  await configure(['documents.read'])
  const allowed = await requestVersionApproval('onboarding-friction', 'sato@example.com')

  expect(allowed.status).toBe(201)
  expect(created).toEqual(['onboarding-friction'])
})
