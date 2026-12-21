import { afterEach, expect, test } from 'bun:test'
import { createDefaultUnscheduledWorkItemSchedule } from '@mukuroji/contracts'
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
 * @returns The response.
 */
function createDuplicate(duplicateOf: unknown = { teamId: 'core-team', workItemId: 'onboarding-friction' }) {
  return app.request('/api/teams/core-team/issues', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Copied request',
      assignedProjectId: 'refero',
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
