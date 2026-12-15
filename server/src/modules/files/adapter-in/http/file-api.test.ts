import {
  createApiTestHarness,
} from '../../../../api/test-support/api-test-harness'
const {
  app,
  canViewInheritedProjectDocument,
  configureFakeProjectClients,
  createApprovalRequestFixture,
  createCollaborationStub,
  createCyclePlanningInput,
  createDocumentFake,
  createFakeWorkItemConfigurationClient,
  createFileProofingStub,
  createFileUploadSessionFixture,
  createPlanningClient,
  createTestWorkItemConfiguration,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()
import {
  createDefaultDueDateWorkItemSchedule,
  DOCUMENT_SCHEMA_VERSION,
  PROJECT_DELIVERABLE_DOCUMENT_LIMIT,
  PROJECT_DELIVERABLE_DOCUMENT_PAGE_LIMIT,
} from '@mukuroji/contracts'
import type {
  ApprovalRequest,
  DocumentNode,
  DocumentVersion,
  EnterpriseCustomRole,
  EnterprisePermissionId,
} from '@mukuroji/contracts'
import { DocumentError } from '../../../documents'
import {
  InMemoryAgentRunArtifactStatusStore,
  InMemoryAgentRunStore,
} from '../../../agent-runs'
import { InMemoryEnterpriseIdentityClient } from '../../../enterprise-identity/enterprise-identity'
import type { PlanningWorkItemState } from '../../../planning'
import {
  DynamoDbTeamIssuesClient,
} from '../../../work-items'
import type {
  WorkspaceSearchClient,
} from '../../../workspace-search/workspace-search'
import {
  createWorkspaceSearchDocument,
} from '../../../workspace-search/workspace-search'
import {
  FileProofingError,
} from '../../file-proofing'
import type {
  FileProofingActor,
} from '../../file-proofing'
import type {
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb'
import type {
  DynamoDBDocumentClient,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  afterEach,
  expect,
  test,
} from 'bun:test'

afterEach(() => {
  resetTestApp()
})

test('authorizes Work Item file list reads and returns server capabilities', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const reads: Array<{ actor: string; issueId?: string; teamId: string }> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async list(scope, actor) {
        reads.push({ actor: actor.memberKey, issueId: scope.issueId, teamId: scope.teamId })
        return {
          files: [],
          approvals: [],
          capabilities: {
            canUpload: actor.canWrite,
            canRequestApproval: actor.canWrite,
            canGrantGuestAccess: actor.canManage,
          },
        }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/issue-1/files', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    files: [],
    approvals: [],
    capabilities: {
      canUpload: true,
      canRequestApproval: true,
      canGrantGuestAccess: true,
    },
  })
  expect(reads).toEqual([{
    actor: 'demo@example.com',
    issueId: 'issue-1',
    teamId: 'core-team',
  }])
})

test('creates a direct object upload session without accepting file bytes in the API body', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const creates: Array<{ contentType: string; fileName: string; sizeBytes: number }> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async createUpload(_scope, _actor, input) {
        creates.push(input)
        return createFileUploadSessionFixture()
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/issue-1/files/uploads', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'upload-session-1',
    },
    body: JSON.stringify({
      contentType: 'application/pdf',
      fileName: 'proof.pdf',
      sizeBytes: 4096,
    }),
  })

  expect(response.status).toBe(201)
  const body = await response.json() as ReturnType<typeof createFileUploadSessionFixture>
  expect(body.upload).toMatchObject({ method: 'PUT', maxSizeBytes: 2_147_483_648 })
  expect(body.upload.url).toBe('https://objects.example.test/upload')
  expect(creates).toEqual([{
    contentType: 'application/pdf',
    fileName: 'proof.pdf',
    sizeBytes: 4096,
  }])
})

test('tells the client why a file type was refused and which types it may attach', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async createUpload() {
        throw new FileProofingError(415, 'FileTypeNotAllowed', 'This file type cannot be attached.', {
          fileTypeRejection: { reason: 'dangerous', allowedFileTypes: ['pdf', 'markdown'] },
        })
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/issue-1/files/uploads', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'upload-session-exe',
    },
    body: JSON.stringify({ contentType: 'application/x-msdownload', fileName: 'setup.exe', sizeBytes: 4096 }),
  })

  expect(response.status).toBe(415)
  expect(await response.json()).toEqual({
    code: 'FileTypeNotAllowed',
    message: 'This file type cannot be attached.',
    reason: 'dangerous',
    allowedFileTypes: ['pdf', 'markdown'],
  })
})

test('does not issue file access URLs without authentication or a clean scan', async () => {
  configureFakeProjectClients(true, { role: 'viewer' })
  let accessCalls = 0
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async createAccess() {
        accessCalls += 1
        throw new FileProofingError(423, 'FileScanPending', 'File scanning is still in progress.')
      },
    }),
  })

  const unauthenticated = await app.request(
    '/api/teams/core-team/issues/issue-1/files/file-1/versions/version-1/access',
  )
  expect(unauthenticated.status).toBe(401)
  expect(accessCalls).toBe(0)

  const pending = await app.request(
    '/api/teams/core-team/issues/issue-1/files/file-1/versions/version-1/access?disposition=inline',
    { headers: { Authorization: 'Bearer test-token' } },
  )
  expect(pending.status).toBe(423)
  expect(await pending.json()).toEqual({
    code: 'FileScanPending',
    message: 'File scanning is still in progress.',
  })
  expect(accessCalls).toBe(1)
})

test('keeps guest file uploads and management read-only at the API authorization boundary', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'guest' })
  const actors: FileProofingActor[] = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async createUpload(_scope, actor) {
        actors.push(actor)
        throw new FileProofingError(403, 'FileWriteDenied', 'File write access is required.')
      },
    }),
  })

  const responses = await Promise.all([
    '/api/teams/core-team/issues/issue-1/files/uploads',
    '/api/teams/core-team/projects/refero/files/uploads',
  ].map((path) => app.request(path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ contentType: 'image/png', fileName: 'guest.png', sizeBytes: 10 }),
  })))

  for (const response of responses) {
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'FileWriteDenied' })
  }
  expect(actors).toHaveLength(2)
  for (const actor of actors) {
    expect(actor).toMatchObject({ guest: true, canManage: false, canWrite: false })
  }
})

test('keeps a downgraded guest uploader from deleting files through the API', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'guest' })
  let receivedActor: FileProofingActor | undefined
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async deleteFile(_scope, actor) {
        receivedActor = actor
        throw new FileProofingError(
          403,
          'FileDeleteDenied',
          'File manager or uploader access is required.',
        )
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/files/file-created-before-downgrade',
    {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-token' },
    },
  )

  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code: 'FileDeleteDenied' })
  expect(receivedActor).toMatchObject({ guest: true, canManage: false, canWrite: false })
})

test('rejects a read-only approval requester before reviewer or file fan-out', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'guest' })
  let fileListCalls = 0
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async list() {
        fileListCalls += 1
        throw new Error('File list must not be called for a read-only requester.')
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/issue-1/approvals', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      dueAt: '2099-07-20T00:00:00.000Z',
      fileId: 'file-1',
      reviewerMemberKeys: ['reviewer@example.com'],
      versionId: 'version-1',
    }),
  })

  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code: 'FileWriteDenied' })
  expect(fileListCalls).toBe(0)
})

test('returns 400 for malformed file JSON before calling the domain client', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  let createCalls = 0
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async createUpload() {
        createCalls += 1
        return createFileUploadSessionFixture()
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/issue-1/files/uploads', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: '{',
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'InvalidFileProofingInput' })
  expect(createCalls).toBe(0)
})

test('rejects excessive approval reviewers before external member fan-out', async () => {
  configureFakeProjectClients(true, { role: 'member' })

  const response = await app.request('/api/teams/core-team/issues/issue-1/approvals', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      dueAt: '2099-07-20T00:00:00.000Z',
      fileId: 'file-1',
      reviewerMemberKeys: Array.from({ length: 21 }, (_, index) => `reviewer-${index}@example.com`),
      versionId: 'version-1',
    }),
  })

  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ code: 'InvalidApprovalReviewers' })
})

test('validates and stores an approval completion target from the current workflow', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  // Requesting an approval does not complete the Work Item, so open children do not block it.
  const configuration = {
    ...createTestWorkItemConfiguration('team', 'core-team'),
    parentCompletionPolicy: 'reject' as const,
  }
  let childReads = 0
  configuration.workflow.statuses.push({
    id: 'approval-complete',
    name: 'Approval complete',
    category: 'completed',
    sortOrder: 50,
  })
  configuration.workflow.transitions.push({
    fromStatusId: 'in-progress',
    toStatusId: 'approval-complete',
  })
  const receivedTransitions: Array<string | undefined> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async list() {
        const upload = createFileUploadSessionFixture()
        return {
          files: [upload.file],
          approvals: [],
          capabilities: {
            canUpload: true,
            canRequestApproval: true,
            canGrantGuestAccess: true,
          },
        }
      },
      async createApproval(_scope, _actor, input) {
        receivedTransitions.push(input.completionTransition)
        return createApprovalRequestFixture()
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
      async listRelations(_workspaceId, _teamId, workItemId) {
        childReads += 1
        return {
          relations: [{ sourceWorkItemId: workItemId, targetWorkItemId: 'open-child', type: 'child' }],
          graphRevision: 2,
        }
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/issues/issue-1/approvals', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      dueAt: '2099-07-20T00:00:00.000Z',
      fileId: 'file-1',
      reviewerMemberKeys: ['sato@example.com'],
      versionId: 'version-1',
      completionTransition: 'approval-complete',
    }),
  })

  expect(response.status).toBe(201)
  expect(receivedTransitions).toEqual(['approval-complete'])
  expect(childReads).toBe(0)
})

test('resolves approval completion with workflow metadata and configuration guards', async () => {
  const calls = configureFakeProjectClients(true, {
    role: 'member',
    detailWorkflowStatusIds: ['in-progress', 'approval-complete'],
    detailUpdatedAts: [
      '2026-06-08T00:00:00.000Z',
      '2026-07-12T02:34:56.000Z',
    ],
  })
  const configuration = createTestWorkItemConfiguration('team', 'core-team', 4)
  configuration.workflow.statuses.push({
    id: 'approval-complete',
    name: 'Approval complete',
    category: 'completed',
    sortOrder: 50,
  })
  configuration.workflow.transitions.push({
    fromStatusId: 'in-progress',
    toStatusId: 'approval-complete',
  })
  const resolvedTransitions: unknown[] = []
  const projectedDocuments: Array<Parameters<WorkspaceSearchClient['upsertDocument']>[0]> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async decideApproval(_scope, _actor, _approvalId, _input, _auditContext, resolver) {
        resolvedTransitions.push(await resolver?.('approval-complete'))
        return createApprovalRequestFixture({
          status: 'approved',
          updatedAt: '2026-07-12T01:23:45.000Z',
        })
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
    }),
    workspaceSearch: {
      async upsertDocument(
        document: Parameters<WorkspaceSearchClient['upsertDocument']>[0],
      ) {
        projectedDocuments.push(document)
        return createWorkspaceSearchDocument(document)
      },
    } as unknown as WorkspaceSearchClient,
  })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/approvals/approval-1/decisions',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'approve', expectedRevision: 1 }),
    },
  )

  expect(response.status).toBe(200)
  expect(resolvedTransitions).toHaveLength(1)
  expect(resolvedTransitions[0]).toMatchObject({
    workflowStatusId: 'approval-complete',
    statusCategory: 'completed',
    workflowSchemaVersion: 1,
    expectedRevision: 1,
  })
  expect(
    (resolvedTransitions[0] as {
      configurationConditionChecks: TransactWriteCommandInput['TransactItems']
    }).configurationConditionChecks,
  ).toEqual(expect.arrayContaining([
    expect.objectContaining({ ConditionCheck: expect.any(Object) }),
  ]))
  expect(projectedDocuments).toHaveLength(1)
  expect(projectedDocuments[0]).toMatchObject({
    entityType: 'work-item',
    entityId: 'team/core-team/issue/issue-1',
    status: 'approval-complete',
    updatedAt: '2026-07-12T02:34:56.000Z',
  })
  expect(calls.issueDetails).toHaveLength(2)
  expect(calls.issueDetails[1]?.readOptions).toMatchObject({
    consistentIssueRead: true,
    includeEvents: false,
  })
})

test('rejects an approval that would complete a parent with an open child when the Team rejects it', async () => {
  configureFakeProjectClients(true, {
    role: 'member',
    detailWorkflowStatusIds: ['in-progress'],
  })
  const configuration = {
    ...createTestWorkItemConfiguration('team', 'core-team', 4),
    parentCompletionPolicy: 'reject' as const,
  }
  configuration.workflow.statuses.push({
    id: 'approval-complete',
    name: 'Approval complete',
    category: 'completed',
    sortOrder: 50,
  })
  configuration.workflow.transitions.push({
    fromStatusId: 'in-progress',
    toStatusId: 'approval-complete',
  })
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async decideApproval(_scope, _actor, _approvalId, _input, _auditContext, resolver) {
        await resolver?.('approval-complete')
        return createApprovalRequestFixture({ status: 'approved' })
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
      async listRelations(_workspaceId, _teamId, workItemId) {
        return {
          relations: [{ sourceWorkItemId: workItemId, targetWorkItemId: 'open-child', type: 'child' }],
          graphRevision: 2,
        }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/approvals/approval-1/decisions',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'approve', expectedRevision: 1 }),
    },
  )

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: 'WorkItemOpenChildren' })
})

test('does not project a Work Item when an approval decision has no completion transition', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  let projectionWrites = 0
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async decideApproval() {
        return createApprovalRequestFixture({ status: 'rejected' })
      },
    }),
    workspaceSearch: {
      async upsertDocument(
        document: Parameters<WorkspaceSearchClient['upsertDocument']>[0],
      ) {
        projectionWrites += 1
        return createWorkspaceSearchDocument(document)
      },
    } as unknown as WorkspaceSearchClient,
  })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/approvals/approval-1/decisions',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'reject', expectedRevision: 1 }),
    },
  )

  expect(response.status).toBe(200)
  expect(projectionWrites).toBe(0)
})

test('keeps an approval completion successful when Work Item search projection fails', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const configuration = createTestWorkItemConfiguration('team', 'core-team')
  configuration.workflow.statuses.push({
    id: 'approval-complete',
    name: 'Approval complete',
    category: 'completed',
    sortOrder: 50,
  })
  configuration.workflow.transitions.push({
    fromStatusId: 'in-progress',
    toStatusId: 'approval-complete',
  })
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async decideApproval(_scope, _actor, _approvalId, _input, _auditContext, resolver) {
        await resolver?.('approval-complete')
        return createApprovalRequestFixture({ status: 'approved' })
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
    }),
    workspaceSearch: {
      async upsertDocument() {
        throw new Error('Search index unavailable')
      },
    } as unknown as WorkspaceSearchClient,
  })
  const originalConsoleError = console.error
  let projectionErrors = 0
  console.error = () => {
    projectionErrors += 1
  }
  try {
    const response = await app.request(
      '/api/teams/core-team/issues/issue-1/approvals/approval-1/decisions',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve', expectedRevision: 1 }),
      },
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ approval: { status: 'approved' } })
    expect(projectionErrors).toBe(1)
  } finally {
    console.error = originalConsoleError
  }
})

test('classifies a removed approval completion target as a decision conflict', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const configuration = createTestWorkItemConfiguration('team', 'core-team', 5)
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async decideApproval(_scope, _actor, _approvalId, _input, _auditContext, resolver) {
        const resolved = await resolver?.('removed-after-request')
        if (!resolved) {
          throw new FileProofingError(
            409,
            'ApprovalCompletionTransitionConflict',
            'Approval completion workflow transition is no longer available.',
          )
        }
        return createApprovalRequestFixture({ status: 'approved' })
      },
    }),
    workItemConfigurations: createFakeWorkItemConfigurationClient({
      async getTeamConfiguration() {
        return { configuration }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/approvals/approval-1/decisions',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'approve', expectedRevision: 1 }),
    },
  )

  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({
    code: 'ApprovalCompletionTransitionConflict',
  })
})

test('cancels a pending approval through the authenticated Work Item scope', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  let receivedRevision: number | undefined
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async cancelApproval(_scope, _actor, _approvalId, input) {
        receivedRevision = input.expectedRevision
        return {
          id: 'approval-1',
          teamId: 'core-team',
          issueId: 'issue-1',
          subjectType: 'file-version',
          revision: input.expectedRevision + 1,
          fileId: 'file-1',
          versionId: 'version-1',
          status: 'cancelled',
          reviewers: [{ memberKey: 'reviewer@example.com', status: 'pending' }],
          dueAt: '2099-07-20T00:00:00.000Z',
          requestedByMemberKey: 'demo@example.com',
          requestedByKind: 'member',
          createdAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T01:00:00.000Z',
          completedAt: '2026-07-12T01:00:00.000Z',
          capabilities: { canCancel: false, canDecide: false },
        }
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/approvals/approval-1/cancel',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedRevision: 3 }),
    },
  )

  expect(response.status).toBe(200)
  expect(receivedRevision).toBe(3)
  expect(await response.json()).toMatchObject({
    approval: { id: 'approval-1', revision: 4, status: 'cancelled' },
  })
})

test('rejects a comment attachment when the saved comment does not exist', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  let uploadCalls = 0
  const attachmentChecks: Array<{ entityKey: string; commentId: string }> = []
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async hasAttachableComment(entityKey, commentId) {
        attachmentChecks.push({ entityKey, commentId })
        return false
      },
    }),
    fileProofing: createFileProofingStub({
      async createUpload() {
        uploadCalls += 1
        return createFileUploadSessionFixture()
      },
    }),
  })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/comments/missing-comment/files/uploads',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ contentType: 'application/pdf', fileName: 'proof.pdf', sizeBytes: 10 }),
    },
  )

  expect(response.status).toBe(404)
  expect(await response.json()).toMatchObject({ code: 'CommentNotFound' })
  expect(uploadCalls).toBe(0)
  expect(attachmentChecks).toEqual([{
    entityKey: 'user#demo@example.com#work-item#team/core-team/issue/issue-1',
    commentId: 'missing-comment',
  }])
})

test('filters reviewer Inbox approvals after current project access is revoked', async () => {
  configureFakeProjectClients(false, { role: 'viewer' })
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async listReviewerApprovals() {
        return { approvals: [{
          id: 'approval-1',
          teamId: 'core-team',
          issueId: 'issue-1',
          projectId: 'refero',
          subjectType: 'file-version',
          revision: 1,
          fileId: 'file-1',
          versionId: 'version-1',
          status: 'pending',
          reviewers: [{ memberKey: 'demo@example.com', status: 'pending' }],
          dueAt: '2099-07-20T00:00:00.000Z',
          requestedByMemberKey: 'manager@example.com',
          requestedByKind: 'member',
          createdAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
          capabilities: { canCancel: false, canDecide: true },
        }] }
      },
    }),
  })

  const response = await app.request('/api/approvals/reviewer', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ approvals: [] })
})

test('continues reviewer Inbox pagination after filtering an unauthorized scope', async () => {
  configureFakeProjectClients(true, { role: 'viewer' })
  const cursors: Array<string | undefined> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async listReviewerApprovals(_workspaceId, _actor, options) {
        cursors.push(options?.cursor)
        const commonApproval = {
          subjectType: 'file-version' as const,
          revision: 1,
          fileId: 'file-1',
          versionId: 'version-1',
          status: 'pending' as const,
          reviewers: [{ memberKey: 'demo@example.com', status: 'pending' as const }],
          dueAt: '2099-07-20T00:00:00.000Z',
          requestedByMemberKey: 'manager@example.com',
          requestedByKind: 'member' as const,
          createdAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
          capabilities: { canCancel: false, canDecide: true },
        }

        return options?.cursor
          ? {
              approvals: [{
                ...commonApproval,
                id: 'approval-visible',
                teamId: 'core-team',
                issueId: 'issue-visible',
                projectId: 'refero',
              }],
            }
          : {
              approvals: [{
                ...commonApproval,
                id: 'approval-stale',
                teamId: 'missing-team',
                issueId: 'issue-stale',
                projectId: 'refero',
              }],
              nextCursor: 'page-2',
            }
      },
    }),
  })

  const response = await app.request('/api/approvals/reviewer?limit=1', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    approvals: [{ id: 'approval-visible' }],
  })
  expect(cursors).toEqual([undefined, 'page-2'])
})

test('does not hide reviewer Inbox authorization read failures as an empty page', async () => {
  configureFakeProjectClients(true, {
    detailReadError: Object.assign(new Error('Work Item read is unavailable.'), {
      code: 'DynamoDbUnavailable',
      status: 503,
    }),
    role: 'viewer',
  })
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async listReviewerApprovals() {
        return { approvals: [{
          id: 'approval-1',
          teamId: 'core-team',
          issueId: 'issue-1',
          projectId: 'refero',
          subjectType: 'file-version',
          revision: 1,
          fileId: 'file-1',
          versionId: 'version-1',
          status: 'pending',
          reviewers: [{ memberKey: 'demo@example.com', status: 'pending' }],
          dueAt: '2099-07-20T00:00:00.000Z',
          requestedByMemberKey: 'manager@example.com',
          requestedByKind: 'member',
          createdAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
          capabilities: { canCancel: false, canDecide: true },
        }] }
      },
    }),
  })

  const response = await app.request('/api/approvals/reviewer', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(502)
  expect(await response.json()).toEqual({ message: 'File proofing data is unavailable.' })
})

test('uses a strongly consistent Work Item read for authorization-sensitive detail loads', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return {
        Item: {
          schemaVersion: 2,
          revision: 1,
          workflowSchemaVersion: 1,
          directoryId: 'workspace-1',
          teamId: 'core-team',
          directoryTeamId: 'workspace-1#team#core-team',
          issueId: 'issue-1',
          sortOrder: 1,
          title: 'Authorization-sensitive issue',
          assigneeUserId: 'member@example.com',
          creatorMemberKey: 'member@example.com',
          workflowStatusId: 'todo',
          statusCategory: 'unstarted',
          customFieldValues: {},
          relationIds: [],
          dueDate: '2026-07-12',
          schedule: {
            calendarPolicy: {
              holidays: [],
              timeZone: 'UTC',
              workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
            },
            dueDate: '2026-07-12',
            mode: 'due-date',
          },
          priority: 'medium',
          createdAt: '2026-07-12T00:00:00.000Z',
          updatedAt: '2026-07-12T00:00:00.000Z',
        },
      }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'issues-table',
    'events-table',
    documentClient,
    { send: async () => ({}) } as unknown as DynamoDBClient,
    false,
  )

  const detail = await client.getTeamIssueDetail('workspace-1', 'core-team', 'issue-1', {
    consistentIssueRead: true,
    includeEvents: false,
  })

  expect(sentInputs).toHaveLength(1)
  expect(detail.issue).toMatchObject({
    revision: 1,
    schedule: { dueDate: '2026-07-12', mode: 'due-date' },
    schemaVersion: 2,
  })
  expect(sentInputs[0]).toMatchObject({
    TableName: 'issues-table',
    ConsistentRead: true,
  })
})

/**
 * Creates a deliverable summary for one scope, as the file proofing client returns it.
 *
 * @param fileId - File ID of the summary.
 * @param approvalState - Current-version approval state.
 * @param updatedAt - File update time that orders the list.
 * @returns The summary.
 */
function createDeliverableSummaryFixture(
  fileId: string,
  approvalState: 'none' | 'pending' | 'approved',
  updatedAt: string,
) {
  const upload = createFileUploadSessionFixture()
  return {
    file: { ...upload.file, id: fileId, updatedAt, unresolvedAnnotationCount: 0 },
    approvalState,
    unresolvedAnnotationCount: approvalState === 'pending' ? 2 : 0,
  }
}

test('lists Project deliverables only from the Project and its readable Work Items', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    canonicalProjectIssueIds: ['visible-item', 'other-team-item'],
    canonicalProjectIssueTeamIds: { 'other-team-item': 'other-team' },
  })
  const reads: Array<{ kind: string; teamId: string; issueId?: string; projectId?: string }> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async listDeliverables(scope) {
        reads.push({
          kind: scope.kind,
          teamId: scope.teamId,
          ...(scope.issueId ? { issueId: scope.issueId } : {}),
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
        })
        if (scope.kind === 'project') {
          return [createDeliverableSummaryFixture('project-file', 'approved', '2026-07-10T00:00:00.000Z')]
        }
        return [createDeliverableSummaryFixture(`${scope.issueId}-file`, 'pending', '2026-07-12T00:00:00.000Z')]
      },
    }),
    documents: createDocumentFake({ list: async () => ({ nodes: [] }) }),
  })

  const response = await app.request('/api/teams/core-team/projects/refero/deliverables', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json() as {
    deliverables: Array<{ file: { id: string }; owner: { kind: string; issueId?: string }; approvalState: string }>
  }
  expect(body.deliverables.map((deliverable) => deliverable.file.id)).toEqual([
    'visible-item-file',
    'project-file',
  ])
  expect(body.deliverables[0]?.owner).toMatchObject({ kind: 'work-item', issueId: 'visible-item' })
  expect(reads).toEqual([
    { kind: 'project', teamId: 'core-team', projectId: 'refero' },
    { kind: 'work-item', teamId: 'core-team', issueId: 'visible-item', projectId: 'refero' },
  ])

  const unapproved = await app.request(
    '/api/teams/core-team/projects/refero/deliverables?approval=unapproved',
    { headers: { Authorization: 'Bearer test-token' } },
  )
  const unapprovedBody = await unapproved.json() as { deliverables: Array<{ file: { id: string } }> }
  expect(unapprovedBody.deliverables.map((deliverable) => deliverable.file.id)).toEqual(['visible-item-file'])

  const invalid = await app.request(
    '/api/teams/core-team/projects/refero/deliverables?approval=everything',
    { headers: { Authorization: 'Bearer test-token' } },
  )
  expect(invalid.status).toBe(400)
})

test('does not read any deliverable when the Project is not readable', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    projectAccesses: [{ projectId: 'other-project', role: 'viewer' }],
    canonicalProjectIssueIds: ['hidden-item'],
  })
  let reads = 0
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async listDeliverables() {
        reads += 1
        return []
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/projects/refero/deliverables', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(403)
  expect(reads).toBe(0)
})

test('reads no attachment of a Work Item whose canonical row moved to another Project', async () => {
  const calls = configureFakeProjectClients(true, {
    role: 'viewer',
    canonicalProjectIssueIds: ['visible-item', 'moved-item'],
    detailAssignedProjectIds: { 'moved-item': 'other-project' },
  })
  const reads: string[] = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async listDeliverables(scope) {
        reads.push(scope.issueId ?? scope.kind)
        return scope.kind === 'project'
          ? []
          : [createDeliverableSummaryFixture(`${scope.issueId}-file`, 'none', '2026-07-12T00:00:00.000Z')]
      },
    }),
    documents: createDocumentFake({ list: async () => ({ nodes: [] }) }),
  })

  const response = await app.request('/api/teams/core-team/projects/refero/deliverables', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json() as { deliverables: Array<{ file: { id: string } }> }
  expect(body.deliverables.map((deliverable) => deliverable.file.id)).toEqual(['visible-item-file'])
  expect(reads).toEqual(['project', 'visible-item'])
  expect(calls.issueDetails.map((read) => ({ issueId: read.issueId, readOptions: read.readOptions })))
    .toEqual([
      { issueId: 'visible-item', readOptions: { consistentIssueRead: true, includeEvents: false } },
      { issueId: 'moved-item', readOptions: { consistentIssueRead: true, includeEvents: false } },
    ])
})

test('returns only Project files to an Enterprise role without work-items.read', async () => {
  configureFakeProjectClients(true, {
    role: 'manager',
    workspaceRole: 'member',
    canonicalProjectIssueIds: ['visible-item'],
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readIdentity = identity.getSnapshot.bind(identity)
  const customRole: EnterpriseCustomRole = {
    workspaceId, roleId: 'custom:files-only', name: 'Files only',
    permissions: ['teams.read', 'projects.read', 'files.read'],
    guestAssignable: false, revision: 1,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  }
  identity.getSnapshot = async (id) => ({
    ...await readIdentity(id),
    roleAssignments: [{
      workspaceId, assignmentId: 'files-only',
      principalKind: 'member', principalId: 'demo@example.com', roleId: customRole.roleId,
      scope: { workspaceId, kind: 'team', targetId: 'core-team' }, source: 'direct',
    }],
    customRoles: [customRole],
  })
  const reads: string[] = []
  setTestAppDependencies({
    enterpriseIdentity: identity,
    fileProofing: createFileProofingStub({
      async listDeliverables(scope) {
        reads.push(scope.issueId ?? scope.kind)
        return [createDeliverableSummaryFixture(`${scope.issueId ?? 'project'}-file`, 'none', '2026-07-12T00:00:00.000Z')]
      },
    }),
    documents: createDocumentFake({ list: async () => ({ nodes: [] }) }),
  })

  const response = await app.request('/api/teams/core-team/projects/refero/deliverables', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await response.json() as { deliverables: Array<{ file: { id: string } }>; nextCursor?: string }
  expect(body.deliverables.map((deliverable) => deliverable.file.id)).toEqual(['project-file'])
  expect(body.nextCursor).toBeUndefined()
  expect(reads).toEqual(['project'])
  expect(JSON.stringify(body)).not.toContain('visible-item')
})

/**
 * Creates a Project-scoped Document tree node, as the Documents tree page returns it.
 *
 * @param id - Document ID.
 * @param title - Document title.
 * @returns The tree node.
 */
function createProjectDocumentNodeFixture(id: string, title: string): DocumentNode {
  return {
    schemaVersion: DOCUMENT_SCHEMA_VERSION,
    id,
    kind: 'page',
    scope: { type: 'project', projectId: 'refero' },
    title,
    position: 'a0',
    revision: 3,
    favorite: false,
    capabilities: {
      canView: true,
      canEdit: true,
      canComment: true,
      canShare: true,
      canManagePermissions: false,
      canArchive: true,
      canRestore: false,
      canExport: true,
    },
    childCount: 0,
    createdByUserId: 'demo@example.com',
    updatedByUserId: 'demo@example.com',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-11T00:00:00.000Z',
  }
}

/**
 * Creates a pinned Document version, as the Documents store returns it.
 *
 * @param documentId - Document that owns the version.
 * @param name - Name the version was pinned with.
 * @param pinnedAt - Time the version was pinned.
 * @returns The pinned version.
 */
function createPinnedDocumentVersionFixture(
  documentId: string,
  name: string,
  pinnedAt: string,
): DocumentVersion {
  return {
    schemaVersion: DOCUMENT_SCHEMA_VERSION,
    id: `${documentId}:3`,
    documentId,
    revision: 3,
    kind: 'page',
    title: 'Design',
    reason: 'edit',
    createdByUserId: 'demo@example.com',
    createdAt: '2026-07-09T00:00:00.000Z',
    name,
    pinnedAt,
    pinnedByUserId: 'demo@example.com',
  }
}

/**
 * Creates the approval of a pinned Document version, as the file proofing store returns it.
 *
 * @param documentId - Document that owns the pinned version.
 * @param issueId - Work Item the deliverable approval was requested on.
 * @returns The approval request.
 */
function createPinnedVersionApprovalFixture(
  documentId: string,
  issueId: string,
): Extract<ApprovalRequest, { subjectType: 'document-version' }> {
  return {
    id: `approval-${documentId}`,
    teamId: 'core-team',
    issueId,
    projectId: 'refero',
    subjectType: 'document-version',
    revision: 1,
    documentId,
    versionId: `${documentId}:3`,
    status: 'approved',
    reviewers: [{ memberKey: 'sato@example.com', status: 'approved' }],
    dueAt: '2099-07-20T00:00:00.000Z',
    requestedByMemberKey: 'demo@example.com',
    requestedByKind: 'member',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
    capabilities: { canCancel: true, canDecide: false },
  }
}

/**
 * Seeds one Agent Run report that names a pull request on a Work Item.
 *
 * @param store - In-memory Agent Run store.
 * @param workItemId - Work Item the report belongs to.
 * @param url - Reported pull request URL.
 * @param createdAt - Time the report was saved.
 */
function seedPullRequestReport(
  store: InMemoryAgentRunStore,
  workItemId: string,
  url: string,
  createdAt: string,
) {
  store.state.reports.set(`user#demo@example.com|core-team|run-${workItemId}|1`, {
    schemaVersion: 1,
    runId: `run-${workItemId}`,
    directoryId: 'user#demo@example.com',
    teamId: 'core-team',
    workItemId,
    sequence: 1,
    kind: 'verification',
    commentId: `cmt-${workItemId}`,
    verifications: [],
    artifacts: [{ type: 'pull-request', url, label: 'Add the onboarding survey' }],
    createdAt,
    createdBy: 'demo@example.com',
  })
}

/** One deliverables row as the list returns it, with the fields the assertions read. */
type DeliverableRowBody = {
  /** Deliverable kind. */
  kind: string
  /** Owner of the row. */
  owner: { kind: string; issueId?: string; projectId?: string }
  /** Sort time of the row. */
  updatedAt: string
  /** Milestone the owning Work Item contributes to. */
  milestoneId?: string
  /** File of a file row. */
  file?: { id: string }
  /** Document of a pinned version row. */
  documentId?: string
  /** Pinned version name. */
  name?: string
  /** Approval state of a file or pinned version row. */
  approvalState?: string
  /** Approval that decided the state. */
  approvalId?: string
  /** Verified pull request status of a pull request row. */
  status?: { url: string; verification: string; pullRequest?: { state: string } }
  /** Reported label of a pull request row. */
  title?: string
}

/**
 * Checks that a JSON value is a plain object.
 *
 * @param value - Parsed JSON value.
 * @returns Whether the value is an object that is not an array.
 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Checks that an object holds a string, or nothing, under each key.
 *
 * @param value - Object to check.
 * @param keys - Keys that are optional strings.
 * @returns Whether every key is absent or a string.
 */
function hasOptionalStrings(value: Record<string, unknown>, keys: readonly string[]) {
  return keys.every((key) => value[key] === undefined || typeof value[key] === 'string')
}

/**
 * Checks that a JSON value has the shape of a deliverables row the assertions read.
 *
 * @param value - Parsed JSON value.
 * @returns Whether the value is a deliverables row.
 */
function isDeliverableRowBody(value: unknown): value is DeliverableRowBody {
  if (!isJsonObject(value) || typeof value.kind !== 'string' || typeof value.updatedAt !== 'string') return false
  if (!isJsonObject(value.owner) || typeof value.owner.kind !== 'string') return false
  if (!hasOptionalStrings(value.owner, ['issueId', 'projectId'])) return false
  if (!hasOptionalStrings(value, ['milestoneId', 'documentId', 'name', 'approvalState', 'approvalId', 'title'])) {
    return false
  }
  if (value.file !== undefined && (!isJsonObject(value.file) || typeof value.file.id !== 'string')) return false
  const { status } = value
  if (status === undefined) return true
  if (!isJsonObject(status) || typeof status.url !== 'string' || typeof status.verification !== 'string') return false
  return status.pullRequest === undefined ||
    (isJsonObject(status.pullRequest) && typeof status.pullRequest.state === 'string')
}

/**
 * Reads a deliverables page response, validating the fields the assertions read.
 *
 * @param response - Deliverables page response.
 * @returns The page body.
 * @throws Error when the body does not have the page's shape.
 */
async function readDeliverablePageJson(response: Response): Promise<DeliverablePageBody> {
  const body: unknown = await response.json()
  if (!isJsonObject(body) || !Array.isArray(body.deliverables)) throw new Error('Expected a deliverables page.')
  const rows: unknown[] = body.deliverables
  const deliverables = rows.filter(isDeliverableRowBody)
  if (deliverables.length !== rows.length) throw new Error('Expected every row to be a deliverable.')
  const flags = ['pinnedVersionsTruncated', 'pinnedVersionApprovalsTruncated', 'pullRequestsTruncated'] as const
  for (const flag of flags) {
    if (body[flag] !== undefined && body[flag] !== true) throw new Error(`Expected ${flag} to be true when set.`)
  }
  return {
    deliverables,
    ...(body.pinnedVersionsTruncated === true ? { pinnedVersionsTruncated: true } : {}),
    ...(body.pinnedVersionApprovalsTruncated === true ? { pinnedVersionApprovalsTruncated: true } : {}),
    ...(body.pullRequestsTruncated === true ? { pullRequestsTruncated: true } : {}),
  }
}

test('lists files, pinned Document versions, and reported pull requests in one page', async () => {
  configureFakeProjectClients(true, { role: 'member', canonicalProjectIssueIds: ['visible-item'] })
  const planningWorkItems: PlanningWorkItemState = {
    workItems: [{
      id: 'visible-item',
      revision: 1,
      teamId: 'core-team',
      title: 'Canonical Work Item 0',
      projectId: 'refero',
      statusCategory: 'started',
      dueDate: '2026-06-18',
      schedule: createDefaultDueDateWorkItemSchedule('2026-06-18'),
    }],
  }
  const planning = createPlanningClient()
  // A Milestone hangs under a roadmap, which hangs under a Workspace portfolio.
  await planning.create('user#demo@example.com', {
    ...createCyclePlanningInput('deliverable-portfolio', 0),
    type: 'portfolio',
    title: 'Workspace portfolio',
    teamId: undefined,
    projectId: undefined,
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, planningWorkItems)
  await planning.create('user#demo@example.com', {
    ...createCyclePlanningInput('deliverable-roadmap', 1),
    type: 'roadmap',
    title: 'Project roadmap',
    parentId: 'deliverable-portfolio',
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, planningWorkItems)
  await planning.create('user#demo@example.com', {
    ...createCyclePlanningInput('launch-milestone', 2),
    type: 'milestone',
    title: 'Launch',
    parentId: 'deliverable-roadmap',
    // A Milestone is a single day.
    baseline: { startDate: '2026-07-14', endDate: '2026-07-14' },
    forecast: { startDate: '2026-07-14', endDate: '2026-07-14' },
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, planningWorkItems)
  await planning.putWorkItemLink('user#demo@example.com', {
    teamId: 'core-team',
    workItemId: 'visible-item',
    projectId: 'refero',
    milestoneId: 'launch-milestone',
    goalIds: [],
    expectedRevision: 3,
  }, planningWorkItems)
  const agentRuns = new InMemoryAgentRunStore()
  const pullRequestUrl = 'https://github.com/example/repo/pull/7'
  seedPullRequestReport(agentRuns, 'visible-item', pullRequestUrl, '2026-07-08T00:00:00.000Z')
  const artifactStatuses = new InMemoryAgentRunArtifactStatusStore()
  await artifactStatuses.saveStatuses('user#demo@example.com', 'core-team', 'visible-item', [{
    url: pullRequestUrl,
    provider: 'github',
    repository: 'example/repo',
    number: 7,
    verification: 'verified',
    pullRequest: {
      state: 'merged',
      draft: false,
      headSha: 'f'.repeat(40),
      checks: 'success',
      review: 'approved',
      createdAt: '2026-07-07T00:00:00.000Z',
      mergedAt: '2026-07-09T00:00:00.000Z',
    },
    checkedAt: '2026-07-09T01:00:00.000Z',
  }])
  const documentReads: string[] = []
  setTestAppDependencies({
    planning,
    agentRuns,
    agentRunArtifactStatuses: artifactStatuses,
    documents: createDocumentFake({
      async list() {
        return {
          nodes: [
            createProjectDocumentNodeFixture('design-doc', '設計書'),
            { ...createProjectDocumentNodeFixture('archived-doc', 'Archived'), archivedAt: '2026-07-02T00:00:00.000Z' },
            { ...createProjectDocumentNodeFixture('folder-doc', 'Folder'), kind: 'folder' },
          ],
        }
      },
      async listPinnedVersions(input) {
        documentReads.push(input.documentId)
        return {
          versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0 承認版', '2026-07-11T00:00:00.000Z')],
        }
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables(scope) {
        return scope.kind === 'project'
          ? []
          : [createDeliverableSummaryFixture('visible-item-file', 'pending', '2026-07-12T00:00:00.000Z')]
      },
      async listDocumentApprovals(_workspaceId, documentId) {
        return [createPinnedVersionApprovalFixture(documentId, 'visible-item')]
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/projects/refero/deliverables', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await readDeliverablePageJson(response)
  // Only the Project's own readable pages are read; the folder and the archived Document are not.
  expect(documentReads).toEqual(['design-doc'])
  expect(body.deliverables.map((deliverable) => deliverable.kind))
    .toEqual(['file', 'document-version', 'pull-request'])
  const [file, version, pullRequest] = body.deliverables
  expect(file).toMatchObject({
    file: { id: 'visible-item-file' },
    owner: { kind: 'work-item', issueId: 'visible-item' },
    approvalState: 'pending',
    milestoneId: 'launch-milestone',
    updatedAt: '2026-07-12T00:00:00.000Z',
  })
  expect(version).toMatchObject({
    documentId: 'design-doc',
    title: '設計書',
    name: 'v1.0 承認版',
    versionId: 'design-doc:3',
    approvalState: 'approved',
    owner: { kind: 'project', projectId: 'refero' },
    milestoneId: 'launch-milestone',
    updatedAt: '2026-07-11T00:00:00.000Z',
  })
  expect(pullRequest).toMatchObject({
    owner: { kind: 'work-item', issueId: 'visible-item' },
    title: 'Add the onboarding survey',
    status: { url: pullRequestUrl, verification: 'verified', pullRequest: { state: 'merged' } },
    // A merged pull request is ordered by its merge time, and carries no approval state.
    updatedAt: '2026-07-09T00:00:00.000Z',
    milestoneId: 'launch-milestone',
  })
  expect(pullRequest?.approvalState).toBeUndefined()
})

test('filters deliverables by kind and keeps pull requests out of the decided approval filters', async () => {
  configureFakeProjectClients(true, { role: 'member', canonicalProjectIssueIds: ['visible-item'] })
  const agentRuns = new InMemoryAgentRunStore()
  seedPullRequestReport(agentRuns, 'visible-item', 'https://github.com/example/repo/pull/8', '2026-07-08T00:00:00.000Z')
  const reads: string[] = []
  let reportReads = 0
  const reportReadOptions: unknown[] = []
  const listReports = agentRuns.listWorkItemReports.bind(agentRuns)
  agentRuns.listWorkItemReports = async (...args) => {
    reportReads += 1
    reportReadOptions.push(args[5])
    return await listReports(...args)
  }
  setTestAppDependencies({
    agentRuns,
    documents: createDocumentFake({
      async list() {
        reads.push('documents')
        return { nodes: [createProjectDocumentNodeFixture('design-doc', '設計書')] }
      },
      async listPinnedVersions(input) {
        return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables(scope) {
        reads.push(scope.issueId ?? scope.kind)
        return scope.kind === 'project'
          ? [createDeliverableSummaryFixture('project-file', 'approved', '2026-07-10T00:00:00.000Z')]
          : [createDeliverableSummaryFixture('visible-item-file', 'pending', '2026-07-12T00:00:00.000Z')]
      },
      async listDocumentApprovals() {
        return []
      },
    }),
  })
  /**
   * Reads one filtered deliverables page.
   *
   * @param query - Query string of the page.
   * @returns The returned rows.
   */
  const read = async (query: string) => {
    const response = await app.request(`/api/teams/core-team/projects/refero/deliverables${query}`, {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    return (await readDeliverablePageJson(response)).deliverables
  }

  // The kind filter also bounds the reads: only the Documents are read.
  expect((await read('?kind=document-version')).map((deliverable) => deliverable.name)).toEqual(['v1.0'])
  expect(reads).toEqual(['documents'])
  expect((await read('?kind=pull-request')).map((deliverable) => deliverable.kind)).toEqual(['pull-request'])
  // Each Work Item's run reports are read with one Query.
  expect(reportReadOptions).toEqual([{ singleQuery: true }])
  expect((await read('?kind=file')).map((deliverable) => deliverable.file?.id))
    .toEqual(['visible-item-file', 'project-file'])
  // Merging stays on the provider, so a pull request is never approved and never awaiting a decision.
  const reportReadsBefore = reportReads
  expect((await read('?approval=approved')).map((deliverable) => deliverable.file?.id)).toEqual(['project-file'])
  expect((await read('?approval=pending')).map((deliverable) => deliverable.file?.id)).toEqual(['visible-item-file'])
  expect((await read('?approval=unapproved')).map((deliverable) => deliverable.kind))
    .toEqual(['file', 'document-version', 'pull-request'])
  // Only files carry unresolved annotations, so the Documents are not read at all.
  const documentReadsBefore = reads.filter((source) => source === 'documents').length
  expect((await read('?unresolvedOnly=true')).map((deliverable) => deliverable.file?.id))
    .toEqual(['visible-item-file'])
  expect(reads.filter((source) => source === 'documents')).toHaveLength(documentReadsBefore)
  // Filters that no pull request can pass do not read the run reports at all.
  expect(reportReads).toBe(reportReadsBefore + 1)

  const invalid = await app.request('/api/teams/core-team/projects/refero/deliverables?kind=document', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(invalid.status).toBe(400)
})

test('reports pull requests the bounded run report read may have left out', async () => {
  configureFakeProjectClients(true, { role: 'member', canonicalProjectIssueIds: ['visible-item'] })
  /**
   * Reads the pull request page with the given reports seeded.
   *
   * @param seed - Seeds the run reports of the Work Item.
   * @returns The response body.
   */
  const read = async (seed: (store: InMemoryAgentRunStore) => void) => {
    const agentRuns = new InMemoryAgentRunStore()
    seed(agentRuns)
    setTestAppDependencies({ agentRuns })
    const response = await app.request('/api/teams/core-team/projects/refero/deliverables?kind=pull-request', {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    return await readDeliverablePageJson(response)
  }
  /**
   * Seeds reports that name no pull request, newer than the oldest one.
   *
   * @param store - In-memory Agent Run store.
   * @param count - Number of reports to seed.
   */
  const seedReportsWithoutPullRequests = (store: InMemoryAgentRunStore, count: number) => {
    for (let index = 0; index < count; index += 1) {
      store.state.reports.set(`user#demo@example.com|core-team|run-noise|${index + 1}`, {
        schemaVersion: 1,
        runId: 'run-noise',
        directoryId: 'user#demo@example.com',
        teamId: 'core-team',
        workItemId: 'visible-item',
        sequence: index + 1,
        kind: 'verification',
        commentId: `cmt-noise-${index}`,
        verifications: [],
        artifacts: [],
        createdAt: `2026-07-09T00:00:${String(index % 60).padStart(2, '0')}.${String(index).padStart(3, '0')}Z`,
        createdBy: 'demo@example.com',
      })
    }
  }

  // An older pull request sits past the newest 100 reports, so the list says it may be incomplete.
  const bounded = await read((store) => {
    seedPullRequestReport(store, 'visible-item', 'https://github.com/example/repo/pull/9', '2026-07-08T00:00:00.000Z')
    seedReportsWithoutPullRequests(store, 100)
  })
  expect(bounded.deliverables).toEqual([])
  expect(bounded.pullRequestsTruncated).toBe(true)

  // Every report was read, so the list is complete and carries no flag.
  const complete = await read((store) => {
    seedPullRequestReport(store, 'visible-item', 'https://github.com/example/repo/pull/9', '2026-07-08T00:00:00.000Z')
    seedReportsWithoutPullRequests(store, 99)
  })
  expect(complete.deliverables.map((deliverable) => deliverable.kind)).toEqual(['pull-request'])
  expect(complete.pullRequestsTruncated).toBeUndefined()

  /**
   * Seeds one report that names the given number of distinct pull requests.
   *
   * @param store - In-memory Agent Run store.
   * @param count - Number of distinct pull requests in the report.
   */
  const seedReportWithPullRequests = (store: InMemoryAgentRunStore, count: number) => {
    store.state.reports.set('user#demo@example.com|core-team|run-many|1', {
      schemaVersion: 1,
      runId: 'run-many',
      directoryId: 'user#demo@example.com',
      teamId: 'core-team',
      workItemId: 'visible-item',
      sequence: 1,
      kind: 'verification',
      commentId: 'cmt-many',
      verifications: [],
      artifacts: Array.from({ length: count }, (_, index) => ({
        type: 'pull-request' as const,
        url: `https://github.com/example/repo/pull/${index + 1}`,
      })),
      createdAt: '2026-07-08T00:00:00.000Z',
      createdBy: 'demo@example.com',
    })
  }
  // A sixth distinct pull request in a report already read is left out, so the list says so.
  const overflowed = await read((store) => seedReportWithPullRequests(store, 6))
  expect(overflowed.deliverables).toHaveLength(5)
  expect(overflowed.pullRequestsTruncated).toBe(true)
  // A history that names exactly the limit is complete.
  const exact = await read((store) => seedReportWithPullRequests(store, 5))
  expect(exact.deliverables).toHaveLength(5)
  expect(exact.pullRequestsTruncated).toBeUndefined()
})

test('shows no approval of a pinned version whose Work Item the caller cannot read', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    canonicalProjectIssueIds: ['visible-item'],
    detailAssignedProjectIds: { 'moved-item': 'other-project' },
  })
  setTestAppDependencies({
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list() {
        return { nodes: [createProjectDocumentNodeFixture('design-doc', '設計書')] }
      },
      async listPinnedVersions(input) {
        return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables() {
        return []
      },
      async listDocumentApprovals(_workspaceId, documentId) {
        return [
          createPinnedVersionApprovalFixture(documentId, 'moved-item'),
          {
            ...createPinnedVersionApprovalFixture(documentId, 'visible-item'),
            id: 'approval-another-version',
            versionId: 'another-version',
          },
        ]
      },
    }),
  })

  const response = await app.request('/api/teams/core-team/projects/refero/deliverables?kind=document-version', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  const body = await readDeliverablePageJson(response)
  // The approval belongs to a Work Item that moved to another Project, and the other approval is
  // of another version, so the version is shown without an approval.
  expect(body.deliverables).toHaveLength(1)
  expect(body.deliverables[0]).toMatchObject({ kind: 'document-version', approvalState: 'none' })
  expect(body.deliverables[0]?.approvalId).toBeUndefined()
})

test('reports pinned version approvals the Work Item budget left unchecked', async () => {
  const issueIds = Array.from({ length: 21 }, (_, index) => `approval-item-${index}`)
  configureFakeProjectClients(true, { role: 'member', canonicalProjectIssueIds: issueIds })
  /**
   * Reads the pinned versions of the given number of Documents, each approved on its own Work Item.
   *
   * @param count - Number of Documents.
   * @returns The response body.
   */
  const read = async (count: number) => {
    setTestAppDependencies({
      agentRuns: new InMemoryAgentRunStore(),
      documents: createDocumentFake({
        async list() {
          return {
            nodes: issueIds.slice(0, count).map((_, index) => createProjectDocumentNodeFixture(`doc-${index}`, `Doc ${index}`)),
          }
        },
        async listPinnedVersions(input) {
          return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
        },
      }),
      fileProofing: createFileProofingStub({
        async listDeliverables() {
          return []
        },
        async listDocumentApprovals(_workspaceId, documentId) {
          return [createPinnedVersionApprovalFixture(documentId, `approval-item-${documentId.slice('doc-'.length)}`)]
        },
      }),
    })
    const response = await app.request('/api/teams/core-team/projects/refero/deliverables?kind=document-version', {
      headers: { Authorization: 'Bearer test-token' },
    })
    expect(response.status).toBe(200)
    return await readDeliverablePageJson(response)
  }

  // Twenty Work Items fit the budget, so every approval is checked and nothing is flagged.
  const within = await read(20)
  expect(within.deliverables).toHaveLength(20)
  expect(within.pinnedVersionApprovalsTruncated).toBeUndefined()

  // The 21st approval is left unread, which is not the same as an approval the caller may not see.
  const over = await read(21)
  expect(over.deliverables).toHaveLength(21)
  expect(over.pinnedVersionApprovalsTruncated).toBe(true)
})

test('does not fall back to an older approval when the Work Item budget leaves the newest unread', async () => {
  const issueIds = Array.from({ length: 21 }, (_, index) => `approval-item-${index}`)
  configureFakeProjectClients(true, { role: 'member', canonicalProjectIssueIds: issueIds })
  setTestAppDependencies({
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list() {
        return { nodes: issueIds.map((_, index) => createProjectDocumentNodeFixture(`doc-${index}`, `Doc ${index}`)) }
      },
      async listPinnedVersions(input) {
        return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables() {
        return []
      },
      async listDocumentApprovals(_workspaceId, documentId) {
        // Each version's newest approval is pending on its own Work Item; an older approved one
        // shares a Work Item that is read early, so it is always in the cache.
        const index = documentId.slice('doc-'.length)
        return [
          { ...createPinnedVersionApprovalFixture(documentId, `approval-item-${index}`), id: `pending-${index}`, status: 'pending' },
          { ...createPinnedVersionApprovalFixture(documentId, 'approval-item-0'), id: `older-${index}` },
        ]
      },
    }),
  })
  const response = await app.request('/api/teams/core-team/projects/refero/deliverables?kind=document-version', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(response.status).toBe(200)
  const body = await readDeliverablePageJson(response)
  expect(body.pinnedVersionApprovalsTruncated).toBe(true)
  // The version whose newest approval was left unread is not shown as approved by the older one.
  expect(body.deliverables.filter((row) => row.approvalState === 'approved')).toEqual([])
  expect(body.deliverables.filter((row) => row.approvalState === 'none')).toHaveLength(1)
})

test('leaves a pinned version unconfirmed when its newest approvals exceed the read bound', async () => {
  configureFakeProjectClients(true, {
    role: 'member',
    canonicalProjectIssueIds: ['visible-item'],
    detailAssignedProjectIds: { 'moved-item': 'other-project' },
  })
  const bounds: unknown[] = []
  setTestAppDependencies({
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list() {
        return { nodes: [createProjectDocumentNodeFixture('design-doc', '設計書')] }
      },
      async listPinnedVersions(input) {
        return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables() {
        return []
      },
      async listNewestDocumentApprovals(_workspaceId, documentId, _actor, bound) {
        bounds.push(bound)
        // Older approvals remain unread, and the read ones are all on a Work Item that moved away,
        // so none of them decides the state.
        return {
          approvals: Array.from({ length: 20 }, (_, index) => ({
            ...createPinnedVersionApprovalFixture(documentId, 'moved-item'),
            id: `approval-${index}`,
          })),
          complete: false,
        }
      },
    }),
  })
  const { status, body } = await readDeliverablePage()
  expect(status).toBe(200)
  // Only the newest approvals of the pinned versions are read, so an old history stays bounded.
  expect(bounds).toEqual([{ versionIds: ['design-doc:3'], limit: 20 }])
  expect(body.deliverables).toEqual([expect.objectContaining({ kind: 'document-version', approvalState: 'none' })])
  expect(body.pinnedVersionApprovalsTruncated).toBe(true)
})

test('reads no approvals for a role that reads Documents but not Work Items', async () => {
  configureFakeProjectClients(true, {
    role: 'manager',
    workspaceRole: 'member',
    canonicalProjectIssueIds: ['visible-item'],
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readIdentity = identity.getSnapshot.bind(identity)
  const customRole: EnterpriseCustomRole = {
    workspaceId, roleId: 'custom:files-documents', name: 'Files and Documents',
    permissions: ['teams.read', 'projects.read', 'files.read', 'documents.read'],
    guestAssignable: false, revision: 1,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  }
  identity.getSnapshot = async (id) => ({
    ...await readIdentity(id),
    roleAssignments: [{
      workspaceId, assignmentId: 'files-documents',
      principalKind: 'member', principalId: 'demo@example.com', roleId: customRole.roleId,
      scope: { workspaceId, kind: 'team', targetId: 'core-team' }, source: 'direct',
    }],
    customRoles: [customRole],
  })
  setTestAppDependencies({
    enterpriseIdentity: identity,
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list() {
        return { nodes: [createProjectDocumentNodeFixture('design-doc', '設計書')] }
      },
      async listPinnedVersions(input) {
        return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables() {
        return []
      },
      async listNewestDocumentApprovals() {
        throw new Error('The approval store must not be read without work-items.read.')
      },
    }),
  })
  const { status, body } = await readDeliverablePage()
  expect(status).toBe(200)
  expect(body.deliverables).toEqual([expect.objectContaining({ kind: 'document-version', approvalState: 'none' })])
  expect(body.pinnedVersionApprovalsTruncated).toBeUndefined()
})

test('answers a Documents store failure with a stable code', async () => {
  configureFakeProjectClients(true, { role: 'member', canonicalProjectIssueIds: [] })
  setTestAppDependencies({
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list() {
        return { nodes: [createProjectDocumentNodeFixture('design-doc', '設計書')] }
      },
      async listPinnedVersions() {
        throw new DocumentError(503, 'DocumentsStoreError', 'Documents data is temporarily unavailable.')
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables() {
        return []
      },
    }),
  })
  const response = await app.request('/api/teams/core-team/projects/refero/deliverables?kind=document-version', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ code: 'DeliverableDocumentsUnavailable' })
})

/** Body of a deliverables page read by the truncation and Document permission tests. */
type DeliverablePageBody = {
  /** Rows of the page. */
  deliverables: DeliverableRowBody[]
  /** Whether a read bound left pinned versions out. */
  pinnedVersionsTruncated?: true
  /** Whether a read bound left pinned version approvals unconfirmed. */
  pinnedVersionApprovalsTruncated?: true
  /** Whether a read bound left pull requests out. */
  pullRequestsTruncated?: true
}

/**
 * Reads one Project deliverables page.
 *
 * @param query - Query string appended to the deliverables path.
 * @returns The response status and body.
 */
async function readDeliverablePage(query = '?kind=document-version') {
  const response = await app.request(`/api/teams/core-team/projects/refero/deliverables${query}`, {
    headers: { Authorization: 'Bearer test-token' },
  })
  return { status: response.status, body: await readDeliverablePageJson(response) }
}

test('follows the Document tree cursor instead of dropping a Project whose Documents sit on a later page', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const cursors: Array<string | undefined> = []
  setTestAppDependencies({
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list(input) {
        cursors.push(input.cursor)
        // The tree reads the Workspace-wide Document partition and filters by scope afterwards,
        // so a page can hold no Document of the Project at all.
        return input.cursor === undefined
          ? { nodes: [], nextCursor: 'tree-page-2' }
          : { nodes: [createProjectDocumentNodeFixture('design-doc', '設計書')] }
      },
      async listPinnedVersions(input) {
        return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
      },
    }),
    fileProofing: createFileProofingStub({
      async listDeliverables() {
        return []
      },
      async listDocumentApprovals() {
        return []
      },
    }),
  })

  const { status, body } = await readDeliverablePage()

  expect(status).toBe(200)
  expect(cursors).toEqual([undefined, 'tree-page-2'])
  expect(body.deliverables.map((deliverable) => deliverable.documentId)).toEqual(['design-doc'])
  // The tree ended, so the list is complete.
  expect(body.pinnedVersionsTruncated).toBeUndefined()
})

test('reports the pinned versions the Document, page, and version budgets leave out', async () => {
  const documentNodes = Array.from(
    { length: PROJECT_DELIVERABLE_DOCUMENT_LIMIT + 1 },
    (_unused, index) => createProjectDocumentNodeFixture(`design-doc-${index}`, `設計書 ${index}`),
  )
  const fileProofing = createFileProofingStub({
    async listDeliverables() {
      return []
    },
    async listDocumentApprovals() {
      return []
    },
  })

  /**
   * Reads the deliverables with the Project's Documents served like the store does: a full first
   * page with a cursor, then the rest on the next page.
   *
   * @param nodes - Documents of the Project across both tree pages.
   * @returns The deliverables page.
   */
  const readWithTwoTreePages = async (nodes: typeof documentNodes) => {
    configureFakeProjectClients(true, { role: 'member' })
    setTestAppDependencies({
      agentRuns: new InMemoryAgentRunStore(),
      documents: createDocumentFake({
        async list(input) {
          return input.cursor === undefined
            ? { nodes: nodes.slice(0, PROJECT_DELIVERABLE_DOCUMENT_LIMIT), nextCursor: 'tree-page-2' }
            : { nodes: nodes.slice(PROJECT_DELIVERABLE_DOCUMENT_LIMIT) }
        },
        async listPinnedVersions(input) {
          return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
        },
      }),
      fileProofing,
    })
    const page = await readDeliverablePage()
    resetTestApp()
    return page
  }
  // A Document past the budget on the next tree page stops the read, and the page says so.
  const overBudget = await readWithTwoTreePages(documentNodes)
  expect(overBudget.body.deliverables).toHaveLength(PROJECT_DELIVERABLE_DOCUMENT_LIMIT)
  expect(overBudget.body.pinnedVersionsTruncated).toBe(true)
  // Exactly the budget, with an empty last page, is the whole list.
  const atBudget = await readWithTwoTreePages(documentNodes.slice(0, PROJECT_DELIVERABLE_DOCUMENT_LIMIT))
  expect(atBudget.body.deliverables).toHaveLength(PROJECT_DELIVERABLE_DOCUMENT_LIMIT)
  expect(atBudget.body.pinnedVersionsTruncated).toBeUndefined()

  // A tree that never ends costs the page budget, and the short result is not reported as complete.
  configureFakeProjectClients(true, { role: 'member' })
  const treePages: Array<string | undefined> = []
  setTestAppDependencies({
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list(input) {
        treePages.push(input.cursor)
        return { nodes: [], nextCursor: `tree-page-${treePages.length + 1}` }
      },
    }),
    fileProofing,
  })
  const pageBound = await readDeliverablePage()
  expect(treePages).toHaveLength(PROJECT_DELIVERABLE_DOCUMENT_PAGE_LIMIT)
  expect(pageBound.body.deliverables).toEqual([])
  expect(pageBound.body.pinnedVersionsTruncated).toBe(true)
  resetTestApp()

  // The store says it stopped inside one Document's history, and the page passes that on.
  configureFakeProjectClients(true, { role: 'member' })
  setTestAppDependencies({
    agentRuns: new InMemoryAgentRunStore(),
    documents: createDocumentFake({
      async list() {
        return { nodes: [createProjectDocumentNodeFixture('design-doc', '設計書')] }
      },
      async listPinnedVersions(input) {
        return {
          versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')],
          truncated: true as const,
        }
      },
    }),
    fileProofing,
  })
  const versionBound = await readDeliverablePage()
  expect(versionBound.body.deliverables).toHaveLength(1)
  expect(versionBound.body.pinnedVersionsTruncated).toBe(true)
})

test('hides pinned versions from an Enterprise role that reads files but not Documents', async () => {
  const workspaceId = 'user#demo@example.com'
  /**
   * Assigns one Enterprise custom role with the given permissions to the caller at the Project.
   *
   * @param permissions - Permissions of the custom role.
   * @returns The configured Enterprise identity client.
   */
  const createIdentity = (permissions: EnterprisePermissionId[]) => {
    const identity = new InMemoryEnterpriseIdentityClient()
    const readIdentity = identity.getSnapshot.bind(identity)
    const role: EnterpriseCustomRole = {
      workspaceId,
      roleId: 'custom:deliverables-reader',
      name: 'Deliverables reader',
      permissions,
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    }
    identity.getSnapshot = async (id) => ({
      ...await readIdentity(id),
      roleAssignments: [{
        workspaceId,
        assignmentId: 'deliverables-reader',
        principalKind: 'member',
        principalId: 'demo@example.com',
        roleId: role.roleId,
        scope: { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' },
        source: 'direct',
      }],
      customRoles: [role],
    })
    return identity
  }
  const filePermissions: EnterprisePermissionId[] = [
    'teams.read',
    'projects.read',
    'work-items.read',
    'files.read',
  ]
  const cases = [
    { permissions: filePermissions, documentIds: [] },
    { permissions: [...filePermissions, 'documents.read'], documentIds: ['design-doc'] },
    // The Document ACL ranks a write-only role as a reader, but a pinned version needs documents.read.
    { permissions: [...filePermissions, 'documents.write'], documentIds: [] },
  ] as ReadonlyArray<{
    /** Permissions of the caller's Enterprise custom role. */
    permissions: EnterprisePermissionId[]
    /** Documents whose pinned versions the page returns. */
    documentIds: readonly string[]
  }>

  for (const { permissions, documentIds } of cases) {
    configureFakeProjectClients(true, { role: 'member' })
    setTestAppDependencies({
      agentRuns: new InMemoryAgentRunStore(),
      enterpriseIdentity: createIdentity(permissions),
      documents: createDocumentFake({
        async list(input) {
          // The Document inherits the Project ACL, so it is read with the same rule as the store.
          return {
            nodes: canViewInheritedProjectDocument(input.access, 'refero')
              ? [createProjectDocumentNodeFixture('design-doc', '設計書')]
              : [],
          }
        },
        async listPinnedVersions(input) {
          return { versions: [createPinnedDocumentVersionFixture(input.documentId, 'v1.0', '2026-07-11T00:00:00.000Z')] }
        },
      }),
      fileProofing: createFileProofingStub({
        async listDeliverables(scope) {
          return scope.kind === 'project'
            ? [createDeliverableSummaryFixture('project-file', 'approved', '2026-07-10T00:00:00.000Z')]
            : []
        },
        async listDocumentApprovals() {
          return []
        },
      }),
    })

    const { status, body } = await readDeliverablePage('')

    expect(status).toBe(200)
    // The route is authorized with files.read, so the Project file is returned either way.
    expect(body.deliverables.filter((deliverable) => deliverable.kind === 'file')).toHaveLength(1)
    expect(
      body.deliverables
        .filter((deliverable) => deliverable.kind === 'document-version')
        .map((deliverable) => deliverable.documentId),
    ).toEqual([...documentIds])
    resetTestApp()
  }
})

test('requests approval of a Project file without a Work Item completion target', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const requests: Array<{ kind: string; projectId?: string; reviewerMemberKeys: string[] }> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async list() {
        const upload = createFileUploadSessionFixture()
        return {
          files: [{ ...upload.file, targetType: 'project', targetId: 'refero' }],
          approvals: [],
          capabilities: { canUpload: true, canRequestApproval: true, canGrantGuestAccess: false },
        }
      },
      async createApproval(scope, _actor, input) {
        requests.push({ kind: scope.kind, projectId: scope.projectId, reviewerMemberKeys: input.reviewerMemberKeys })
        const { issueId: _issueId, ...approval } = createApprovalRequestFixture({ projectId: 'refero' })
        return approval
      },
    }),
  })
  const request = (body: Record<string, unknown>) => app.request('/api/teams/core-team/projects/refero/approvals', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dueAt: '2099-07-20T00:00:00.000Z',
      fileId: 'file-1',
      versionId: 'version-1',
      reviewerMemberKeys: [' Sato@example.com '],
      ...body,
    }),
  })

  const rejected = await request({ completionTransition: 'done' })
  expect(rejected.status).toBe(400)
  expect(await rejected.json()).toMatchObject({ code: 'ApprovalCompletionTransitionUnsupported' })

  const response = await request({})
  expect(response.status).toBe(201)
  expect(requests).toEqual([{ kind: 'project', projectId: 'refero', reviewerMemberKeys: ['sato@example.com'] }])
})

test('accepts a Project file reviewer whose Enterprise role reads and approves files but not Work Items', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readIdentity = identity.getSnapshot.bind(identity)
  const filesOnly: EnterpriseCustomRole = {
    workspaceId, roleId: 'custom:file-reviewer', name: 'File reviewer',
    permissions: ['teams.read', 'projects.read', 'files.read', 'files.approve'],
    guestAssignable: false, revision: 1,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  }
  const projectOnly: EnterpriseCustomRole = {
    ...filesOnly, roleId: 'custom:project-only', name: 'Project only', permissions: ['teams.read', 'projects.read'],
  }
  const readOnly: EnterpriseCustomRole = {
    ...filesOnly, roleId: 'custom:file-reader', name: 'File reader',
    permissions: ['teams.read', 'projects.read', 'files.read'],
  }
  identity.getSnapshot = async (id) => ({
    ...await readIdentity(id),
    roleAssignments: [
      {
        workspaceId, assignmentId: 'file-reviewer',
        principalKind: 'member', principalId: 'sato@example.com', roleId: filesOnly.roleId,
        scope: { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' }, source: 'direct',
      },
      {
        workspaceId, assignmentId: 'project-only',
        principalKind: 'member', principalId: 'suzuki@example.com', roleId: projectOnly.roleId,
        scope: { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' }, source: 'direct',
      },
      {
        workspaceId, assignmentId: 'file-reader',
        principalKind: 'member', principalId: 'tanaka@example.com', roleId: readOnly.roleId,
        scope: { workspaceId, kind: 'project', targetId: 'refero', parentTeamId: 'core-team' }, source: 'direct',
      },
    ],
    customRoles: [filesOnly, projectOnly, readOnly],
  })
  const created: string[][] = []
  setTestAppDependencies({
    enterpriseIdentity: identity,
    fileProofing: createFileProofingStub({
      async list() {
        const upload = createFileUploadSessionFixture()
        return {
          files: [{ ...upload.file, targetType: 'project', targetId: 'refero' }],
          approvals: [],
          capabilities: { canUpload: true, canRequestApproval: true, canGrantGuestAccess: false },
        }
      },
      async createApproval(_scope, _actor, input) {
        created.push(input.reviewerMemberKeys)
        const { issueId: _issueId, ...approval } = createApprovalRequestFixture({ projectId: 'refero' })
        return approval
      },
    }),
  })
  const request = (reviewer: string) => app.request('/api/teams/core-team/projects/refero/approvals', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dueAt: '2099-07-20T00:00:00.000Z',
      fileId: 'file-1',
      versionId: 'version-1',
      reviewerMemberKeys: [reviewer],
    }),
  })

  expect((await request('sato@example.com')).status).toBe(201)
  const denied = await request('suzuki@example.com')
  expect(denied.status).toBe(409)
  expect(await denied.json()).toMatchObject({ code: 'ApprovalReviewerAccessDenied' })
  // A reviewer who reads the files but cannot record a decision is not chosen either.
  const cannotDecide = await request('tanaka@example.com')
  expect(cannotDecide.status).toBe(409)
  expect(await cannotDecide.json()).toMatchObject({ code: 'ApprovalReviewerAccessDenied' })
  expect(created).toEqual([['sato@example.com']])
})

test('offers Project file approval reviewers to an Enterprise role that cannot list Workspace members', async () => {
  configureFakeProjectClients(true, {
    role: 'member',
    workspaceRole: 'member',
    // Nobody reaches the Project through legacy membership, so only Enterprise roles decide.
    projectAccessesByMember: { 'viewer@example.com': [] },
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readIdentity = identity.getSnapshot.bind(identity)
  const reviewerRole: EnterpriseCustomRole = {
    workspaceId, roleId: 'custom:file-reviewer', name: 'File reviewer',
    permissions: ['teams.read', 'projects.read', 'files.read', 'files.approve'],
    guestAssignable: false, revision: 1,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  }
  const readOnlyRole: EnterpriseCustomRole = {
    ...reviewerRole, roleId: 'custom:file-reader', name: 'File reader',
    permissions: ['teams.read', 'projects.read', 'files.read'],
  }
  /** Builds a Project-scoped role assignment of one member. */
  const assignment = (memberKey: string, roleId: EnterpriseCustomRole['roleId']) => ({
    workspaceId, assignmentId: `${memberKey}-${roleId}`,
    principalKind: 'member' as const, principalId: memberKey, roleId,
    scope: { workspaceId, kind: 'project' as const, targetId: 'refero', parentTeamId: 'core-team' },
    source: 'direct' as const,
  })
  identity.getSnapshot = async (id) => ({
    ...await readIdentity(id),
    roleAssignments: [
      assignment('demo@example.com', reviewerRole.roleId),
      assignment('sato@example.com', reviewerRole.roleId),
      assignment('suzuki@example.com', readOnlyRole.roleId),
    ],
    customRoles: [reviewerRole, readOnlyRole],
  })
  setTestAppDependencies({ enterpriseIdentity: identity })

  // The signed-in reviewer holds no `members.read`, so the Workspace access snapshot is refused.
  const snapshot = await app.request('/api/workspace/access', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(snapshot.status).toBe(403)

  const response = await app.request(
    '/api/teams/core-team/projects/refero/approvals/reviewer-candidates',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(200)
  // Only the members who can read and approve the Project's files, never the whole member list.
  expect(await response.json()).toEqual({
    reviewers: [
      { memberKey: 'demo@example.com', email: 'demo@example.com', name: 'Demo User' },
      { memberKey: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子' },
    ],
  })
})

test('offers Work Item file approval reviewers to an Enterprise role that cannot list Workspace members', async () => {
  configureFakeProjectClients(true, {
    role: 'member',
    workspaceRole: 'member',
    additionalActiveMemberKeys: ['tanaka@example.com'],
    // Nobody reaches the Project through legacy membership, so only Enterprise roles decide.
    projectAccessesByMember: { 'viewer@example.com': [], 'tanaka@example.com': [] },
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readIdentity = identity.getSnapshot.bind(identity)
  const requesterRole: EnterpriseCustomRole = {
    workspaceId, roleId: 'custom:work-item-editor', name: 'Work Item editor',
    permissions: ['teams.read', 'projects.read', 'work-items.read', 'work-items.write', 'files.read', 'files.write', 'files.approve'],
    guestAssignable: false, revision: 1,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  }
  const reviewerRole: EnterpriseCustomRole = {
    ...requesterRole, roleId: 'custom:work-item-reviewer', name: 'Work Item reviewer',
    permissions: ['teams.read', 'projects.read', 'work-items.read', 'files.read', 'files.approve'],
  }
  const fileOnlyRole: EnterpriseCustomRole = {
    ...requesterRole, roleId: 'custom:file-reviewer', name: 'File reviewer',
    permissions: ['teams.read', 'projects.read', 'files.read', 'files.approve'],
  }
  const cannotDecideRole: EnterpriseCustomRole = {
    ...requesterRole, roleId: 'custom:work-item-reader', name: 'Work Item reader',
    permissions: ['teams.read', 'projects.read', 'work-items.read', 'files.read'],
  }
  /** Builds a Project-scoped role assignment of one member. */
  const assignment = (memberKey: string, roleId: EnterpriseCustomRole['roleId']) => ({
    workspaceId, assignmentId: `${memberKey}-${roleId}`,
    principalKind: 'member' as const, principalId: memberKey, roleId,
    scope: { workspaceId, kind: 'project' as const, targetId: 'refero', parentTeamId: 'core-team' },
    source: 'direct' as const,
  })
  identity.getSnapshot = async (id) => ({
    ...await readIdentity(id),
    roleAssignments: [
      assignment('demo@example.com', requesterRole.roleId),
      assignment('sato@example.com', reviewerRole.roleId),
      assignment('suzuki@example.com', fileOnlyRole.roleId),
      assignment('tanaka@example.com', cannotDecideRole.roleId),
    ],
    customRoles: [requesterRole, reviewerRole, fileOnlyRole, cannotDecideRole],
  })
  setTestAppDependencies({ enterpriseIdentity: identity })

  // The signed-in requester holds no `members.read`, so the Workspace access snapshot is refused.
  const snapshot = await app.request('/api/workspace/access', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(snapshot.status).toBe(403)

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/approvals/reviewer-candidates',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(200)
  // A reviewer sees the Work Item and records a decision, so a member who reads only files, or
  // who reads the Work Item but cannot approve, is left out.
  expect(await response.json()).toEqual({
    reviewers: [
      { memberKey: 'demo@example.com', email: 'demo@example.com', name: 'Demo User' },
      { memberKey: 'sato@example.com', email: 'sato@example.com', name: '佐藤 花子' },
    ],
  })
})

test('refuses Work Item file approval reviewer candidates to a requester who cannot write files', async () => {
  configureFakeProjectClients(true, { role: 'manager', workspaceRole: 'guest' })

  const response = await app.request(
    '/api/teams/core-team/issues/issue-1/approvals/reviewer-candidates',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code: 'FileWriteDenied' })
})

/**
 * Reads a reviewer candidates page response, validating the fields the assertions read.
 *
 * @param response - Reviewer candidates response.
 * @returns The member keys of the page and its cursor.
 * @throws Error when the body does not have the page's shape.
 */
async function readReviewerCandidatePageJson(response: Response) {
  const body: unknown = await response.json()
  if (!isJsonObject(body) || !Array.isArray(body.reviewers)) throw new Error('Expected a reviewer page.')
  const rows: unknown[] = body.reviewers
  const reviewers = rows.filter((row): row is { memberKey: string } =>
    isJsonObject(row) && typeof row.memberKey === 'string')
  if (reviewers.length !== rows.length) throw new Error('Expected every reviewer to have a member key.')
  if (body.nextCursor !== undefined && typeof body.nextCursor !== 'string') throw new Error('Expected a string cursor.')
  return { reviewers, ...(typeof body.nextCursor === 'string' ? { nextCursor: body.nextCursor } : {}) }
}

test('pages Project file approval reviewer candidates past the member scan bound', async () => {
  // 120 more members put the only other reviewer past the first page of 100 checked members.
  const fillerMemberKeys = Array.from({ length: 120 }, (_, index) => `member-${String(index).padStart(3, '0')}@example.com`)
  configureFakeProjectClients(true, {
    role: 'member',
    workspaceRole: 'member',
    additionalActiveMemberKeys: [...fillerMemberKeys, 'zz-late@example.com'],
    projectAccessesByMember: Object.fromEntries(
      [...fillerMemberKeys, 'zz-late@example.com', 'viewer@example.com', 'sato@example.com', 'suzuki@example.com'].map((memberKey) => [memberKey, []]),
    ),
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readIdentity = identity.getSnapshot.bind(identity)
  const reviewerRole: EnterpriseCustomRole = {
    workspaceId, roleId: 'custom:file-reviewer', name: 'File reviewer',
    permissions: ['teams.read', 'projects.read', 'files.read', 'files.approve'],
    guestAssignable: false, revision: 1,
    createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z',
  }
  identity.getSnapshot = async (id) => ({
    ...await readIdentity(id),
    roleAssignments: ['demo@example.com', 'zz-late@example.com'].map((memberKey) => ({
      workspaceId, assignmentId: memberKey,
      principalKind: 'member' as const, principalId: memberKey, roleId: reviewerRole.roleId,
      scope: { workspaceId, kind: 'project' as const, targetId: 'refero', parentTeamId: 'core-team' },
      source: 'direct' as const,
    })),
    customRoles: [reviewerRole],
  })
  setTestAppDependencies({ enterpriseIdentity: identity })
  /**
   * Reads one page of the reviewer candidates.
   *
   * @param query - Query string of the request.
   * @returns The response.
   */
  const read = (query: string) => app.request(
    `/api/teams/core-team/projects/refero/approvals/reviewer-candidates${query}`,
    { headers: { Authorization: 'Bearer test-token' } },
  )

  const first = await read('')
  expect(first.status).toBe(200)
  const firstBody = await readReviewerCandidatePageJson(first)
  expect(firstBody.reviewers.map(({ memberKey }) => memberKey)).toEqual(['demo@example.com'])
  // The cursor is a position in the member list plus a fingerprint of that list, so it names no member.
  expect(firstBody.nextCursor).toMatch(/^100\.[0-9a-f]{16}$/)

  const second = await read(`?cursor=${firstBody.nextCursor}`)
  expect(second.status).toBe(200)
  expect(await second.json()).toEqual({
    reviewers: [{ memberKey: 'zz-late@example.com', email: 'zz-late@example.com' }],
  })

  expect((await read('?cursor=member-001%40example.com')).status).toBe(400)
  expect((await read('?cursor=100')).status).toBe(400)
  // A cursor issued for another member list is refused instead of skipping members.
  const changed = await read('?cursor=100.0000000000000000')
  expect(changed.status).toBe(409)
  expect(await changed.json()).toMatchObject({ code: 'ReviewerCandidatesChanged' })
})

test('refuses Project file approval reviewer candidates without Project file access', async () => {
  configureFakeProjectClients(true, {
    role: 'viewer',
    projectAccesses: [{ projectId: 'other-project', role: 'viewer' }],
  })

  const response = await app.request(
    '/api/teams/core-team/projects/refero/approvals/reviewer-candidates',
    { headers: { Authorization: 'Bearer test-token' } },
  )

  expect(response.status).toBe(403)
})

test('keeps Project file approvals in the reviewer Inbox only while the Project is readable', async () => {
  const { issueId: _issueId, ...projectApproval } = createApprovalRequestFixture({ projectId: 'refero' })
  for (const [hasAccess, expectedIds] of [[true, ['approval-1']], [false, []]] as const) {
    configureFakeProjectClients(hasAccess, { role: 'viewer' })
    setTestAppDependencies({
      fileProofing: createFileProofingStub({
        async listReviewerApprovals() {
          return { approvals: [projectApproval] }
        },
      }),
    })

    const response = await app.request('/api/approvals/reviewer', {
      headers: { Authorization: 'Bearer test-token' },
    })

    expect(response.status).toBe(200)
    const body = await response.json() as { approvals: Array<{ id: string }> }
    expect(body.approvals.map((approval) => approval.id)).toEqual([...expectedIds])
    resetTestApp()
  }
})

test('routes annotation resolve, reopen, and delete to the authorized file scope', async () => {
  configureFakeProjectClients(true, { role: 'member' })
  const calls: Array<{ action: string; kind: string; annotationId: string; resolved?: boolean }> = []
  setTestAppDependencies({
    fileProofing: createFileProofingStub({
      async setAnnotationResolution(scope, _actor, fileId, versionId, annotationId, resolved) {
        calls.push({ action: 'resolution', kind: scope.kind, annotationId, resolved })
        return {
          id: annotationId,
          fileId,
          versionId,
          anchor: { kind: 'image', x: 0.5, y: 0.5 },
          bodyMarkdown: 'Fix this.',
          authorMemberKey: 'demo@example.com',
          createdAt: '2026-07-12T00:00:00.000Z',
          ...(resolved ? { resolvedAt: '2026-07-13T00:00:00.000Z' } : {}),
          capabilities: { canResolve: true, canDelete: true },
        }
      },
      async deleteAnnotation(scope, _actor, _fileId, _versionId, annotationId) {
        calls.push({ action: 'delete', kind: scope.kind, annotationId })
      },
    }),
  })
  const base = '/api/teams/core-team/projects/refero/files/file-1/versions/version-1/annotations/annotation-1'

  const resolved = await app.request(`${base}/resolve`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(resolved.status).toBe(200)
  expect(await resolved.json()).toMatchObject({ annotation: { resolvedAt: '2026-07-13T00:00:00.000Z' } })
  const reopened = await app.request(
    '/api/teams/core-team/issues/issue-1/files/file-1/versions/version-1/annotations/annotation-1/reopen',
    { method: 'POST', headers: { Authorization: 'Bearer test-token' } },
  )
  expect(reopened.status).toBe(200)
  const deleted = await app.request(base, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(deleted.status).toBe(204)
  expect(calls).toEqual([
    { action: 'resolution', kind: 'project', annotationId: 'annotation-1', resolved: true },
    { action: 'resolution', kind: 'work-item', annotationId: 'annotation-1', resolved: false },
    { action: 'delete', kind: 'project', annotationId: 'annotation-1' },
  ])
})
