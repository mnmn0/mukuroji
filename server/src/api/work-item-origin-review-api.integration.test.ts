import { afterEach, expect, test } from 'bun:test'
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
