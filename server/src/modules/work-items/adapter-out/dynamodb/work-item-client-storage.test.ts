// Runs the real Work Item adapter against a real store: the PostgreSQL compat layer by default,
// or Floci with MUKUROJI_DYNAMODB_TEST_BACKEND=floci, so both answer the same expectations.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { DeleteTableCommand } from '@aws-sdk/client-dynamodb'
import { createDefaultDueDateWorkItemSchedule } from '@mukuroji/contracts'
import {
  openDynamoDbTestBackend,
  type DynamoDbTestBackend,
} from '../../../../infrastructure/onprem/dynamodb-compat/dynamodb-test-backend'
import { createMutationAuditContext } from '../../../audit/audit'
import { DynamoDbTeamIssuesClient } from './work-item-client'

const WORKSPACE_ID = 'workspace-944'
const TEAM_ID = 'core-team'
const ACTOR = 'sato@example.com'

let backend: DynamoDbTestBackend
let client: DynamoDbTeamIssuesClient

beforeAll(async () => {
  backend = await openDynamoDbTestBackend()
  client = new DynamoDbTeamIssuesClient(
    `${backend.tablePrefix}work-items`,
    `${backend.tablePrefix}work-item-events`,
    backend.documentClient,
    backend.client,
    true,
    `${backend.tablePrefix}audit-events`,
    // No Planning table here, also when PLANNING_TABLE_NAME is set for the app.
    '',
  )
})

afterAll(async () => {
  try {
    for (const table of ['work-items', 'work-item-events', 'audit-events']) {
      await backend.client.send(new DeleteTableCommand({ TableName: `${backend.tablePrefix}${table}` })).catch(() => undefined)
    }
  } finally {
    await backend.close()
  }
})

/**
 * Builds the audit context the API handler passes with a mutation.
 *
 * @param requestId - Request identifier, also used as the idempotency key.
 * @param method - HTTP method of the request.
 * @returns The audit context.
 */
function auditContext(requestId: string, method: 'POST' | 'PATCH') {
  return createMutationAuditContext({
    workspaceId: WORKSPACE_ID,
    actor: { id: ACTOR, kind: 'user' },
    idempotencyKey: requestId,
    occurredAt: new Date().toISOString(),
    request: { method, path: `/api/teams/${TEAM_ID}/issues` },
    source: { kind: 'api', requestId },
  })
}

/**
 * Creates a Work Item the way the create API does after validating its input.
 *
 * @param title - Work Item title.
 * @returns The create result.
 */
function createWorkItem(title: string) {
  return client.createTeamIssue(
    WORKSPACE_ID,
    TEAM_ID,
    {
      title,
      assigneeUserId: ACTOR,
      schedule: createDefaultDueDateWorkItemSchedule('2026-12-24'),
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
    },
    ACTOR,
    auditContext(`create-${title}`, 'POST'),
  )
}

test('creates Work Items with distinct keys, lists them in order, and updates one under its revision', async () => {
  const created = await Promise.all(['Plan the launch', 'Write the guide', 'Ship it'].map(createWorkItem))
  const keys = created.map((result) => result.issue.key)
  expect(new Set(keys).size).toBe(3)

  const listed = await client.getTeamIssues(WORKSPACE_ID, TEAM_ID)
  expect(listed.issues.map((issue) => issue.title).sort()).toEqual(['Plan the launch', 'Ship it', 'Write the guide'])
  const page = await client.getTeamIssuePage(WORKSPACE_ID, TEAM_ID, { limit: 2, maxEvaluatedRows: 10 })
  const nextPage = await client.getTeamIssuePage(WORKSPACE_ID, TEAM_ID, {
    limit: 2,
    maxEvaluatedRows: 10,
    ...(page.nextPosition ? { startAfter: page.nextPosition } : {}),
  })
  expect([...page.issues, ...nextPage.issues].map((issue) => issue.id).sort())
    .toEqual(created.map((result) => result.issue.id).sort())

  const target = created[0]?.issue
  if (!target) throw new Error('No Work Item was created')
  const updated = await client.updateTeamIssue(
    WORKSPACE_ID,
    TEAM_ID,
    target.id,
    { expectedRevision: target.revision, title: 'Plan the launch party', priority: 'high' },
    ACTOR,
    auditContext('update-1', 'PATCH'),
  )
  expect(updated.issue).toMatchObject({ title: 'Plan the launch party', priority: 'high', revision: target.revision + 1 })

  await expect(client.updateTeamIssue(
    WORKSPACE_ID,
    TEAM_ID,
    target.id,
    { expectedRevision: target.revision, title: 'Stale write' },
    ACTOR,
    auditContext('update-2', 'PATCH'),
  )).rejects.toMatchObject({ status: 409 })

  const detail = await client.getTeamIssueDetail(WORKSPACE_ID, TEAM_ID, target.id, { consistentIssueRead: true })
  expect(detail.issue).toMatchObject({ title: 'Plan the launch party', revision: target.revision + 1 })
  expect(detail.activity.length).toBeGreaterThanOrEqual(2)
})
