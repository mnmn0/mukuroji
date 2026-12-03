import type { PrecedentSearchResponse } from '@mukuroji/contracts'
import { afterEach, expect, test } from 'bun:test'
import { createApiTestHarness } from './test-support/api-test-harness'

const { app, configureFakeProjectClients, resetTestApp } = createApiTestHarness()

afterEach(() => {
  resetTestApp()
})

/**
 * Sends an authenticated JSON request.
 *
 * @param path - Request path.
 * @param method - HTTP method.
 * @param body - JSON body, if any.
 * @returns The response.
 */
function request(path: string, method: string, body: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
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
    href: '/projects/refero/issues?teamId=core-team',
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
