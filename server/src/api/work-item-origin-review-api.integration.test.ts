import { afterEach, expect, test } from 'bun:test'
import {
  createDefaultUnscheduledWorkItemSchedule,
  type EnterprisePermissionId,
  type EnterpriseRoleAssignment,
} from '@mukuroji/contracts'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import { createApiTestHarness } from './test-support/api-test-harness'

const {
  app,
  configureFakeProjectClients,
  createTeamIssuesFake,
  getTestAppDependencies,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

/**
 * Sends a Web Work Item update.
 *
 * @param body - Update fields.
 * @param expectedRevision - Revision the caller read.
 * @returns The response.
 */
function patchWorkItem(body: Record<string, unknown>, expectedRevision = 1) {
  return app.request('/api/teams/core-team/issues/onboarding-friction', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, expectedRevision }),
  })
}

/**
 * Records the check each Work Item update hands to persistence.
 *
 * @returns The `originReview` of each update, `undefined` for an update without one.
 */
function captureOriginReviews() {
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const reviews: unknown[] = []
  setTestAppDependencies({
    teamIssues: createTeamIssuesFake({
      /**
       * Reads the Work Item from the shared fake so the route sees the configured origin.
       *
       * @param args - The detail lookup arguments the route passes.
       * @returns The Work Item detail from the shared fake.
       */
      async getTeamIssueDetail(...args) {
        return teamIssues.getTeamIssueDetail(...args)
      },
      /**
       * Records the check in the update, then saves it through the shared fake.
       *
       * @param directoryId - The Workspace directory of the Work Item.
       * @param teamId - The Team that owns the Work Item.
       * @param issueId - The Work Item being updated.
       * @param input - The update the route hands to persistence.
       * @param rest - The remaining update arguments, passed through unchanged.
       * @returns The result of the shared fake's update.
       */
      async updateTeamIssue(directoryId, teamId, issueId, input, ...rest) {
        reviews.push(input.originReview)
        return teamIssues.updateTeamIssue(directoryId, teamId, issueId, input, ...rest)
      },
    }),
  })
  return reviews
}

test('records the signed-in person who checked external text', async () => {
  configureFakeProjectClients(true, { detailOrigin: { kind: 'external-request', channel: 'form' } })
  const reviews = captureOriginReviews()

  const before = Date.now()
  const response = await patchWorkItem({ originReviewed: true })
  const after = Date.now()

  expect(response.status).toBe(200)
  expect(reviews).toEqual([{ reviewedBy: 'demo@example.com', reviewedAt: expect.any(String) }])
  const [review] = reviews
  const reviewedAt = typeof review === 'object' && review !== null && 'reviewedAt' in review ? review.reviewedAt : undefined
  expect(typeof reviewedAt === 'string' && reviewedAt.endsWith('Z')).toBe(true)
  const reviewedTime = Date.parse(String(reviewedAt))
  expect(reviewedTime).toBeGreaterThanOrEqual(before)
  expect(reviewedTime).toBeLessThanOrEqual(after)
})

test('rejects a check of text the person did not read and a malformed check', async () => {
  configureFakeProjectClients(true, { detailOrigin: { kind: 'imported', channel: 'webhook' } })
  const reviews = captureOriginReviews()

  expect((await patchWorkItem({ originReviewed: true }, 7)).status).toBe(409)
  expect((await patchWorkItem({ originReviewed: 'yes' })).status).toBe(400)
  // The check covers the saved text, so it cannot also change that text.
  expect((await patchWorkItem({ originReviewed: true, title: 'Rewritten request' })).status).toBe(400)
  expect((await patchWorkItem({ originReviewed: true, description: 'Rewritten body' })).status).toBe(400)
  expect(reviews).toEqual([])
})

/**
 * Sends a Web Work Item create that duplicates `onboarding-friction`, or names the given source.
 *
 * @param duplicateOf - Source the create names.
 * @param assignedProjectId - Project of the new Work Item; undefined for a Team-owned one.
 * @returns The response.
 */
function createDuplicate(
  duplicateOf: unknown = { teamId: 'core-team', workItemId: 'onboarding-friction' },
  assignedProjectId: string | undefined = 'refero',
) {
  return app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Copied request',
      ...(assignedProjectId ? { assignedProjectId } : {}),
      assigneeUserId: 'demo@example.com',
      schedule: createDefaultUnscheduledWorkItemSchedule(),
      priority: 'medium',
      duplicateOf,
    }),
  })
}

/**
 * Records the external origin each Work Item create hands to persistence.
 *
 * @returns The `importedOrigin` of each create, `undefined` for a create without one.
 */
function captureCreatedOrigins() {
  const teamIssues = getTestAppDependencies().workItems.teamIssues
  const origins: unknown[] = []
  setTestAppDependencies({
    teamIssues: createTeamIssuesFake({
      /**
       * Reads the Work Item from the shared fake so the route sees the configured origin.
       *
       * @param args - The detail lookup arguments the route passes.
       * @returns The Work Item detail from the shared fake.
       */
      async getTeamIssueDetail(...args) {
        return teamIssues.getTeamIssueDetail(...args)
      },
      /**
       * Records the origin of the create, then saves it through the shared fake.
       *
       * @param directoryId - The Workspace directory of the Work Item.
       * @param teamId - The Team that owns the Work Item.
       * @param input - The create the route hands to persistence.
       * @param rest - The remaining create arguments, passed through unchanged.
       * @returns The result of the shared fake's create.
       */
      async createTeamIssue(directoryId, teamId, input, ...rest) {
        origins.push(input.importedOrigin)
        return teamIssues.createTeamIssue(directoryId, teamId, input, ...rest)
      },
    }),
  })
  return origins
}

test('keeps the external origin of a duplicated Work Item without its check', async () => {
  configureFakeProjectClients(true, {
    detailOrigin: {
      kind: 'external-request',
      channel: 'form',
      review: { reviewedBy: 'lead@example.com', reviewedAt: '2026-12-01T00:00:00.000Z' },
    },
  })
  const origins = captureCreatedOrigins()

  expect((await createDuplicate()).status).toBe(201)
  expect(origins).toEqual([{ kind: 'external-request', channel: 'form' }])
})

test('stores no origin for a duplicate of a member\'s Work Item and rejects a malformed source', async () => {
  configureFakeProjectClients(true)
  const origins = captureCreatedOrigins()

  expect((await createDuplicate()).status).toBe(201)
  expect((await createDuplicate({ teamId: 'core-team' })).status).toBe(400)
  expect((await createDuplicate({ teamId: 'core-team', workItemId: 'onboarding-friction', origin: 'member' })).status).toBe(400)
  expect(origins).toEqual([undefined])
})

test('refuses a duplicate of a Work Item that does not exist', async () => {
  configureFakeProjectClients(true)
  const creates: unknown[] = []
  setTestAppDependencies({
    teamIssues: createTeamIssuesFake({
      /**
       * Reports every Work Item as missing.
       *
       * @returns Never; it always rejects.
       */
      async getTeamIssueDetail() {
        throw { status: 404, code: 'TeamIssueNotFound', message: 'Issue was not found.' }
      },
      /**
       * Records a create that should not happen.
       *
       * @param args - The create arguments.
       * @returns Never; the test fails if it is called.
       */
      async createTeamIssue(...args) {
        creates.push(args)
        throw new Error('A duplicate of a missing Work Item must not be created.')
      },
    }),
  })

  const response = await createDuplicate({ teamId: 'core-team', workItemId: 'deleted-request' })
  expect(response.status).toBe(404)
  expect(await response.json()).toMatchObject({ code: 'WorkItemDuplicateSourceNotFound' })
  expect(creates).toEqual([])

  // A source in a Team the creator cannot read answers the same, so it tells nothing about it.
  const hidden = await createDuplicate({ teamId: 'unknown-team', workItemId: 'onboarding-friction' })
  expect(hidden.status).toBe(404)
  expect(await hidden.json()).toMatchObject({ code: 'WorkItemDuplicateSourceNotFound' })
  expect(creates).toEqual([])
})

/** One custom role assigned to the signed-in member. */
type TestRoleGrant = {
  /** Custom role ID. */
  roleId: `custom:${string}`
  /** Permissions of the role. */
  permissions: EnterprisePermissionId[]
  /** Team the role is assigned on. */
  teamId: string
}

/**
 * Creates an Enterprise identity whose only grants are the given Team-scoped custom roles.
 *
 * @param workspaceId - Workspace of the grants.
 * @param grants - Roles assigned to the signed-in member.
 * @returns The identity client.
 */
async function createTeamRoleIdentity(workspaceId: string, grants: readonly TestRoleGrant[]) {
  const identity = new InMemoryEnterpriseIdentityClient()
  const now = '2026-12-21T00:00:00.000Z'
  for (const grant of grants) {
    await identity.putCustomRole({
      workspaceId,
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
    get(target, property) {
      if (property === 'getSnapshot') {
        return async (requestedWorkspaceId: string) => {
          const snapshot = await target.getSnapshot(requestedWorkspaceId)
          const roleAssignments = grants.map((grant): EnterpriseRoleAssignment => ({
            workspaceId,
            assignmentId: `${grant.roleId}-assignment`,
            principalKind: 'member',
            principalId: 'demo@example.com',
            roleId: grant.roleId,
            scope: { workspaceId, kind: 'team', targetId: grant.teamId },
            source: 'direct',
          }))
          return { ...snapshot, roleAssignments }
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

test('duplicates a Work Item from another Team that an Enterprise role lets the creator read', async () => {
  const workspaceId = 'workspace-origin-duplicate'
  configureFakeProjectClients(false, {
    directoryId: workspaceId,
    workspaceRole: 'admin',
    projectAccesses: [],
    additionalTeams: [{ id: 'intake-team', name: 'Intake', projects: [] }],
    unassignedIssue: true,
    detailOrigin: { kind: 'imported', channel: 'chat' },
  })
  const origins = captureCreatedOrigins()
  const writer: TestRoleGrant = {
    roleId: 'custom:core-writer',
    permissions: ['teams.read', 'teams.write', 'work-items.read', 'work-items.write'],
    teamId: 'core-team',
  }
  setTestAppDependencies({
    enterpriseIdentity: await createTeamRoleIdentity(workspaceId, [
      writer,
      { roleId: 'custom:intake-reader', permissions: ['teams.read', 'work-items.read'], teamId: 'intake-team' },
    ]),
  })

  // The source Team has no Projects, so only its own teams.read and work-items.read admit it.
  expect((await createDuplicate({ teamId: 'intake-team', workItemId: 'chat-request' }, undefined)).status).toBe(201)
  expect(origins).toEqual([{ kind: 'imported', channel: 'chat' }])

  // Without work-items.read on the source Team, the source reads as missing.
  setTestAppDependencies({
    enterpriseIdentity: await createTeamRoleIdentity(workspaceId, [
      writer,
      { roleId: 'custom:intake-team-only', permissions: ['teams.read'], teamId: 'intake-team' },
    ]),
  })
  const denied = await createDuplicate({ teamId: 'intake-team', workItemId: 'chat-request' }, undefined)
  expect(denied.status).toBe(404)
  expect(await denied.json()).toMatchObject({ code: 'WorkItemDuplicateSourceNotFound' })
  expect(origins).toHaveLength(1)
})
