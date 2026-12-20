import {
  createApiTestHarness,
} from '../../../../api/test-support/api-test-harness'
const {
  resetTestApp,
  withTestEnvironment,
} = createApiTestHarness()
import {
  createWorkItemNotificationCandidates,
  createContributorNotificationCandidates,
  DynamoDbTeamIssuesClient,
  type ExpectedWorkItemGeneration,
} from './work-item-client'
import { withWorkItemKeyCounter } from '../../../../api/test-support/work-item-key-allocation'
import {
  createMutationAuditContext,
} from '../../../audit/audit'
import { ProjectDataError } from '../../../directory'
import { createWorkItemNotificationScheduleShard } from '../../work-item-notification-schedule-index'
import {
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb'
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import { bindPlanningRevisionFenceBarrierDocumentClient } from '../../../../infrastructure/runtime/planning-revision-fence-barrier'
import type {
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import {
  afterEach,
  expect,
  spyOn,
  test,
} from 'bun:test'
import {
  WORK_ITEM_SCHEMA_VERSION,
  createSearchWorkItemTypeKey,
  type DueDateWorkItemSchedule,
  type TriageEntry,
  type WorkItemContributorAssignment,
} from '@mukuroji/contracts'

afterEach(() => {
  resetTestApp()
})

/**
 * Reads the Work Item ID a fake GetCommand asks for, so a fake can answer only for the Work Item
 * it holds and report other IDs (such as a new Work Item's candidate ID) as absent.
 *
 * @param command - Command sent to the fake document client.
 * @returns The requested `issueId`, or `undefined` when the command has none.
 */
function readGetCommandIssueId(command: { input: Record<string, unknown> }): unknown {
  const key = command.input.Key
  return typeof key === 'object' && key !== null ? Reflect.get(key, 'issueId') : undefined
}

/** Creates a canonical deadline-only schedule for DynamoDB Work Item fixtures. */
function createDueDateSchedule(dueDate: string): DueDateWorkItemSchedule {
  return {
    calendarPolicy: {
      holidays: [],
      timeZone: 'UTC',
      workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
    },
    dueDate,
    mode: 'due-date',
  }
}

/**
 * Creates one strict persisted Work Item used by schedule cascade transaction tests.
 *
 * @param teamId - Owning Team identifier.
 * @param issueId - Team-local Work Item identifier.
 * @returns Canonical DynamoDB fixture row at revision one.
 */
function createScheduleCascadeIssue(teamId: string, issueId: string) {
  return {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: `workspace-1#team#${teamId}`,
    directoryProjectId: 'workspace-1#project#refero',
    teamId,
    assignedProjectId: 'refero',
    issueId,
    sortOrder: 10,
    title: `Cascade ${issueId}`,
    assigneeUserId: 'demo@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
}

/** Creates a full-visibility Triage source containing secrets that must not cross the merge. */
function createDuplicateContextEntry(overrides: Partial<TriageEntry> = {}): TriageEntry {
  return {
    schemaVersion: 1,
    id: 'triage-context-1',
    workspaceId: 'workspace-1',
    source: {
      kind: 'email',
      sourceId: 'provider-secret-source-id',
      provider: 'provider-secret-name',
      containerId: 'provider-secret-mailbox',
      messageId: 'provider-secret-message',
    },
    sourcePreview: {
      title: 'Sensitive customer subject',
      body: 'Sensitive customer body that must not be copied.',
      channelLabel: 'Restricted support mailbox',
      permalink: 'https://provider.example/private/message',
      attachmentCount: 2,
      commentCount: 3,
      watcherCount: 4,
      sanitized: true,
      truncated: false,
    },
    requester: {
      displayName: 'Private Requester',
      email: 'private-requester@example.com',
      externalId: 'provider-secret-requester',
      guest: true,
    },
    receivedAt: '2026-08-08T00:00:00.000Z',
    lastActivityAt: '2026-08-08T01:00:00.000Z',
    state: 'pending',
    routing: { reason: 'Private routing reason', candidates: [] },
    teamId: 'core',
    permission: {
      visibility: 'full',
      canReply: true,
      guestVisible: false,
      checkedAt: '2026-08-08T01:00:00.000Z',
    },
    retention: { expiresAt: '2026-09-08T00:00:00.000Z' },
    capabilities: {
      canAssign: true,
      canAcceptCreate: true,
      canAcceptLink: true,
      canMarkDuplicate: true,
      canDecline: true,
      canSnooze: true,
      canRequestInformation: true,
      canReply: true,
      canViewInternalContext: true,
    },
    events: [{
      id: 'triage-created-context-1',
      type: 'created',
      actorId: 'provider-secret-actor',
      summary: 'A provider-secret-free source event summary.',
      createdAt: '2026-08-08T00:00:00.000Z',
    }],
    revision: 2,
    createdAt: '2026-08-08T00:00:00.000Z',
    updatedAt: '2026-08-08T01:00:00.000Z',
    ...overrides,
  }
}

/** Checks a mock AWS command fragment before reading nested transaction values. */
function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads the Work Item put item from a captured DynamoDB transaction. */
function readTransactionPutItem(
  input: Record<string, unknown>,
  tableName: string,
): Record<string, unknown> | undefined {
  const transactItems = input.TransactItems
  if (!Array.isArray(transactItems)) {
    return undefined
  }
  for (const transactItem of transactItems) {
    if (!isUnknownRecord(transactItem) || !isUnknownRecord(transactItem.Put)) {
      continue
    }
    if (
      transactItem.Put.TableName === tableName &&
      isUnknownRecord(transactItem.Put.Item)
    ) {
      return structuredClone(transactItem.Put.Item)
    }
  }
  return undefined
}

/** Reads the Work Item update expression values from a captured DynamoDB transaction. */
function readTransactionUpdateValues(
  input: Record<string, unknown>,
  tableName: string,
): Record<string, unknown> | undefined {
  const transactItems = input.TransactItems
  if (!Array.isArray(transactItems)) {
    return undefined
  }
  for (const transactItem of transactItems) {
    if (!isUnknownRecord(transactItem) || !isUnknownRecord(transactItem.Update)) {
      continue
    }
    if (
      transactItem.Update.TableName === tableName &&
      isUnknownRecord(transactItem.Update.ExpressionAttributeValues)
    ) {
      return structuredClone(transactItem.Update.ExpressionAttributeValues)
    }
  }
  return undefined
}

test('DynamoDB Work Item list clients stop pagination at the requested read limit', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const canonicalWorkItem = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryTeamId: 'user#demo@example.com#team#core-team',
    directoryProjectId: 'user#demo@example.com#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'wireframe',
    sortOrder: 10,
    title: 'Wireframe',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return {
        Items: [canonicalWorkItem],
        LastEvaluatedKey: { more: true },
      }
    },
  } as unknown as DynamoDBDocumentClient
  const workItemsClient = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await workItemsClient.getTeamIssues('user#demo@example.com', 'core-team', { limit: 1 })
  await workItemsClient.getProjectIssues('user#demo@example.com', 'refero', { limit: 1 })

  expect(sentInputs).toHaveLength(2)
  expect(sentInputs.map((input) => input.Limit)).toEqual([1, 1])
})

test('DynamoDB local bootstrap accepts a Team Issue event table without secondary indexes', async () => {
  await withTestEnvironment({ DYNAMODB_ENDPOINT: 'http://localhost:8000' }, async () => {
    let updateCalls = 0
    const dynamoDbClient = {
      async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
        if (command.constructor.name === 'CreateTableCommand') {
          throw Object.assign(new Error('Table already exists.'), {
            name: 'ResourceInUseException',
          })
        }
        if (command.constructor.name === 'UpdateTableCommand') {
          updateCalls += 1
          return {}
        }
        if (command.constructor.name !== 'DescribeTableCommand') {
          throw new Error(`Unexpected DynamoDB command: ${command.constructor.name}`)
        }

        if (command.input.TableName === 'WorkItemsTable') {
          return {
            Table: {
              TableStatus: 'ACTIVE',
              KeySchema: [
                { AttributeName: 'directoryTeamId', KeyType: 'HASH' },
                { AttributeName: 'issueId', KeyType: 'RANGE' },
              ],
              GlobalSecondaryIndexes: [
                {
                  IndexName: 'TeamIssueSortOrderIndex',
                  KeySchema: [
                    { AttributeName: 'directoryTeamId', KeyType: 'HASH' },
                    { AttributeName: 'sortOrder', KeyType: 'RANGE' },
                  ],
                },
                {
                  IndexName: 'AssignedProjectIssueIndex',
                  KeySchema: [
                    { AttributeName: 'directoryProjectId', KeyType: 'HASH' },
                    { AttributeName: 'sortOrder', KeyType: 'RANGE' },
                  ],
                },
                {
                  IndexName: 'TeamIssueUpdatedAtIndex',
                  KeySchema: [
                    { AttributeName: 'directoryTeamId', KeyType: 'HASH' },
                    { AttributeName: 'updatedAt', KeyType: 'RANGE' },
                  ],
                },
              ],
            },
          }
        }

        return {
          Table: {
            TableStatus: 'ACTIVE',
            KeySchema: [
              { AttributeName: 'directoryTeamIssueId', KeyType: 'HASH' },
              { AttributeName: 'eventId', KeyType: 'RANGE' },
            ],
          },
        }
      },
    } as unknown as DynamoDBClient
    const documentClient = {
      async send(command: { constructor: { name: string } }) {
        if (command.constructor.name === 'GetCommand') {
          return { Item: createScheduleCascadeIssue('core', 'canonical-work-item') }
        }
        return { Items: [] }
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'WorkItemsTable',
      'IssueEventsTable',
      documentClient,
      dynamoDbClient,
      true,
      '',
    )

    await expect(client.getTeamIssueDetail(
      'workspace-1',
      'core',
      'canonical-work-item',
      { includeEvents: false },
    )).resolves.toMatchObject({ activity: [] })
    expect(updateCalls).toBe(0)
  })
})

test('DynamoDB Work Item list clients skip DynamoDB reads when limit is zero', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const workItemsClient = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(
    workItemsClient.getTeamIssues('user#demo@example.com', 'core-team', { limit: 0 }),
  ).resolves.toMatchObject({ issues: [] })
  await expect(
    workItemsClient.getProjectIssues('user#demo@example.com', 'refero', { limit: 0 }),
  ).resolves.toMatchObject({ issues: [] })
  expect(sentInputs).toEqual([])
})

test('DynamoDB Team Work Item reads can use the strongly consistent base table', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return { Items: [] }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await client.getTeamIssues('user#demo@example.com', 'core-team', {
    consistentRead: true,
  })

  expect(sentInputs).toEqual([{
    TableName: 'WorkItemsTable',
    ConsistentRead: true,
    KeyConditionExpression: 'directoryTeamId = :directoryTeamId',
    ExpressionAttributeValues: {
      ':directoryTeamId': 'user#demo@example.com#team#core-team',
    },
    ExclusiveStartKey: undefined,
  }])
})

test('DynamoDB consistent Team Work Item reads resume after a Work Item ID', async () => {
  const createStoredItem = (issueId: string) => ({
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId,
    sortOrder: 10,
    title: `Work Item ${issueId}`,
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  })
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return {
        Items: [createStoredItem('item-b'), createStoredItem('item-c')],
        LastEvaluatedKey: { directoryTeamId: 'workspace-1#team#core-team', issueId: 'item-c' },
      }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const response = await client.getTeamIssues('workspace-1', 'core-team', {
    consistentRead: true,
    limit: 2,
    startAfterIssueId: 'item-a',
  })

  expect(response.issues.map((issue) => issue.id)).toEqual(['item-b', 'item-c'])
  expect(response.nextStartAfterIssueId).toBe('item-c')
  expect(sentInputs).toEqual([{
    TableName: 'WorkItemsTable',
    ConsistentRead: true,
    KeyConditionExpression: 'directoryTeamId = :directoryTeamId',
    ExpressionAttributeValues: {
      ':directoryTeamId': 'workspace-1#team#core-team',
    },
    ExclusiveStartKey: { directoryTeamId: 'workspace-1#team#core-team', issueId: 'item-a' },
    Limit: 2,
  }])
  await expect(client.getTeamIssues('workspace-1', 'core-team', {
    limit: 2,
    startAfterIssueId: 'item-a',
  })).rejects.toMatchObject({ code: 'InvalidWorkItemListRead' })
})

test('DynamoDB Team Work Item read can bound evaluated rows including archived rows', async () => {
  const createStoredItem = (issueId: string, archived: boolean) => ({
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId,
    sortOrder: 10,
    title: `Work Item ${issueId}`,
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
    ...(archived
      ? { archivedAt: '2026-07-12T00:00:00.000Z', archivedBy: 'demo@example.com' }
      : {}),
  })
  const pages = [
    {
      Items: [createStoredItem('item-a', true), createStoredItem('item-b', false)],
      LastEvaluatedKey: { directoryTeamId: 'workspace-1#team#core-team', issueId: 'item-b' },
    },
    {
      Items: [createStoredItem('item-c', true)],
      LastEvaluatedKey: { directoryTeamId: 'workspace-1#team#core-team', issueId: 'item-c' },
    },
  ]
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return pages.shift()
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const response = await client.getTeamIssues('workspace-1', 'core-team', {
    consistentRead: true,
    limit: 3,
    limitEvaluatedRows: true,
  })

  expect(response.issues.map((issue) => issue.id)).toEqual(['item-b'])
  expect(response.evaluatedCount).toBe(3)
  expect(response.nextStartAfterIssueId).toBe('item-c')
  expect(sentInputs.map((input) => input.Limit)).toEqual([3, 1])
  await expect(client.getTeamIssues('workspace-1', 'core-team', {
    limit: 3,
    limitEvaluatedRows: true,
  })).rejects.toMatchObject({ code: 'InvalidWorkItemListRead' })
})

test('DynamoDB hierarchy read stops at the limit and bounds the archived rows it evaluates', async () => {
  /**
   * Builds a stored Work Item row.
   *
   * @param issueId - Work Item ID.
   * @param archived - Whether the row is archived.
   * @returns The row.
   */
  const createStoredItem = (issueId: string, archived: boolean) => ({
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId,
    sortOrder: 10,
    title: `Work Item ${issueId}`,
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
    ...(archived
      ? { archivedAt: '2026-07-12T00:00:00.000Z', archivedBy: 'demo@example.com' }
      : {}),
  })
  /**
   * Creates a client whose Query returns the given pages in order.
   *
   * @param pages - Query responses.
   * @returns The client and the Query inputs it sent.
   */
  const createClient = (pages: Array<{ Items: unknown[]; LastEvaluatedKey?: Record<string, unknown> }>) => {
    const sentInputs: Array<Record<string, unknown>> = []
    const documentClient = {
      async send(command: { input: Record<string, unknown> }) {
        sentInputs.push(command.input)
        return pages.shift()
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'WorkItemsTable',
      'IssueEventsTable',
      documentClient,
      {} as DynamoDBClient,
      false,
    )
    return { client, sentInputs }
  }
  /**
   * Builds the last evaluated key after a Work Item.
   *
   * @param issueId - Last evaluated Work Item ID.
   * @returns The key.
   */
  const lastKey = (issueId: string) => ({ directoryTeamId: 'workspace-1#team#core-team', issueId })

  const open = createClient([
    { Items: [createStoredItem('item-a', true), createStoredItem('item-b', false)], LastEvaluatedKey: lastKey('item-b') },
    // The row after the limit is invalid; the read stops before parsing it.
    { Items: [createStoredItem('item-c', false), { issueId: 'item-d' }], LastEvaluatedKey: lastKey('item-d') },
  ])
  const entries = await open.client.getTeamHierarchyEntries('workspace-1', 'core-team', 1)
  expect(entries.map((entry) => entry.issue.id)).toEqual(['item-b', 'item-c'])
  expect(open.sentInputs.map((input) => [input.ConsistentRead, input.Limit])).toEqual([[true, 20], [true, 18]])
  expect(open.sentInputs[0]?.ExclusiveStartKey).toBeUndefined()
  expect(open.sentInputs[1]?.ExclusiveStartKey).toEqual(lastKey('item-b'))

  const archived = createClient([
    {
      Items: Array.from({ length: 20 }, (_, index) => createStoredItem(`item-${index}`, true)),
      LastEvaluatedKey: lastKey('item-19'),
    },
  ])
  await expect(archived.client.getTeamHierarchyEntries('workspace-1', 'core-team', 1))
    .rejects.toMatchObject({ status: 413, code: 'WorkItemListLimitExceeded' })
  expect(archived.sentInputs).toHaveLength(1)
})

test('DynamoDB sort-order pages read in chunks and resume after a returned Work Item', async () => {
  const createStoredItem = (issueId: string, sortOrder: number, archived = false) => ({
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    directoryProjectId: 'workspace-1#project#launch',
    teamId: 'core-team',
    assignedProjectId: 'launch',
    issueId,
    sortOrder,
    title: `Work Item ${issueId}`,
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
    ...(archived
      ? { archivedAt: '2026-07-12T00:00:00.000Z', archivedBy: 'demo@example.com' }
      : {}),
  })
  const responses: Array<{ Items: unknown[]; LastEvaluatedKey?: Record<string, unknown> }> = []
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return responses.shift()
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  // One Query fills the page even when rows before the last returned one are archived.
  responses.push({
    Items: [
      createStoredItem('item-b', 20, true),
      createStoredItem('item-c', 30),
      createStoredItem('item-d', 40),
      createStoredItem('item-e', 50),
    ],
    LastEvaluatedKey: { opaque: 'more' },
  })
  const teamPage = await client.getTeamIssuePage('workspace-1', 'core-team', {
    limit: 2,
    maxEvaluatedRows: 2_000,
    startAfter: { kind: 'after-item', sortOrder: 10, teamId: 'core-team', issueId: 'item-a' },
  })
  expect(teamPage.issues.map((issue) => issue.id)).toEqual(['item-c', 'item-d'])
  expect(teamPage.nextPosition).toEqual({
    kind: 'after-item',
    sortOrder: 40,
    teamId: 'core-team',
    issueId: 'item-d',
  })
  expect(sentInputs).toEqual([{
    TableName: 'WorkItemsTable',
    IndexName: 'TeamIssueSortOrderIndex',
    KeyConditionExpression: '#partition = :partition',
    ExpressionAttributeNames: { '#partition': 'directoryTeamId' },
    ExpressionAttributeValues: { ':partition': 'workspace-1#team#core-team' },
    ExclusiveStartKey: {
      directoryTeamId: 'workspace-1#team#core-team',
      sortOrder: 10,
      issueId: 'item-a',
    },
    ScanIndexForward: true,
    Limit: 500,
  }])

  // The last row of the partition ends the list without a continuation.
  sentInputs.length = 0
  responses.push({ Items: [createStoredItem('item-e', 50)] })
  const projectPage = await client.getProjectIssuePage('workspace-1', 'launch', {
    limit: 5,
    maxEvaluatedRows: 5,
    startAfter: { kind: 'after-item', sortOrder: 40, teamId: 'other-team', issueId: 'item-d' },
  })
  expect(projectPage).toEqual({ issues: [expect.objectContaining({ id: 'item-e' })] })
  expect(sentInputs[0]).toMatchObject({
    IndexName: 'AssignedProjectIssueIndex',
    ExpressionAttributeNames: { '#partition': 'directoryProjectId' },
    ExpressionAttributeValues: { ':partition': 'workspace-1#project#launch' },
    ExclusiveStartKey: {
      directoryProjectId: 'workspace-1#project#launch',
      sortOrder: 40,
      directoryTeamId: 'workspace-1#team#other-team',
      issueId: 'item-d',
    },
  })

  await expect(client.getTeamIssuePage('workspace-1', 'core-team', {
    limit: 2,
    maxEvaluatedRows: 3,
    startAfter: { kind: 'after-item', sortOrder: 10, teamId: 'other-team', issueId: 'item-a' },
  })).rejects.toMatchObject({ status: 400, code: 'InvalidWorkItemPageCursor' })
})

test('DynamoDB sort-order pages never resume at a Work Item the caller cannot read', async () => {
  const createStoredItem = (issueId: string, sortOrder: number, assignedProjectId: string) => ({
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    directoryProjectId: `workspace-1#project#${assignedProjectId}`,
    teamId: 'core-team',
    assignedProjectId,
    issueId,
    sortOrder,
    title: `Work Item ${issueId}`,
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  })
  const responses: Array<{ Items: unknown[]; LastEvaluatedKey?: Record<string, unknown> }> = [
    {
      Items: [createStoredItem('visible-a', 10, 'open'), createStoredItem('secret-b', 20, 'private')],
      LastEvaluatedKey: { opaque: 'first' },
    },
    {
      // Another row shares the sort order where the bound ended; the reserve finishes it.
      Items: [createStoredItem('secret-c', 20, 'private'), createStoredItem('visible-e', 40, 'open')],
      LastEvaluatedKey: { opaque: 'second' },
    },
    {
      Items: [createStoredItem('visible-e', 40, 'open')],
    },
  ]
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return responses.shift()
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )
  const isReadable = (issue: { assignedProjectId?: string }) => issue.assignedProjectId === 'open'

  // A bound of 4 evaluates 2 rows normally and keeps 2 for finishing a shared sort order.
  const firstPage = await client.getTeamIssuePage('workspace-1', 'core-team', {
    limit: 3,
    maxEvaluatedRows: 4,
    isReadable,
  })
  expect(firstPage.issues.map((issue) => issue.id)).toEqual(['visible-a'])
  expect(firstPage.nextPosition).toEqual({ kind: 'after-sort-order', sortOrder: 20 })
  expect(JSON.stringify(firstPage)).not.toContain('secret')
  // DynamoDB never reads past the bound, reserve included.
  expect(sentInputs.map((input) => input.Limit)).toEqual([2, 2])

  sentInputs.length = 0
  const secondPage = await client.getTeamIssuePage('workspace-1', 'core-team', {
    limit: 3,
    maxEvaluatedRows: 4,
    startAfter: { kind: 'after-sort-order', sortOrder: 20 },
    isReadable,
  })
  expect(secondPage).toEqual({ issues: [expect.objectContaining({ id: 'visible-e' })] })
  expect(sentInputs).toEqual([{
    TableName: 'WorkItemsTable',
    IndexName: 'TeamIssueSortOrderIndex',
    KeyConditionExpression: '#partition = :partition AND #sortOrder > :sortOrder',
    ExpressionAttributeNames: { '#partition': 'directoryTeamId', '#sortOrder': 'sortOrder' },
    ExpressionAttributeValues: {
      ':partition': 'workspace-1#team#core-team',
      ':sortOrder': 20,
    },
    ExclusiveStartKey: undefined,
    ScanIndexForward: true,
    Limit: 2,
  }])
})

test('DynamoDB sort-order pages fail instead of reading past the bound for a shared sort order', async () => {
  const createHiddenItem = (issueId: string, sortOrder: number) => ({
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId,
    sortOrder,
    title: `Work Item ${issueId}`,
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
    archivedAt: '2026-07-12T00:00:00.000Z',
    archivedBy: 'demo@example.com',
  })
  const sentLimits: unknown[] = []
  let issued = 0
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentLimits.push(command.input.Limit)
      const limit = Number(command.input.Limit)
      // Every row shares one sort order and is archived, so the bound never finds a boundary.
      const items = Array.from({ length: limit }, () => createHiddenItem(`hidden-${issued++}`, 10))
      return { Items: items, LastEvaluatedKey: { opaque: issued } }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.getTeamIssuePage('workspace-1', 'core-team', {
    limit: 200,
    maxEvaluatedRows: 2_000,
  })).rejects.toMatchObject({ status: 503, code: 'WorkItemListReadStalled' })
  // 1,900 rows normally, then the 100-row reserve; never more than the 2,000-row bound.
  expect(sentLimits).toEqual([500, 500, 500, 400, 100])
  expect(issued).toBe(2_000)
})

test('DynamoDB Team Work Item detail rejects a malformed body on non-comment events', async () => {
  const canonicalWorkItem = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    directoryProjectId: 'workspace-1#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'onboarding-friction',
    sortOrder: 10,
    title: 'Work Item',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      if (command.input.TableName === 'WorkItemsTable') {
        return { Item: canonicalWorkItem }
      }
      return {
        Items: [{
          directoryId: 'workspace-1',
          directoryTeamIssueId: 'workspace-1#team#core-team#issue#onboarding-friction',
          teamId: 'core-team',
          issueId: 'onboarding-friction',
          eventId: 'malformed-created-event',
          eventType: 'created',
          actorUserId: 'sato@example.com',
          body: { unexpected: 'object' },
          summary: 'Malformed created event',
          createdAt: '2026-07-12T01:00:00.000Z',
        }],
      }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.getTeamIssueDetail(
    'workspace-1',
    'core-team',
    'onboarding-friction',
  )).rejects.toMatchObject({
    status: 503,
    code: 'InvalidTeamIssue',
  })
})

/** Verifies that detail activity reads every base-table event page in stored order. */
test('DynamoDB Team Work Item detail reads every event page for activity', async () => {
  const partitionKey = 'workspace-1#team#core#issue#canonical-work-item'
  const eventQueries: Array<Record<string, unknown>> = []
  /** Creates one persisted Team Issue event row. */
  const createEvent = (
    eventId: string,
    eventType: 'created' | 'commented' | 'updated',
    createdAt: string,
  ) => ({
    directoryId: 'workspace-1',
    directoryTeamIssueId: partitionKey,
    teamId: 'core',
    issueId: 'canonical-work-item',
    eventId,
    eventType,
    actorUserId: 'demo@example.com',
    summary: `${eventType} summary`,
    createdAt,
  })
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') {
        return { Item: createScheduleCascadeIssue('core', 'canonical-work-item') }
      }
      eventQueries.push(command.input)
      return eventQueries.length === 1
        ? {
            Items: [
              createEvent('2026-07-12T00:00:00.000Z#created#a', 'created', '2026-07-12T00:00:00.000Z'),
              createEvent('2026-07-12T01:00:00.000Z#commented#b', 'commented', '2026-07-12T01:00:00.000Z'),
            ],
            LastEvaluatedKey: {
              directoryTeamIssueId: partitionKey,
              eventId: '2026-07-12T01:00:00.000Z#commented#b',
            },
          }
        : {
            Items: [
              createEvent('2026-07-12T02:00:00.000Z#updated#c', 'updated', '2026-07-12T02:00:00.000Z'),
            ],
          }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const detail = await client.getTeamIssueDetail(
    'workspace-1',
    'core',
    'canonical-work-item',
    { consistentIssueRead: true },
  )

  expect(detail.activity.map((activity) => activity.type)).toEqual(['created', 'commented', 'updated'])
  expect(detail).not.toHaveProperty('comments')
  expect(eventQueries).toEqual([
    {
      TableName: 'IssueEventsTable',
      KeyConditionExpression: 'directoryTeamIssueId = :directoryTeamIssueId',
      ExpressionAttributeValues: { ':directoryTeamIssueId': partitionKey },
      ExclusiveStartKey: undefined,
    },
    {
      TableName: 'IssueEventsTable',
      KeyConditionExpression: 'directoryTeamIssueId = :directoryTeamIssueId',
      ExpressionAttributeValues: { ':directoryTeamIssueId': partitionKey },
      ExclusiveStartKey: {
        directoryTeamIssueId: partitionKey,
        eventId: '2026-07-12T01:00:00.000Z#commented#b',
      },
    },
  ])
})

test('DynamoDB Team and project Work Item clients read every page without a default Limit', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const pageCounts = new Map<string, number>()
  const canonicalWorkItem = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryTeamId: 'user#demo@example.com#team#core-team',
    directoryProjectId: 'user#demo@example.com#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'work-item-1',
    sortOrder: 10,
    title: 'Work Item',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      const indexName = String(command.input.IndexName)
      const pageCount = (pageCounts.get(indexName) ?? 0) + 1
      pageCounts.set(indexName, pageCount)

      return {
        Items: [{
          ...canonicalWorkItem,
          issueId: `${indexName}-${pageCount}`,
          sortOrder: pageCount * 10,
        }],
        ...(pageCount === 1 ? { LastEvaluatedKey: { indexName, pageCount } } : {}),
      }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const teamResponse = await client.getTeamIssues(
    'user#demo@example.com',
    'core-team',
    { limit: undefined },
  )
  const projectResponse = await client.getProjectIssues(
    'user#demo@example.com',
    'refero',
    { limit: undefined },
  )

  expect(teamResponse.issues).toHaveLength(2)
  expect(projectResponse.issues).toHaveLength(2)
  expect(sentInputs).toHaveLength(4)
  expect(sentInputs.every((input) => !('Limit' in input))).toBe(true)
})

test('DynamoDB Project Work Item type filters remain qualified by Team', async () => {
  const baseWorkItem = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryProjectId: 'user#demo@example.com#project#refero',
    assignedProjectId: 'refero',
    sortOrder: 10,
    title: 'Work Item',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    workItemTypeId: 'bug',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = {
    async send() {
      return {
        Items: [
          {
            ...baseWorkItem,
            directoryTeamId: 'user#demo@example.com#team#team-a',
            issueId: 'team-a-bug',
            teamId: 'team-a',
          },
          {
            ...baseWorkItem,
            directoryTeamId: 'user#demo@example.com#team#team-b',
            issueId: 'team-b-bug',
            teamId: 'team-b',
          },
        ],
      }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const response = await client.getProjectIssues('user#demo@example.com', 'refero', {
    workItemTypeId: createSearchWorkItemTypeKey('team-a', 'bug'),
  })

  expect(response.issues.map((issue) => issue.id)).toEqual(['team-a-bug'])
})

test('DynamoDB Work Item list limits count visible rows instead of archived rows', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const pageCounts = new Map<string, number>()
  const canonicalWorkItem = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryTeamId: 'user#demo@example.com#team#core-team',
    directoryProjectId: 'user#demo@example.com#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'work-item',
    sortOrder: 10,
    title: 'Work Item',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      const indexName = String(command.input.IndexName)
      const pageCount = (pageCounts.get(indexName) ?? 0) + 1
      pageCounts.set(indexName, pageCount)
      return pageCount === 1
        ? {
            Items: [{
              ...canonicalWorkItem,
              issueId: `${indexName}-archived`,
              archivedAt: '2026-07-12T01:00:00.000Z',
              archivedBy: 'demo@example.com',
              updatedAt: '2026-07-12T01:00:00.000Z',
            }],
            LastEvaluatedKey: { indexName, pageCount },
          }
        : {
            Items: [{
              ...canonicalWorkItem,
              issueId: `${indexName}-active`,
              sortOrder: 20,
            }],
          }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const teamResponse = await client.getTeamIssues(
    'user#demo@example.com',
    'core-team',
    { limit: 1 },
  )
  const projectResponse = await client.getProjectIssues(
    'user#demo@example.com',
    'refero',
    { limit: 1 },
  )

  expect(teamResponse.issues.map((issue) => issue.id)).toEqual([
    'TeamIssueSortOrderIndex-active',
  ])
  expect(projectResponse.issues.map((issue) => issue.id)).toEqual([
    'AssignedProjectIssueIndex-active',
  ])
  expect(sentInputs).toHaveLength(4)
  expect(sentInputs.map((input) => input.Limit)).toEqual([1, 1, 1, 1])
  expect(sentInputs[1]?.ExclusiveStartKey).toEqual({
    indexName: 'TeamIssueSortOrderIndex',
    pageCount: 1,
  })
  expect(sentInputs[3]?.ExclusiveStartKey).toEqual({
    indexName: 'AssignedProjectIssueIndex',
    pageCount: 1,
  })
})

test('DynamoDB Work Item creation takes its ID from a new key and sorts after archived rows', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  const archivedWorkItem = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryTeamId: 'user#demo@example.com#team#core-team',
    directoryProjectId: 'user#demo@example.com#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'wireframe',
    sortOrder: 10,
    title: 'Wireframe',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T01:00:00.000Z',
    archivedAt: '2026-07-12T01:00:00.000Z',
    archivedBy: 'demo@example.com',
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'QueryCommand') {
        return { Items: [archivedWorkItem] }
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )

  const response = await client.createTeamIssue(
    'user#demo@example.com',
    'core-team',
    {
      title: 'Wireframe',
      assignedProjectId: 'refero',
      assigneeUserId: 'sato@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: createDueDateSchedule('2026-06-03'),
      priority: 'high',
    },
    'demo@example.com',
  )

  expect(response.issue).toMatchObject({ id: 'ct-1', key: 'CT-1' })
  // Only the highest sort order is read, not the whole Team.
  expect(sentCommands.filter((command) => command.name === 'QueryCommand')).toEqual([{
    name: 'QueryCommand',
    input: expect.objectContaining({
      IndexName: 'TeamIssueSortOrderIndex',
      ScanIndexForward: false,
      Limit: 1,
    }),
  }])
  const transaction = sentCommands.find((command) => command.name === 'TransactWriteCommand')
  const transactionItems = (transaction?.input as TransactWriteCommandInput | undefined)
    ?.TransactItems
  // The member index rows come last (ADR 0038), after the key reservation.
  expect(transactionItems?.at(-1)).toMatchObject({
    Put: { Item: { entryType: 'work-item-member-index', teamId: 'core-team', workItemId: 'ct-1' } },
  })
  expect(transactionItems?.at(-2)).toEqual({
    Put: {
      TableName: 'WorkItemsTable',
      Item: {
        directoryTeamId: 'user#demo@example.com#work-item-key-registry',
        issueId: 'key#CT-1',
        entryType: 'work-item-key',
        directoryId: 'user#demo@example.com',
        key: 'CT-1',
        teamId: 'core-team',
        workItemId: 'ct-1',
        registeredAt: expect.any(String),
      },
      ConditionExpression: 'attribute_not_exists(issueId)',
    },
  })
  expect(transactionItems?.[0]).toMatchObject({
    Put: {
      Item: {
        issueId: 'ct-1',
        key: 'CT-1',
        sortOrder: 20,
        schemaVersion: 2,
        dueDate: '2026-06-03',
        schedule: {
          mode: 'due-date',
          dueDate: '2026-06-03',
        },
      },
    },
  })
})

test('DynamoDB Work Item creation persists a Customer preparation marker for completed items', async () => {
  let workItemTransaction: Record<string, unknown> | undefined
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'TransactWriteCommand') {
        workItemTransaction = command.input
      }
      return command.constructor.name === 'QueryCommand' ? { Items: [] } : {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )

  await client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      title: 'Already completed',
      assigneeUserId: 'demo@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'done',
      statusCategory: 'completed',
      customFieldValues: {},
      schedule: createDueDateSchedule('2026-07-20'),
      priority: 'medium',
    },
    'demo@example.com',
  )

  const item = workItemTransaction
    ? readTransactionPutItem(workItemTransaction, 'WorkItemsTable')
    : undefined
  expect(item).toMatchObject({
    statusCategory: 'completed',
    customerCompletionPreparationAt: expect.any(String),
    customerCompletionPreparationRevision: 1,
    notificationScheduleShard: expect.stringMatching(/^work-item-schedule-\d{2}$/),
  })
  // A completed Work Item is not in the notification due index.
  expect(item).not.toHaveProperty('notificationDueKey')
})

test('duplicate Triage context is atomically guarded and de-identified on the Work Item', () => {
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable')
  const contribution = client.createTriageDuplicateContextTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'canonical-work-item',
    expectedWorkItemRevision: 7,
    actorUserId: 'triager@example.com',
    entry: createDuplicateContextEntry(),
    mergedAt: '2026-08-09T00:00:00.000Z',
  })

  expect(contribution.snapshot).toEqual({
    triageEntryId: 'triage-context-1',
    sourceKind: 'email',
    visibilityAtMerge: 'full',
    availability: 'summary-metadata',
    receivedAt: '2026-08-08T00:00:00.000Z',
    lastActivityAt: '2026-08-08T01:00:00.000Z',
    sourceRetentionExpiresAt: '2026-09-08T00:00:00.000Z',
    commentMetadataCount: 3,
    attachmentMetadataCount: 2,
    watcherMetadataCount: 4,
    events: [{
      eventId: 'triage-created-context-1',
      type: 'created',
      summary: 'Triage entry was created.',
      createdAt: '2026-08-08T00:00:00.000Z',
    }],
    mergedAt: '2026-08-09T00:00:00.000Z',
  })
  expect(contribution.transactItems).toEqual([
    {
      ConditionCheck: {
        TableName: 'WorkItemsTable',
        Key: {
          directoryTeamId: 'workspace-1#team#core',
          issueId: 'canonical-work-item',
        },
        ConditionExpression: 'revision = :expectedRevision',
        ExpressionAttributeValues: { ':expectedRevision': 7 },
      },
    },
    {
      Put: expect.objectContaining({
        TableName: 'IssueEventsTable',
        ConditionExpression:
          'attribute_not_exists(directoryTeamIssueId) AND attribute_not_exists(eventId)',
        Item: expect.objectContaining({
          eventType: 'triage-context-merged',
          triageContextSnapshot: contribution.snapshot,
        }),
      }),
    },
  ])
  const persistedProjection = JSON.stringify(contribution.transactItems)
  for (const secret of [
    'Sensitive customer subject',
    'Sensitive customer body that must not be copied.',
    'private-requester@example.com',
    'provider-secret-source-id',
    'provider-secret-message',
    'provider-secret-actor',
    'https://provider.example/private/message',
  ]) {
    expect(persistedProjection).not.toContain(secret)
  }
})

test('duplicate Triage context replaces every lifecycle summary with a fixed allowlisted value', () => {
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable')
  const contribution = client.createTriageDuplicateContextTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'canonical-work-item',
    expectedWorkItemRevision: 7,
    actorUserId: 'triager@example.com',
    entry: createDuplicateContextEntry({
      events: [
        {
          id: 'declined-secret',
          type: 'declined',
          actorId: 'operator-secret',
          summary: 'Declined because provider-secret-customer-content was exposed.',
          createdAt: '2026-08-08T02:00:00.000Z',
        },
        {
          id: 'activity-secret',
          type: 'activity-received',
          actorId: 'provider-secret-actor',
          summary: 'Provider payload contained customer-secret-message.',
          createdAt: '2026-08-08T03:00:00.000Z',
        },
      ],
    }),
    mergedAt: '2026-08-09T00:00:00.000Z',
  })

  expect(contribution.snapshot.events).toEqual([
    {
      eventId: 'declined-secret',
      type: 'declined',
      summary: 'Triage entry was declined.',
      createdAt: '2026-08-08T02:00:00.000Z',
    },
    {
      eventId: 'activity-secret',
      type: 'activity-received',
      summary: 'New source activity was received.',
      createdAt: '2026-08-08T03:00:00.000Z',
    },
  ])
  const persistedProjection = JSON.stringify(contribution.transactItems)
  expect(persistedProjection).not.toContain('provider-secret-customer-content')
  expect(persistedProjection).not.toContain('customer-secret-message')
})

test('duplicate context retains only redaction provenance after source retention expires', () => {
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable')
  const contribution = client.createTriageDuplicateContextTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'canonical-work-item',
    expectedWorkItemRevision: 7,
    actorUserId: 'triager@example.com',
    entry: createDuplicateContextEntry({
      permission: {
        visibility: 'metadata-only',
        canReply: false,
        guestVisible: false,
        reasonCode: 'retention-expired',
        checkedAt: '2026-08-09T00:00:00.000Z',
      },
      retention: {
        expiresAt: '2026-08-09T00:00:00.000Z',
        redactedAt: '2026-08-09T00:00:00.000Z',
      },
    }),
    mergedAt: '2026-08-09T00:00:01.000Z',
  })

  expect(contribution.snapshot).toMatchObject({
    availability: 'redacted',
    visibilityAtMerge: 'metadata-only',
    sourceRedactedAt: '2026-08-09T00:00:00.000Z',
    commentMetadataCount: 0,
    attachmentMetadataCount: 0,
    watcherMetadataCount: 0,
    events: [],
  })
})

test('duplicate context treats an elapsed retention deadline as redacted', () => {
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable')
  const contribution = client.createTriageDuplicateContextTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'canonical-work-item',
    expectedWorkItemRevision: 7,
    actorUserId: 'triager@example.com',
    entry: createDuplicateContextEntry({
      retention: {
        expiresAt: '2026-08-09T00:00:00.000Z',
      },
    }),
    mergedAt: '2026-08-09T00:00:01.000Z',
  })

  expect(contribution.snapshot).toMatchObject({
    availability: 'redacted',
    commentMetadataCount: 0,
    attachmentMetadataCount: 0,
    watcherMetadataCount: 0,
    events: [],
  })
})

test('metadata-only duplicate context excludes internal lifecycle summaries', () => {
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable')
  const contribution = client.createTriageDuplicateContextTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'canonical-work-item',
    expectedWorkItemRevision: 7,
    actorUserId: 'triager@example.com',
    entry: createDuplicateContextEntry({
      permission: {
        visibility: 'metadata-only',
        canReply: false,
        guestVisible: false,
        reasonCode: 'provider-metadata-only',
        checkedAt: '2026-08-09T00:00:00.000Z',
      },
    }),
    mergedAt: '2026-08-09T00:00:01.000Z',
  })

  expect(contribution.snapshot).toMatchObject({
    availability: 'counts-only',
    visibilityAtMerge: 'metadata-only',
    commentMetadataCount: 3,
    attachmentMetadataCount: 2,
    watcherMetadataCount: 4,
    events: [],
  })
  expect(JSON.stringify(contribution.transactItems))
    .not.toContain('Triage entry was created.')
})

test('Work Item detail re-reads retained duplicate context without the source row', async () => {
  const preparingClient = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable')
  const contribution = preparingClient.createTriageDuplicateContextTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'canonical-work-item',
    expectedWorkItemRevision: 1,
    actorUserId: 'triager@example.com',
    entry: createDuplicateContextEntry(),
    mergedAt: '2026-08-09T00:00:00.000Z',
  })
  const eventItem = contribution.transactItems[1]?.Put?.Item
  const documentClient = {
    async send(command: { constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') {
        return { Item: createScheduleCascadeIssue('core', 'canonical-work-item') }
      }
      if (command.constructor.name === 'QueryCommand') {
        return { Items: eventItem ? [eventItem] : [] }
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const detail = await client.getTeamIssueDetail(
    'workspace-1',
    'core',
    'canonical-work-item',
  )

  expect(detail.triageContextSnapshots).toEqual([contribution.snapshot])
  expect(detail.activity).toEqual([
    expect.objectContaining({ type: 'triage-context-merged' }),
  ])
})

test('Work Item detail rejects unknown duplicate-context fields instead of leaking them', async () => {
  const preparingClient = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable')
  const contribution = preparingClient.createTriageDuplicateContextTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core',
    workItemId: 'canonical-work-item',
    expectedWorkItemRevision: 1,
    actorUserId: 'triager@example.com',
    entry: createDuplicateContextEntry(),
    mergedAt: '2026-08-09T00:00:00.000Z',
  })
  const eventItem = contribution.transactItems[1]?.Put?.Item
  if (!eventItem || !isUnknownRecord(eventItem.triageContextSnapshot)) {
    throw new TypeError('Expected a duplicate-context event fixture.')
  }
  const contaminatedEvent = {
    ...eventItem,
    triageContextSnapshot: {
      ...eventItem.triageContextSnapshot,
      requesterEmail: 'must-not-leak@example.com',
    },
  }
  const documentClient = {
    async send(command: { constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') {
        return { Item: createScheduleCascadeIssue('core', 'canonical-work-item') }
      }
      if (command.constructor.name === 'QueryCommand') {
        return { Items: [contaminatedEvent] }
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.getTeamIssueDetail(
    'workspace-1',
    'core',
    'canonical-work-item',
  )).rejects.toMatchObject({ code: 'InvalidTeamIssue', status: 503 })
})

test('DynamoDB Work Item creation commits a deterministic Triage acceptance contribution', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  let persistedItem: Record<string, unknown> | undefined
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'QueryCommand') {
        return { Items: persistedItem ? [persistedItem] : [] }
      }
      if (command.constructor.name === 'GetCommand') {
        return { Item: persistedItem }
      }
      if (command.constructor.name === 'TransactWriteCommand') {
        const nextItem = readTransactionPutItem(command.input, 'WorkItemsTable')
        if (!persistedItem) {
          if (!nextItem) throw new Error('Work Item transaction Put was not captured.')
          persistedItem = nextItem
          return {}
        }
        const transactItems = command.input.TransactItems
        const error = new Error('The deterministic Work Item already exists.')
        error.name = 'TransactionCanceledException'
        Object.assign(error, {
          CancellationReasons: Array.isArray(transactItems)
            ? transactItems.map((_, index) => ({
                Code: index === 0 ? 'ConditionalCheckFailed' : 'None',
              }))
            : [],
        })
        throw error
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )
  const entryId = 'triage_20260809_acceptance'
  const contribution = {
    ConditionCheck: {
      TableName: 'RequestIntakeTable',
      Key: { scopeKey: 'WORKSPACE#workspace-1', recordKey: `TRIAGE#${entryId}` },
      ConditionExpression: 'revision = :expectedRevision',
      ExpressionAttributeValues: { ':expectedRevision': 1 },
    },
  }

  const response = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      title: 'Accepted Triage request',
      assigneeUserId: 'demo@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: createDueDateSchedule('2026-08-14'),
      priority: 'high',
      idempotentIssueId: `triage-${'a'.repeat(48)}`,
      idempotentRequestDigest: 'b'.repeat(64),
    },
    'demo@example.com',
    undefined,
    undefined,
    {
      entryId,
      occurredAt: '2026-08-09T00:00:00.000Z',
      transactItems: [contribution],
      origin: { kind: 'external-request', channel: 'form' },
    },
  )
  const replay = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      title: 'Accepted Triage request',
      assigneeUserId: 'demo@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: createDueDateSchedule('2026-08-14'),
      priority: 'high',
      idempotentIssueId: `triage-${'a'.repeat(48)}`,
      idempotentRequestDigest: 'b'.repeat(64),
    },
    'demo@example.com',
    undefined,
    undefined,
    {
      entryId,
      occurredAt: '2026-08-09T00:00:00.000Z',
      transactItems: [contribution],
      origin: { kind: 'external-request', channel: 'form' },
    },
  )

  expect(response.issue).toMatchObject({
    id: `triage-${'a'.repeat(48)}`,
    sourceTriageEntryId: entryId,
    origin: { kind: 'external-request', channel: 'form' },
  })
  expect(replay).toEqual({ ...response, idempotentReplay: true })
  const transaction = sentCommands.find((command) =>
    command.name === 'TransactWriteCommand'
  )
  const transactionItems = (transaction?.input as TransactWriteCommandInput | undefined)
    ?.TransactItems
  expect(transactionItems?.[0]).toMatchObject({
    Put: {
      Item: {
        importRequestDigest: 'b'.repeat(64),
        sourceTriageEntryId: entryId,
        origin: { kind: 'external-request', channel: 'form' },
      },
    },
  })
  // The key reservation is appended after the caller's contribution, then the member index rows.
  expect(transactionItems?.at(-3)).toEqual(contribution)
  expect(transactionItems?.at(-2)).toMatchObject({
    Put: { Item: { entryType: 'work-item-key', key: 'CT-1' } },
  })
  expect(transactionItems?.at(-1)).toMatchObject({
    Put: { Item: { entryType: 'work-item-member-index' } },
  })
  expect(sentCommands.filter((command) =>
    command.name === 'TransactWriteCommand'
  )).toHaveLength(2)
  // Each create first checks whether the deterministic ID exists; the replay then reads it back.
  expect(sentCommands.filter((command) =>
    command.name === 'GetCommand'
  )).toHaveLength(3)
  expect(replay.issue.key).toBe('CT-1')
})

test('DynamoDB Work Item creation stores an imported external origin without its check', async () => {
  let persistedItem: Record<string, unknown> | undefined
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'QueryCommand') return { Items: [] }
      if (command.constructor.name === 'GetCommand') return { Item: undefined }
      if (command.constructor.name === 'TransactWriteCommand') {
        persistedItem = readTransactionPutItem(command.input, 'WorkItemsTable')
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )
  const reviewedOrigin = {
    kind: 'imported',
    channel: 'chat',
    review: { reviewedBy: 'lead@example.com', reviewedAt: '2026-08-01T00:00:00.000Z' },
  } as const

  const response = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      title: 'Moved from another Team',
      assigneeUserId: 'demo@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: createDueDateSchedule('2026-08-14'),
      priority: 'high',
      importedOrigin: reviewedOrigin,
    },
    'demo@example.com',
  )

  expect(persistedItem?.origin).toEqual({ kind: 'imported', channel: 'chat' })
  expect(response.issue.origin).toEqual({ kind: 'imported', channel: 'chat' })
})

/**
 * Creates a DynamoDB Work Item client whose first create persists and whose later creates
 * fail the deterministic-ID condition, so retries exercise the idempotent replay path.
 *
 * @returns The client under test.
 */
function createIdempotentReplayClient() {
  let persistedItem: Record<string, unknown> | undefined
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'QueryCommand') {
        return { Items: persistedItem ? [persistedItem] : [] }
      }
      if (command.constructor.name === 'GetCommand') {
        return { Item: persistedItem }
      }
      if (command.constructor.name === 'TransactWriteCommand') {
        const nextItem = readTransactionPutItem(command.input, 'WorkItemsTable')
        if (!persistedItem) {
          if (!nextItem) throw new Error('Work Item transaction Put was not captured.')
          persistedItem = nextItem
          return {}
        }
        const transactItems = command.input.TransactItems
        const error = new Error('The caller-selected Work Item already exists.')
        error.name = 'TransactionCanceledException'
        Object.assign(error, {
          CancellationReasons: Array.isArray(transactItems)
            ? transactItems.map((_, index) => ({
                Code: index === 0 ? 'ConditionalCheckFailed' : 'None',
              }))
            : [],
        })
        throw error
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  return new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )
}

/**
 * Builds an idempotent create body with the given contributor list.
 *
 * @param contributorAssignments - Server-normalized contributors for this attempt.
 * @returns A create request bound to one caller-selected resource ID.
 */
function createIdempotentContributorCreateBody(
  contributorAssignments: WorkItemContributorAssignment[],
) {
  return {
    title: 'Idempotent contributors',
    assigneeUserId: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    schedule: createDueDateSchedule('2026-08-14'),
    priority: 'high',
    idempotencyResourceId: 'caller-selected-contributors',
    contributorAssignments,
  }
}

test('DynamoDB idempotent Work Item create replays when only assignment IDs and order differ', async () => {
  const client = createIdempotentReplayClient()
  const created = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    createIdempotentContributorCreateBody([
      { assignmentId: 'a'.repeat(32), memberUserId: 'sato@example.com', status: 'planned' },
      { assignmentId: 'b'.repeat(32), memberUserId: 'suzuki@example.com', status: 'planned' },
    ]),
    'demo@example.com',
  )

  const replay = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    createIdempotentContributorCreateBody([
      { assignmentId: 'c'.repeat(32), memberUserId: 'suzuki@example.com', status: 'planned' },
      { assignmentId: 'd'.repeat(32), memberUserId: 'sato@example.com', status: 'planned' },
    ]),
    'demo@example.com',
  )

  expect(replay).toEqual({ ...created, idempotentReplay: true })
})

test('DynamoDB idempotent Work Item create conflicts when the contributor list differs', async () => {
  const client = createIdempotentReplayClient()
  await client.createTeamIssue(
    'workspace-1',
    'core-team',
    createIdempotentContributorCreateBody([
      { assignmentId: 'a'.repeat(32), memberUserId: 'sato@example.com', status: 'planned' },
    ]),
    'demo@example.com',
  )

  await expect(client.createTeamIssue(
    'workspace-1',
    'core-team',
    createIdempotentContributorCreateBody([
      { assignmentId: 'a'.repeat(32), memberUserId: 'suzuki@example.com', status: 'planned' },
    ]),
    'demo@example.com',
  )).rejects.toMatchObject({ code: 'ConditionalCheckFailedException', status: 409 })
})

test('DynamoDB idempotent Work Item create compares acceptance criteria by text only', async () => {
  const client = createIdempotentReplayClient()
  /**
   * Builds the create body with the given acceptance criteria.
   *
   * @param criteria - Acceptance criteria for this attempt.
   * @returns A create request bound to one caller-selected resource ID.
   */
  const body = (criteria: { id: string; text: string; satisfied: boolean }[]) => ({
    ...createIdempotentContributorCreateBody([]),
    acceptanceCriteria: criteria,
  })
  const created = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    body([{ id: 'a'.repeat(32), text: 'Tests pass', satisfied: false }]),
    'demo@example.com',
  )

  // A retry generates new criterion IDs, so only the texts identify the same request.
  const replay = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    body([{ id: 'b'.repeat(32), text: 'Tests pass', satisfied: false }]),
    'demo@example.com',
  )
  expect(replay).toEqual({ ...created, idempotentReplay: true })
  await expect(client.createTeamIssue(
    'workspace-1',
    'core-team',
    body([{ id: 'a'.repeat(32), text: 'Docs updated', satisfied: false }]),
    'demo@example.com',
  )).rejects.toMatchObject({ code: 'ConditionalCheckFailedException', status: 409 })
})

test('DynamoDB idempotent Work Item create replays a shared-calendar schedule after the calendar changed', async () => {
  const client = createIdempotentReplayClient()
  /**
   * Builds the create body on the given shared calendar rules.
   *
   * @param holidays - Days off the shared calendar resolved for this attempt.
   * @returns A create request bound to one caller-selected resource ID.
   */
  const body = (holidays: string[]) => ({
    ...createIdempotentContributorCreateBody([]),
    schedule: {
      ...createDueDateSchedule('2026-08-14'),
      calendarPolicy: { ...createDueDateSchedule('2026-08-14').calendarPolicy, holidays, calendarSource: 'shared' },
    },
  })
  const created = await client.createTeamIssue('workspace-1', 'core-team', body([]), 'demo@example.com')

  // The retry resolves the shared calendar again after a day off was added to it (ADR 0058).
  const replay = await client.createTeamIssue('workspace-1', 'core-team', body(['2026-08-10']), 'demo@example.com')

  expect(replay).toEqual({ ...created, idempotentReplay: true })
  await expect(client.createTeamIssue(
    'workspace-1',
    'core-team',
    { ...body([]), schedule: { ...body([]).schedule, dueDate: '2026-08-17' } },
    'demo@example.com',
  )).rejects.toMatchObject({ code: 'ConditionalCheckFailedException', status: 409 })
})

test('DynamoDB idempotent Work Item create replays a shared date range whose end date the calendar moved', async () => {
  const client = createIdempotentReplayClient()
  /**
   * Builds a one-day shared date-range create.
   *
   * @param startDate - First day of the range.
   * @param endDate - Last day the shared calendar placed for this attempt.
   * @param holidays - Days off the shared calendar resolved for this attempt.
   * @returns A create request bound to one caller-selected resource ID.
   */
  const body = (startDate: string, endDate: string, holidays: string[]) => ({
    ...createIdempotentContributorCreateBody([]),
    dueDate: endDate,
    schedule: {
      mode: 'date-range',
      startDate,
      endDate,
      durationDays: 1,
      calendarPolicy: { ...createDueDateSchedule('2026-08-14').calendarPolicy, holidays, calendarSource: 'shared' },
    },
  })
  const created = await client.createTeamIssue('workspace-1', 'core-team', body('2026-08-10', '2026-08-10', []), 'demo@example.com')

  // Monday became a day off before the retry, so keeping the duration moved the end date (ADR 0058).
  const replay = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    body('2026-08-10', '2026-08-11', ['2026-08-10']),
    'demo@example.com',
  )

  expect(replay).toEqual({ ...created, idempotentReplay: true })
  await expect(client.createTeamIssue(
    'workspace-1',
    'core-team',
    body('2026-08-11', '2026-08-11', []),
    'demo@example.com',
  )).rejects.toMatchObject({ code: 'ConditionalCheckFailedException', status: 409 })
})

test('DynamoDB Work Item persists and re-reads explicit schedule replacements', async () => {
  let persistedItem: Record<string, unknown> | undefined
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'QueryCommand') {
        return { Items: persistedItem ? [persistedItem] : [] }
      }
      if (command.constructor.name === 'GetCommand') {
        return { Item: persistedItem }
      }
      if (command.constructor.name === 'TransactWriteCommand') {
        const putItem = readTransactionPutItem(command.input, 'WorkItemsTable')
        if (putItem) {
          persistedItem = putItem
        }
        const updateValues = readTransactionUpdateValues(command.input, 'WorkItemsTable')
        if (persistedItem && updateValues) {
          persistedItem = {
            ...persistedItem,
            schemaVersion: updateValues[':schemaVersion'],
            revision: updateValues[':nextRevision'],
            updatedAt: updateValues[':updatedAt'],
            dueDate: updateValues[':dueDate'],
            dueDateUpdatedAt:
              updateValues[':dueDateUpdatedAt'] ?? persistedItem.dueDateUpdatedAt,
            priority: updateValues[':priority'] ?? persistedItem.priority,
            priorityUpdatedAt:
              updateValues[':priorityUpdatedAt'] ?? persistedItem.priorityUpdatedAt,
            schedule: updateValues[':schedule'],
          }
        }
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )
  const dateRangeSchedule = {
    mode: 'date-range',
    startDate: '2026-08-03',
    endDate: '2026-08-07',
    durationDays: 5,
    plannedEffortMinutes: 1_800,
    calendarPolicy: {
      timeZone: 'Asia/Tokyo',
      workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      holidays: ['2026-08-11'],
    },
  }

  const created = await client.createTeamIssue(
    'user#demo@example.com',
    'core-team',
    {
      title: 'Scheduled Work Item',
      assigneeUserId: 'sato@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: dateRangeSchedule,
      priority: 'high',
    },
    'demo@example.com',
  )

  expect(created.issue).toMatchObject({
    schemaVersion: 2,
    dueDate: '2026-08-07',
    schedule: dateRangeSchedule,
  })
  expect(created.issue.priorityUpdatedAt).toBe(created.issue.createdAt)
  expect(created.issue.dueDateUpdatedAt).toBe(created.issue.createdAt)
  await expect(client.getTeamIssueDetail(
    'user#demo@example.com',
    'core-team',
    created.issue.id,
    { consistentIssueRead: true, includeEvents: false },
  )).resolves.toMatchObject({
    issue: {
      dueDate: '2026-08-07',
      schedule: dateRangeSchedule,
    },
  })

  const milestoneSchedule = {
    mode: 'milestone',
    startDate: '2026-08-12',
    endDate: '2026-08-12',
    durationDays: 0,
    plannedEffortMinutes: 60,
    calendarPolicy: {
      timeZone: 'Asia/Tokyo',
      workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      holidays: ['2026-08-11'],
    },
  }
  const updated = await client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    created.issue.id,
    {
      expectedRevision: 1,
      schedule: milestoneSchedule,
    },
    'demo@example.com',
  )

  expect(updated.issue).toMatchObject({
    schemaVersion: 2,
    revision: 2,
    dueDate: '2026-08-12',
    schedule: milestoneSchedule,
  })
  expect(updated.issue.dueDateUpdatedAt).toBe(updated.issue.updatedAt)
  expect(updated.issue.priorityUpdatedAt).toBe(created.issue.priorityUpdatedAt)
  await expect(client.getTeamIssueDetail(
    'user#demo@example.com',
    'core-team',
    created.issue.id,
    { consistentIssueRead: true, includeEvents: false },
  )).resolves.toMatchObject({
    issue: {
      revision: 2,
      dueDate: '2026-08-12',
      schedule: milestoneSchedule,
    },
  })

  const deadlineUpdated = await client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    created.issue.id,
    {
      expectedRevision: 2,
      schedule: {
        calendarPolicy: milestoneSchedule.calendarPolicy,
        dueDate: '2026-08-13',
        mode: 'due-date',
        plannedEffortMinutes: 60,
      },
    },
    'demo@example.com',
  )

  expect(deadlineUpdated.issue).toMatchObject({
    dueDate: '2026-08-13',
    revision: 3,
    schedule: {
      calendarPolicy: milestoneSchedule.calendarPolicy,
      dueDate: '2026-08-13',
      mode: 'due-date',
      plannedEffortMinutes: 60,
    },
  })
  expect(deadlineUpdated.issue.dueDateUpdatedAt).toBe(deadlineUpdated.issue.updatedAt)
  expect(deadlineUpdated.issue.priorityUpdatedAt).toBe(created.issue.priorityUpdatedAt)

  const priorityUpdated = await client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    created.issue.id,
    {
      expectedRevision: 3,
      priority: 'medium',
    },
    'demo@example.com',
  )

  expect(priorityUpdated.issue.priority).toBe('medium')
  expect(priorityUpdated.issue.priorityUpdatedAt).toBe(priorityUpdated.issue.updatedAt)
  expect(priorityUpdated.issue.dueDateUpdatedAt).toBe(deadlineUpdated.issue.dueDateUpdatedAt)
})

test('DynamoDB Work Item writes reject invalid schedules before persistence', async () => {
  const dynamoDbClient = new DynamoDBClient({
    credentials: {
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
    },
    region: 'us-east-1',
  })
  const documentClient = DynamoDBDocumentClient.from(dynamoDbClient)
  const sendSpy = spyOn(documentClient, 'send')
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    dynamoDbClient,
    false,
  )
  const expectedFailure = {
    code: 'InvalidWorkItemScheduleDate',
    status: 400,
  }

  await expect(client.createTeamIssue(
    'user#demo@example.com',
    'core-team',
    {
      title: 'Impossible date',
      assigneeUserId: 'sato@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: {
        calendarPolicy: {
          holidays: [],
          timeZone: 'UTC',
          workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        },
        dueDate: '2026-02-29',
        mode: 'due-date',
      },
      priority: 'high',
    },
    'demo@example.com',
  )).rejects.toMatchObject(expectedFailure)
  await expect(client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    'impossible-date',
    {
      expectedRevision: 1,
      schedule: {
        calendarPolicy: {
          holidays: [],
          timeZone: 'UTC',
          workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
        },
        dueDate: '2026-02-29',
        mode: 'due-date',
      },
    },
    'demo@example.com',
  )).rejects.toMatchObject(expectedFailure)
  await expect(client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    'impossible-duration',
    {
      expectedRevision: 1,
      schedule: {
        mode: 'date-range',
        startDate: '2026-08-03',
        endDate: '2026-08-07',
        durationDays: 4,
        calendarPolicy: {
          timeZone: 'UTC',
          workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
          holidays: [],
        },
      },
    },
    'demo@example.com',
  )).rejects.toMatchObject({
    code: 'WorkItemScheduleDurationMismatch',
    status: 400,
  })

  expect(sendSpy).not.toHaveBeenCalled()
  documentClient.destroy()
})

test('DynamoDB Work Item archive updates reject timestamps outside the canonical window', async () => {
  const commandNames: string[] = []
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryTeamId: 'user#demo@example.com#team#core-team',
    teamId: 'core-team',
    issueId: 'archive-window',
    sortOrder: 10,
    title: 'Archive window',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = {
    async send(command: { constructor: { name: string } }) {
      commandNames.push(command.constructor.name)
      return { Item: currentIssue }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )
  const expectedFailure = {
    code: 'InvalidProjectWrite',
    message: 'Issue archive timestamp is invalid.',
    status: 400,
  }

  await expect(client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    'archive-window',
    {
      archivedAt: '2026-07-11T23:59:59.999Z',
      expectedRevision: 1,
    },
    'demo@example.com',
  )).rejects.toMatchObject(expectedFailure)
  await expect(client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    'archive-window',
    {
      archivedAt: '+010000-01-01T00:00:00.000Z',
      expectedRevision: 1,
    },
    'demo@example.com',
  )).rejects.toMatchObject(expectedFailure)
  await expect(client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    'archive-window',
    {
      archivedAt: currentIssue.createdAt,
      expectedRevision: 1,
    },
    'demo@example.com',
  )).resolves.toMatchObject({
    issue: {
      archivedAt: currentIssue.createdAt,
      archivedBy: 'demo@example.com',
    },
  })

  expect(commandNames).toEqual([
    'GetCommand',
    'GetCommand',
    'GetCommand',
    'TransactWriteCommand',
  ])
})

test('DynamoDB Work Item client increments revision with an atomic CAS update', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  let preparedResponse: unknown
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryTeamId: 'user#demo@example.com#team#core-team',
    directoryProjectId: 'user#demo@example.com#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'wireframe',
    sortOrder: 10,
    title: 'Wireframe',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  let reads = 0
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'GetCommand') {
        reads += 1
        return {
          Item: reads === 1
            ? currentIssue
            : {
                ...currentIssue,
                revision: 2,
                workflowStatusId: 'done',
                statusCategory: 'completed',
              },
        }
      }

      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.updateTeamIssue(
    'user#demo@example.com',
    'core-team',
    'wireframe',
    {
      workflowSchemaVersion: 1,
      workflowStatusId: 'done',
      statusCategory: 'completed',
      customFieldValues: {},
      expectedRevision: 1,
      schedule: createDueDateSchedule('2026-06-05'),
    },
    'demo@example.com',
    undefined,
    {
      async prepare(response) {
        preparedResponse = response
        return {
          transactWriteItem: {
            Put: {
              TableName: 'DeveloperPlatformTable',
              Item: { entryType: 'idempotency', value: { state: 'completed' } },
            },
          },
        }
      },
    },
  )).resolves.toMatchObject({
    issue: {
      schemaVersion: 2,
      revision: 2,
      workflowStatusId: 'done',
      dueDate: '2026-06-05',
      schedule: {
        mode: 'due-date',
        dueDate: '2026-06-05',
      },
    },
  })
  const transaction = sentCommands.find((command) => command.name === 'TransactWriteCommand')
  const transactItems = transaction?.input.TransactItems
  // Only leaving a closed state marks a reopen.
  expect(JSON.stringify(transactItems)).not.toContain('reopenedAt')
  expect(Array.isArray(transactItems) ? transactItems[0] : undefined).toMatchObject({
    Update: {
      ExpressionAttributeValues: {
        ':expectedRevision': 1,
        ':nextRevision': 2,
        ':dueDate': '2026-06-05',
        ':schedule': {
          mode: 'due-date',
          dueDate: '2026-06-05',
        },
        ':customerCompletionPreparationRevision': 2,
        ':customerCompletionPreparationAt': expect.any(String),
      },
      ExpressionAttributeNames: expect.objectContaining({
        '#customerCompletionPreparationAt': 'customerCompletionPreparationAt',
        '#customerCompletionPreparationRevision': 'customerCompletionPreparationRevision',
      }),
      UpdateExpression: expect.stringContaining(
        '#customerCompletionPreparationRevision = :customerCompletionPreparationRevision',
      ),
      ConditionExpression:
        'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND ' +
        '#revision = :expectedRevision',
    },
  })
  expect(Array.isArray(transactItems) ? transactItems.at(-1) : undefined).toMatchObject({
    Put: { TableName: 'DeveloperPlatformTable' },
  })
  expect(preparedResponse).toMatchObject({
    status: 200,
    body: { id: 'wireframe', revision: 2, workflowStatusId: 'done' },
  })
})

test('DynamoDB Work Item clears the Customer completion marker when leaving completion', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  const currentIssue = {
    ...createScheduleCascadeIssue('core-team', 'reopened'),
    revision: 3,
    workflowStatusId: 'done',
    statusCategory: 'completed',
    customerCompletionPreparationAt: '2026-07-20T00:00:00.000Z',
    customerCompletionPreparationRevision: 3,
  }
  const auditContext = createMutationAuditContext({
    workspaceId: 'workspace-1',
    actor: { id: 'demo@example.com', kind: 'user' },
    idempotencyKey: 'reopen-customer-notifications',
    occurredAt: '2026-07-20T00:00:00.000Z',
    request: { method: 'PATCH', path: '/api/teams/core-team/issues/reopened' },
    source: { kind: 'api', requestId: 'reopen-customer-notifications' },
  })
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
    'AuditTable',
  )

  const updated = await client.updateTeamIssue(
    'workspace-1',
    'core-team',
    'reopened',
    {
      expectedRevision: 3,
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'started',
    },
    'demo@example.com',
    auditContext,
  )

  expect(updated.issue).toMatchObject({
    revision: 4,
    workflowStatusId: 'todo',
    statusCategory: 'started',
  })
  expect(updated.issue).not.toHaveProperty('customerCompletionPreparationAt')
  expect(updated.issue).not.toHaveProperty('customerCompletionPreparationRevision')

  const transaction = sentCommands.find((command) => command.name === 'TransactWriteCommand')
  const transactItems = transaction?.input.TransactItems
  // Read the reopen fields before toMatchObject below can replace them with matchers.
  const firstItem = Array.isArray(transactItems) ? transactItems[0] : undefined
  const reopenUpdate = isUnknownRecord(firstItem) && isUnknownRecord(firstItem.Update)
    ? firstItem.Update
    : undefined
  const reopenUpdateExpression = reopenUpdate?.UpdateExpression
  const reopenValues = isUnknownRecord(reopenUpdate?.ExpressionAttributeValues)
    ? reopenUpdate.ExpressionAttributeValues
    : undefined
  const reopenedAt = reopenValues?.[':reopenedAt']
  const reopenUpdatedAt = reopenValues?.[':updatedAt']
  expect(Array.isArray(transactItems) ? transactItems[0] : undefined).toMatchObject({
    Update: {
      ExpressionAttributeNames: expect.objectContaining({
        '#customerCompletionPreparationAt': 'customerCompletionPreparationAt',
        '#customerCompletionPreparationRevision': 'customerCompletionPreparationRevision',
      }),
      UpdateExpression: expect.stringContaining(
        'REMOVE #customerCompletionPreparationAt, #customerCompletionPreparationRevision',
      ),
    },
  })
  // Reopening restarts overdue escalation, which is keyed by this time.
  if (typeof reopenUpdateExpression !== 'string') throw new Error('Expected the update expression')
  expect(reopenUpdateExpression).toContain('#reopenedAt = :reopenedAt')
  // A started Work Item is read by every schedule run for the stale reminder.
  expect(reopenUpdateExpression).toContain('#notificationDueKey = :notificationDueKey')
  expect(reopenValues?.[':notificationDueKey']).toBe('0000-00-00')
  expect(updated.issue).not.toHaveProperty('notificationDueKey')
  if (typeof reopenedAt !== 'string' || typeof reopenUpdatedAt !== 'string') {
    throw new Error('Expected the reopen and update timestamps')
  }
  expect(reopenedAt).toBe(reopenUpdatedAt)
  expect(Array.isArray(transactItems)
    ? transactItems.find((item) => {
        if (!isUnknownRecord(item) || !isUnknownRecord(item.Put)) return false
        return item.Put.TableName === 'AuditTable'
      })
    : undefined).toMatchObject({
    Put: {
      Item: {
        metadata: { completionReopened: true },
      },
    },
  })
})

test('DynamoDB Work Item delete atomically stores its replay receipt', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 3,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId: 'obsolete',
    sortOrder: 10,
    title: 'Obsolete',
    assigneeUserId: 'demo@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  let preparedResponse: unknown
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.deleteTeamIssue(
    'workspace-1',
    'core-team',
    'obsolete',
    3,
    'demo@example.com',
    undefined,
    {
      async prepare(response) {
        preparedResponse = response
        return {
          transactWriteItem: {
            Put: {
              TableName: 'DeveloperPlatformTable',
              Item: { entryType: 'idempotency', value: { state: 'completed' } },
            },
          },
        }
      },
    },
    [
      {
        kind: 'external-links',
        transactWriteItem: {
          Put: {
            TableName: 'DeveloperPlatformTable',
            Item: {
              entryType: 'work-item-link-fence',
              activeLinkCount: 0,
            },
          },
        },
      },
      {
        kind: 'document-backlinks',
        transactWriteItem: {
          Put: {
            TableName: 'DocumentsTable',
            Item: {
              entryType: 'work-item-document-backlink-fence',
              activeBacklinkCount: 0,
            },
          },
        },
      },
    ],
  )).resolves.toMatchObject({ issue: { id: 'obsolete', revision: 3 } })

  const transaction = sentCommands.find((command) => command.name === 'TransactWriteCommand')
  const transactItems = transaction?.input.TransactItems
  expect(Array.isArray(transactItems) ? transactItems[0] : undefined).toMatchObject({
    Delete: {
      TableName: 'IssuesTable',
      ExpressionAttributeValues: { ':expectedRevision': 3 },
    },
  })
  expect(Array.isArray(transactItems) ? transactItems[1] : undefined).toMatchObject({
    Put: {
      TableName: 'DeveloperPlatformTable',
      Item: { entryType: 'work-item-link-fence', activeLinkCount: 0 },
    },
  })
  expect(Array.isArray(transactItems) ? transactItems[2] : undefined).toMatchObject({
    Put: {
      TableName: 'DocumentsTable',
      Item: {
        entryType: 'work-item-document-backlink-fence',
        activeBacklinkCount: 0,
      },
    },
  })
  expect(Array.isArray(transactItems) ? transactItems.at(-2) : undefined).toMatchObject({
    Put: { TableName: 'DeveloperPlatformTable' },
  })
  // The deleted Work Item's member index row goes last (ADR 0038).
  expect(Array.isArray(transactItems) ? transactItems.at(-1) : undefined).toMatchObject({
    Delete: { Key: { directoryTeamId: 'workspace-1#member-work-items#demo@example.com' } },
  })
  expect(preparedResponse).toEqual({ status: 204, body: null })
})

test('DynamoDB Work Item client classifies configuration conflicts from the actual transaction layout', async () => {
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    directoryProjectId: 'workspace-1#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'wireframe',
    sortOrder: 10,
    title: 'Wireframe',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const auditContext = createMutationAuditContext({
    workspaceId: 'workspace-1',
    actor: { id: 'demo@example.com', kind: 'user' },
    idempotencyKey: 'configuration-conflict',
    occurredAt: '2026-07-12T00:00:00.000Z',
    request: { method: 'PATCH', path: '/api/teams/core-team/issues/wireframe' },
    source: { kind: 'api', requestId: 'configuration-conflict' },
  })
  const configurationConditionChecks: NonNullable<
    TransactWriteCommandInput['TransactItems']
  > = [{
    ConditionCheck: {
      TableName: 'ConfigurationTable',
      Key: { workspaceId: 'workspace-1', scopeKey: 'WORK_ITEM_CONFIGURATION#TEAM#core-team' },
      ConditionExpression: '#revision = :expectedRevision',
      ExpressionAttributeNames: { '#revision': 'revision' },
      ExpressionAttributeValues: { ':expectedRevision': 1 },
    },
  }]

  for (const operation of ['create', 'update'] as const) {
    for (const auditEnabled of [false, true]) {
      let configurationConditionIndex = -1
      const documentClient = {
        async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
          if (command.constructor.name === 'QueryCommand') {
            return { Items: [] }
          }
          if (command.constructor.name === 'GetCommand') {
            return readGetCommandIssueId(command) === currentIssue.issueId ? { Item: currentIssue } : {}
          }
          if (command.constructor.name === 'TransactWriteCommand') {
            const transactItems = command.input.TransactItems as Array<{
              ConditionCheck?: { TableName?: string }
            }>
            configurationConditionIndex = transactItems.findIndex((item) =>
              item.ConditionCheck?.TableName === 'ConfigurationTable'
            )
            const error = new Error('Transaction was canceled.')
            error.name = 'TransactionCanceledException'
            Object.assign(error, {
              CancellationReasons: transactItems.map((_, index) => ({
                Code: index === configurationConditionIndex ? 'ConditionalCheckFailed' : 'None',
              })),
            })
            throw error
          }
          return {}
        },
      } as unknown as DynamoDBDocumentClient
      const client = new DynamoDbTeamIssuesClient(
        'IssuesTable',
        'IssueEventsTable',
        withWorkItemKeyCounter(documentClient),
        {} as DynamoDBClient,
        false,
        auditEnabled ? 'AuditTable' : undefined,
      )
      const mutation = operation === 'create'
        ? client.createTeamIssue(
            'workspace-1',
            'core-team',
            {
              title: 'New Work Item',
              assigneeUserId: 'sato@example.com',
              workflowSchemaVersion: 1,
              workflowStatusId: 'todo',
              statusCategory: 'unstarted',
              customFieldValues: {},
              schedule: createDueDateSchedule('2026-07-20'),
              priority: 'medium',
              configurationConditionChecks,
            },
            'demo@example.com',
            auditEnabled ? auditContext : undefined,
          )
        : client.updateTeamIssue(
            'workspace-1',
            'core-team',
            'wireframe',
            {
              workflowSchemaVersion: 1,
              workflowStatusId: 'done',
              statusCategory: 'completed',
              customFieldValues: {},
              expectedRevision: 1,
              configurationConditionChecks,
            },
            'demo@example.com',
            auditEnabled ? auditContext : undefined,
          )

      await expect(mutation).rejects.toMatchObject({
        code: 'WorkItemConfigurationRevisionConflict',
        status: 409,
      })
      expect(configurationConditionIndex).toBe(auditEnabled ? 3 : 2)
    }
  }
})

test('DynamoDB Work Item client reports a taken Document element reservation apart from a Document access change', async () => {
  await withTestEnvironment({
    WORKSPACE_ACCESS_TABLE_NAME: 'WorkspaceAccessTable',
    PLANNING_TABLE_NAME: 'PlanningTable',
  }, async () => {
    const documentConversionTransactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = [
      {
        Put: {
          TableName: 'DocumentsTable',
          Item: { workspaceId: 'workspace-1', recordKey: 'DOCUMENT_WORK_ITEM#minutes#item:actions:item-1' },
          ConditionExpression: 'attribute_not_exists(recordKey)',
        },
      },
      {
        ConditionCheck: {
          TableName: 'DocumentsTable',
          Key: { workspaceId: 'workspace-1', recordKey: 'DOCUMENT#minutes' },
          ConditionExpression: 'revision = :revision',
          ExpressionAttributeValues: { ':revision': 3 },
        },
      },
    ]
    /**
     * Reads the table an item of the create transaction writes or checks.
     *
     * @param item - Transaction item.
     * @returns Its table name.
     */
    const tableOf = (item: unknown): unknown => {
      if (typeof item !== 'object' || item === null) return undefined
      for (const operation of ['Put', 'Update', 'ConditionCheck', 'Delete']) {
        const body: unknown = Reflect.get(item, operation)
        if (typeof body === 'object' && body !== null) return Reflect.get(body, 'TableName')
      }
      return undefined
    }
    const documentConversionDeletedWorkItemGuard = {
      ConditionCheck: {
        TableName: 'DocumentsTable',
        Key: { workspaceId: 'workspace-1', recordKey: 'BACKLINK_TARGET_FENCE#work-item#new' },
        ConditionExpression: 'attribute_not_exists(deletedAt)',
      },
    }
    const reservation = documentConversionTransactItems[0]
    const documentGuard = documentConversionTransactItems[1]
    // A racing conversion also bumps the Planning revision, and the taken reservation still
    // decides the outcome; a failed membership fence is reported as an access change.
    for (const [failsItem, code] of [
      [(item: unknown) => item === reservation, 'DocumentWorkItemSourceConverted'],
      [(item: unknown) => item === documentGuard, 'DocumentAuthorizationChanged'],
      [
        (item: unknown) => item === reservation || tableOf(item) === 'PlanningTable',
        'DocumentWorkItemSourceConverted',
      ],
      [
        (item: unknown) => item === reservation || tableOf(item) === 'WorkspaceAccessTable',
        'WorkItemAuthorizationChanged',
      ],
      // A Document guard failing with the reservation means the creator's Document access changed.
      [(item: unknown) => item === reservation || item === documentGuard, 'DocumentAuthorizationChanged'],
      // The Work Item ID was deleted after the reservation step read it: converted again under a
      // new key, also when the reservation or an access guard failed with it.
      [(item: unknown) => item === documentConversionDeletedWorkItemGuard, 'DocumentWorkItemDeleted'],
      [
        (item: unknown) =>
          item === documentConversionDeletedWorkItemGuard || item === reservation || item === documentGuard,
        'DocumentWorkItemDeleted',
      ],
      [
        (item: unknown) =>
          item === documentConversionDeletedWorkItemGuard || tableOf(item) === 'WorkspaceAccessTable',
        'WorkItemAuthorizationChanged',
      ],
    ] as const) {
      let committedItems: unknown[] = []
      const documentClient = {
        async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
          if (command.constructor.name === 'QueryCommand') return { Items: [] }
          if (command.constructor.name === 'GetCommand') return {}
          if (command.constructor.name === 'TransactWriteCommand') {
            const transactItems = command.input.TransactItems as unknown[]
            committedItems = transactItems
            const error = new Error('Transaction was canceled.')
            error.name = 'TransactionCanceledException'
            Object.assign(error, {
              CancellationReasons: transactItems.map((_, index) => ({
                Code: failsItem(transactItems[index]) ? 'ConditionalCheckFailed' : 'None',
              })),
            })
            throw error
          }
          return {}
        },
      } as unknown as DynamoDBDocumentClient
      const client = new DynamoDbTeamIssuesClient(
        'IssuesTable',
        'IssueEventsTable',
        withWorkItemKeyCounter(documentClient),
        {} as DynamoDBClient,
        false,
        'AuditTable',
      )

      await expect(client.createTeamIssue(
        'workspace-1',
        'core-team',
        {
          title: 'Send the minutes',
          assigneeUserId: 'sato@example.com',
          workflowSchemaVersion: 1,
          workflowStatusId: 'todo',
          statusCategory: 'unstarted',
          customFieldValues: {},
          schedule: createDueDateSchedule('2026-07-20'),
          priority: 'medium',
          idempotentIssueId: `web-${'a'.repeat(48)}`,
          idempotentRequestDigest: 'b'.repeat(64),
          documentConversionTransactItems,
          documentConversionDeletedWorkItemGuard,
          // The creator's Planning fence is the Planning revision increment a racing conversion bumps.
          authorizationSnapshot: {
            workspaceId: 'workspace-1',
            memberKey: 'demo@example.com',
            workspaceMemberVersion: 7,
            planningRevision: 0,
          },
        },
        'demo@example.com',
        createMutationAuditContext({
          workspaceId: 'workspace-1',
          actor: { id: 'demo@example.com', kind: 'user' },
          idempotencyKey: 'document-conversion',
          occurredAt: '2026-07-12T00:00:00.000Z',
          request: { method: 'POST', path: '/api/teams/core-team/issues' },
          source: { kind: 'api', requestId: 'document-conversion' },
        }),
      )).rejects.toMatchObject({ status: code === 'DocumentWorkItemDeleted' ? 404 : 409, code })
      expect(committedItems).toEqual(expect.arrayContaining([
        ...documentConversionTransactItems,
        documentConversionDeletedWorkItemGuard,
      ]))
    }
  })
})

test('DynamoDB Work Item client compiles authorization snapshots inside the adapter', async () => {
  await withTestEnvironment({
    WORKSPACE_ACCESS_TABLE_NAME: 'WorkspaceAccessTable',
    PLANNING_TABLE_NAME: 'PlanningTable',
    ENTERPRISE_IDENTITY_TABLE_NAME: 'EnterpriseIdentityTable',
  }, async () => {
    let transactItems: TransactWriteCommandInput['TransactItems']
    const documentClient = {
      async send(command: { input: TransactWriteCommandInput; constructor: { name: string } }) {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        if (command.constructor.name === 'TransactWriteCommand') {
          transactItems = command.input.TransactItems
        }
        return {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'IssuesTable',
      'IssueEventsTable',
      withWorkItemKeyCounter(documentClient),
      {} as DynamoDBClient,
      false,
    )

    await client.createTeamIssue(
      'workspace-1',
      'core-team',
      {
        title: 'Snapshot-protected Work Item',
        assigneeUserId: 'sato@example.com',
        workflowSchemaVersion: 1,
        workflowStatusId: 'todo',
        statusCategory: 'unstarted',
        customFieldValues: {},
        schedule: createDueDateSchedule('2026-07-20'),
        priority: 'medium',
        authorizationSnapshot: {
          workspaceId: 'workspace-1',
          memberKey: 'Demo@Example.com',
          workspaceMemberVersion: 7,
          planningRevision: 0,
          enterpriseControlRevision: 3,
        },
      },
      'demo@example.com',
    )

    // DynamoDB rejects a transaction with two operations on one item.
    const itemKeys = (transactItems ?? []).map((item) => {
      const keyed = item.ConditionCheck ?? item.Update ?? item.Delete
      return JSON.stringify(keyed ? [keyed.TableName, keyed.Key] : [item.Put?.TableName, item.Put?.Item])
    })
    expect(new Set(itemKeys).size).toBe(itemKeys.length)
    // The trailing key reservation and member index row are covered by the creation tests.
    expect(transactItems?.slice(2, -2)).toMatchObject([
      {
        ConditionCheck: expect.objectContaining({
          TableName: 'WorkspaceAccessTable',
          Key: {
            workspaceId: 'workspace-1',
            recordKey: 'MEMBER#demo@example.com',
          },
          ExpressionAttributeValues: expect.objectContaining({
            ':authorization2': 7,
          }),
        }),
      },
      {
        ConditionCheck: expect.objectContaining({
          TableName: 'EnterpriseIdentityTable',
          Key: {
            scopeKey: 'WORKSPACE#workspace-1',
            recordKey: 'CONTROL',
          },
          ExpressionAttributeValues: expect.objectContaining({
            ':authorization0': 3,
          }),
        }),
      },
      {
        Update: expect.objectContaining({
          TableName: 'PlanningTable',
          Key: {
            workspaceId: 'FENCE#workspace-1',
            recordKey: 'META',
          },
          // The counter tells this Work Item advance apart from Planning changes.
          UpdateExpression: expect.stringContaining(
            'ADD #revision :increment, #sourceRevisionCount :increment',
          ),
          // The Planning fence is part of the increment, because DynamoDB rejects a second
          // operation on the same row in one transaction.
          ConditionExpression: expect.stringMatching(/\) AND \(.*attribute_not_exists/u),
          ExpressionAttributeNames: expect.objectContaining({
            '#sourceRevisionCount': 'sourceRevisionCount',
          }),
          ExpressionAttributeValues: expect.objectContaining({
            ':increment': 1,
            ':authorization1': 0,
          }),
        }),
      },
    ])
  })
})

test('DynamoDB Work Item client keeps the snapshot membership version when the actor adds themselves', async () => {
  await withTestEnvironment({
    WORKSPACE_ACCESS_TABLE_NAME: 'WorkspaceAccessTable',
    PLANNING_TABLE_NAME: 'PlanningTable',
  }, async () => {
    let transactItems: TransactWriteCommandInput['TransactItems']
    const documentClient = {
      async send(command: { input: TransactWriteCommandInput; constructor: { name: string } }) {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        if (command.constructor.name === 'TransactWriteCommand') {
          transactItems = command.input.TransactItems
        }
        return {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'IssuesTable',
      'IssueEventsTable',
      withWorkItemKeyCounter(documentClient),
      {} as DynamoDBClient,
      false,
    )
    /**
     * Builds the expected active-member ConditionCheck for a contributor.
     * @param memberKey Workspace member key.
     * @param version Member version the check pins.
     * @returns The expected transaction item.
     */
    const memberCheck = (memberKey: string, version: number) => ({
      ConditionCheck: {
        TableName: 'WorkspaceAccessTable',
        Key: { workspaceId: 'workspace-1', recordKey: `MEMBER#${memberKey}` },
        ConditionExpression: '#status = :active AND #version = :version',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: { ':active': 'active', ':version': version },
      },
    })

    await client.createTeamIssue(
      'workspace-1',
      'core-team',
      {
        title: 'Self-assigned contributor',
        assigneeUserId: 'sato@example.com',
        workflowSchemaVersion: 1,
        workflowStatusId: 'todo',
        statusCategory: 'unstarted',
        customFieldValues: {},
        schedule: createDueDateSchedule('2026-07-20'),
        priority: 'medium',
        // The contributor check read the actor's row after a change bumped it to version 8.
        authorizationConditionChecks: [memberCheck('demo@example.com', 8), memberCheck('suzuki@example.com', 3)],
        authorizationSnapshot: {
          workspaceId: 'workspace-1',
          memberKey: 'demo@example.com',
          workspaceMemberVersion: 7,
          planningRevision: 0,
        },
      },
      'demo@example.com',
    )

    const memberChecks = (transactItems ?? []).flatMap((item) =>
      item.ConditionCheck?.TableName === 'WorkspaceAccessTable'
        ? [{
            recordKey: item.ConditionCheck.Key?.recordKey,
            versions: Object.values(item.ConditionCheck.ExpressionAttributeValues ?? {})
              .filter((value) => typeof value === 'number'),
          }]
        : [])
    // One check per row, and the actor's row keeps the version observed at authorization.
    expect(memberChecks).toEqual([
      { recordKey: 'MEMBER#suzuki@example.com', versions: [3] },
      { recordKey: 'MEMBER#demo@example.com', versions: [7] },
    ])
  })
})

test('DynamoDB Work Item updates compile and classify app-owned Planning revision fences', async () => {
  await withTestEnvironment({ PLANNING_TABLE_NAME: 'PlanningTable' }, async () => {
    const currentIssue = createScheduleCascadeIssue('core-team', 'planning-fence')

    for (const shouldFail of [false, true]) {
      let planningConditionIndex = -1
      let planningCondition: unknown
      const documentClient = {
        async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
          // The Project has no schedule baseline row in the Planning table.
          if (command.constructor.name === 'GetCommand') {
            return command.input.TableName === 'PlanningTable' ? {} : { Item: currentIssue }
          }
          if (command.constructor.name === 'TransactWriteCommand') {
            const transactItems = command.input.TransactItems as Array<{
              Update?: { TableName?: string }
            }>
            // The fence is part of the Planning revision increment, the only Planning Update.
            planningConditionIndex = transactItems.findIndex((item) =>
              item.Update?.TableName === 'PlanningTable'
            )
            planningCondition = transactItems[planningConditionIndex]
            if (shouldFail) {
              const error = new Error('Transaction was canceled.')
              error.name = 'TransactionCanceledException'
              Object.assign(error, {
                CancellationReasons: transactItems.map((_, index) => ({
                  Code: index === planningConditionIndex
                    ? 'ConditionalCheckFailed'
                    : 'None',
                })),
              })
              throw error
            }
          }
          return {}
        },
      } as unknown as DynamoDBDocumentClient
      const client = new DynamoDbTeamIssuesClient(
        'IssuesTable',
        'IssueEventsTable',
        documentClient,
        {} as DynamoDBClient,
        false,
      )
      const mutation = client.updateTeamIssue(
        'workspace-1',
        'core-team',
        'planning-fence',
        {
          expectedRevision: 1,
          schedule: createDueDateSchedule('2026-07-21'),
          planningRevisionFence: { expectedRevision: 4 },
        },
        'automation:rule-1',
      )

      if (shouldFail) {
        await expect(mutation).rejects.toMatchObject({
          code: 'PlanningRevisionConflict',
          status: 409,
        })
      } else {
        await expect(mutation).resolves.toMatchObject({
          issue: { revision: 2, dueDate: '2026-07-21' },
        })
      }
      expect(planningConditionIndex).toBe(2)
      expect(planningCondition).toEqual({
        Update: expect.objectContaining({
          TableName: 'PlanningTable',
          Key: { workspaceId: 'FENCE#workspace-1', recordKey: 'META' },
          ExpressionAttributeValues: expect.objectContaining({
            ':authorization1': 4,
          }),
        }),
      })
    }
  })
})

test('DynamoDB Work Item create and update classify snapshot Planning races', async () => {
  await withTestEnvironment({
    WORKSPACE_ACCESS_TABLE_NAME: 'WorkspaceAccessTable',
    PLANNING_TABLE_NAME: 'PlanningTable',
  }, async () => {
    const currentIssue = createScheduleCascadeIssue('core-team', 'snapshot-race')
    const authorizationSnapshot = {
      workspaceId: 'workspace-1',
      memberKey: 'demo@example.com',
      workspaceMemberVersion: 3,
      planningRevision: 8,
    }

    for (const operation of ['create', 'update'] as const) {
      let planningConditionIndex = -1
      const documentClient = {
        async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
          if (command.constructor.name === 'QueryCommand') return { Items: [] }
          if (command.constructor.name === 'GetCommand') return readGetCommandIssueId(command) === currentIssue.issueId ? { Item: currentIssue } : {}
          if (command.constructor.name === 'TransactWriteCommand') {
            const transactItems = command.input.TransactItems as Array<{
              ConditionCheck?: { TableName?: string }
              Update?: { TableName?: string }
            }>
            // Creation checks the fence inside its Planning revision increment.
            planningConditionIndex = transactItems.findIndex((item) =>
              (item.ConditionCheck ?? item.Update)?.TableName === 'PlanningTable'
            )
            const error = new Error('Transaction was canceled.')
            error.name = 'TransactionCanceledException'
            Object.assign(error, {
              CancellationReasons: transactItems.map((_, index) => ({
                Code: index === planningConditionIndex
                  ? 'ConditionalCheckFailed'
                  : 'None',
              })),
            })
            throw error
          }
          return {}
        },
      } as unknown as DynamoDBDocumentClient
      const client = new DynamoDbTeamIssuesClient(
        'IssuesTable',
        'IssueEventsTable',
        withWorkItemKeyCounter(documentClient),
        {} as DynamoDBClient,
        false,
      )
      const mutation = operation === 'create'
        ? client.createTeamIssue(
            'workspace-1',
            'core-team',
            {
              title: 'Snapshot race',
              assigneeUserId: 'demo@example.com',
              workflowSchemaVersion: 1,
              workflowStatusId: 'todo',
              statusCategory: 'unstarted',
              customFieldValues: {},
              schedule: createDueDateSchedule('2026-07-20'),
              priority: 'medium',
              authorizationSnapshot,
            },
            'demo@example.com',
          )
        : client.updateTeamIssue(
            'workspace-1',
            'core-team',
            'snapshot-race',
            {
              expectedRevision: 1,
              title: 'Updated snapshot race',
              authorizationSnapshot,
            },
            'demo@example.com',
          )

      await expect(mutation).rejects.toMatchObject({
        code: 'PlanningRevisionConflict',
        status: 409,
      })
      expect(planningConditionIndex).toBeGreaterThan(0)
    }
  })
})

test('DynamoDB Work Item mutations classify authorization snapshot races separately', async () => {
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    directoryProjectId: 'workspace-1#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'authorization-race',
    sortOrder: 10,
    title: 'Authorization race',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const authorizationConditionChecks: NonNullable<
    TransactWriteCommandInput['TransactItems']
  > = [{
    ConditionCheck: {
      TableName: 'WorkspaceAccessTable',
      Key: {
        workspaceId: 'workspace-1',
        recordKey: 'MEMBER#demo@example.com',
      },
      ConditionExpression: '#version = :expectedVersion',
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':expectedVersion': 1 },
    },
  }]
  const configurationConditionChecks: NonNullable<
    TransactWriteCommandInput['TransactItems']
  > = [{
    ConditionCheck: {
      TableName: 'ConfigurationTable',
      Key: { workspaceId: 'workspace-1', recordKey: 'CONFIGURATION#core-team' },
      ConditionExpression: '#revision = :expectedRevision',
      ExpressionAttributeNames: { '#revision': 'revision' },
      ExpressionAttributeValues: { ':expectedRevision': 1 },
    },
  }]

  for (const operation of ['create', 'update'] as const) {
    let authorizationConditionIndex = -1
    let configurationConditionIndex = -1
    const documentClient = {
      async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        if (command.constructor.name === 'GetCommand') return readGetCommandIssueId(command) === currentIssue.issueId ? { Item: currentIssue } : {}
        if (command.constructor.name === 'TransactWriteCommand') {
          const transactItems = command.input.TransactItems as Array<{
            ConditionCheck?: { TableName?: string }
          }>
          authorizationConditionIndex = transactItems.findIndex((item) =>
            item.ConditionCheck?.TableName === 'WorkspaceAccessTable'
          )
          configurationConditionIndex = transactItems.findIndex((item) =>
            item.ConditionCheck?.TableName === 'ConfigurationTable'
          )
          const error = new Error('Transaction was canceled.')
          error.name = 'TransactionCanceledException'
          Object.assign(error, {
            CancellationReasons: transactItems.map((_, index) => ({
              Code: index === authorizationConditionIndex ||
                  index === configurationConditionIndex
                ? 'ConditionalCheckFailed'
                : 'None',
            })),
          })
          throw error
        }
        return {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'IssuesTable',
      'IssueEventsTable',
      withWorkItemKeyCounter(documentClient),
      {} as DynamoDBClient,
      false,
    )
    const mutation = operation === 'create'
      ? client.createTeamIssue(
          'workspace-1',
          'core-team',
          {
            title: 'New Work Item',
            assigneeUserId: 'sato@example.com',
            workflowSchemaVersion: 1,
            workflowStatusId: 'todo',
            statusCategory: 'unstarted',
            customFieldValues: {},
            schedule: createDueDateSchedule('2026-07-20'),
            priority: 'medium',
            configurationConditionChecks,
            authorizationConditionChecks,
          },
          'demo@example.com',
        )
      : client.updateTeamIssue(
          'workspace-1',
          'core-team',
          'authorization-race',
          {
            workflowSchemaVersion: 1,
            workflowStatusId: 'done',
            statusCategory: 'completed',
            customFieldValues: {},
            expectedRevision: 1,
            configurationConditionChecks,
            authorizationConditionChecks,
          },
          'demo@example.com',
        )

    await expect(mutation).rejects.toMatchObject({
      code: 'WorkItemAuthorizationChanged',
      status: 409,
    })
    expect(configurationConditionIndex).toBe(2)
    expect(authorizationConditionIndex).toBe(3)
  }

  let deleteAuthorizationConditionIndex = -1
  const deleteDocumentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
      if (command.constructor.name === 'TransactWriteCommand') {
        const transactItems = command.input.TransactItems as Array<{
          ConditionCheck?: { TableName?: string }
        }>
        deleteAuthorizationConditionIndex = transactItems.findIndex((item) =>
          item.ConditionCheck?.TableName === 'WorkspaceAccessTable'
        )
        const error = new Error('Transaction was canceled.')
        error.name = 'TransactionCanceledException'
        Object.assign(error, {
          CancellationReasons: transactItems.map((_, index) => ({
            Code: index === deleteAuthorizationConditionIndex
              ? 'ConditionalCheckFailed'
              : 'None',
          })),
        })
        throw error
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const deleteClient = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(deleteDocumentClient),
    {} as DynamoDBClient,
    false,
  )
  await expect(deleteClient.deleteTeamIssue(
    'workspace-1',
    'core-team',
    'authorization-race',
    1,
    'demo@example.com',
    undefined,
    undefined,
    [
      {
        kind: 'external-links',
        transactWriteItem: {
          Put: { TableName: 'DeveloperPlatformTable', Item: { activeLinkCount: 0 } },
        },
      },
      {
        kind: 'document-backlinks',
        transactWriteItem: {
          Put: { TableName: 'DocumentsTable', Item: { activeBacklinkCount: 0 } },
        },
      },
    ],
    authorizationConditionChecks,
  )).rejects.toMatchObject({
    code: 'WorkItemAuthorizationChanged',
    status: 409,
  })
  expect(deleteAuthorizationConditionIndex).toBe(3)
})

test('DynamoDB Work Item delete distinguishes external-link and Document-backlink races', async () => {
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId: 'deletion-fence-race',
    sortOrder: 10,
    title: 'Deletion fence race',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const fences = [
    {
      kind: 'external-links' as const,
      transactWriteItem: {
        Put: { TableName: 'DeveloperPlatformTable', Item: { activeLinkCount: 0 } },
      },
    },
    {
      kind: 'document-backlinks' as const,
      transactWriteItem: {
        Put: { TableName: 'DocumentsTable', Item: { activeBacklinkCount: 0 } },
      },
    },
  ]
  for (const [failedIndex, expectedCode] of [
    [1, 'ExternalWorkItemLinkConflict'],
    [2, 'WorkItemDocumentBacklinkConflict'],
  ] as const) {
    const documentClient = {
      async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
        if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
        if (command.constructor.name === 'TransactWriteCommand') {
          const transactItems =
            command.input.TransactItems as NonNullable<TransactWriteCommandInput['TransactItems']>
          const error = new Error('Transaction was canceled.')
          error.name = 'TransactionCanceledException'
          Object.assign(error, {
            CancellationReasons: transactItems.map((_, index) => ({
              Code: index === failedIndex ? 'ConditionalCheckFailed' : 'None',
            })),
          })
          throw error
        }
        return {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'IssuesTable',
      'IssueEventsTable',
      documentClient,
      {} as DynamoDBClient,
      false,
    )

    await expect(client.deleteTeamIssue(
      'workspace-1',
      'core-team',
      'deletion-fence-race',
      1,
      'demo@example.com',
      undefined,
      undefined,
      fences,
    )).rejects.toMatchObject({
      code: expectedCode,
      status: 409,
    })
  }
})

test('DynamoDB Work Item delete maps unclassified transaction cancellations to a retryable error', async () => {
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId: 'unclassified-cancellation',
    sortOrder: 10,
    title: 'Unclassified cancellation',
    assigneeUserId: 'demo@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }

  for (const cancellationReasons of [
    undefined,
    [],
    [{ Code: 'TransactionConflict' }],
  ]) {
    const documentClient = {
      async send(command: { constructor: { name: string } }) {
        if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
        if (command.constructor.name === 'TransactWriteCommand') {
          const error = Object.assign(new Error('Transaction was canceled.'), {
            name: 'TransactionCanceledException',
            $metadata: { httpStatusCode: 400 },
          })
          if (cancellationReasons !== undefined) {
            Object.assign(error, { CancellationReasons: cancellationReasons })
          }
          throw error
        }
        return {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'IssuesTable',
      'IssueEventsTable',
      documentClient,
      {} as DynamoDBClient,
      false,
    )

    await expect(client.deleteTeamIssue(
      'workspace-1',
      'core-team',
      'unclassified-cancellation',
      1,
      'demo@example.com',
    )).rejects.toMatchObject({
      code: 'WorkItemDeletionTransactionUnavailable',
      status: 503,
    })
  }
})

test('DynamoDB Work Item delete checks the Planning fence inside the Planning revision increment', async () => {
  await withTestEnvironment({
    WORKSPACE_ACCESS_TABLE_NAME: 'WorkspaceAccessTable',
    PLANNING_TABLE_NAME: 'PlanningTable',
  }, async () => {
    const currentIssue = createScheduleCascadeIssue('core-team', 'fenced-delete')
    for (const shouldFail of [false, true]) {
      let transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> = []
      const documentClient = {
        async send(command: { input: TransactWriteCommandInput; constructor: { name: string } }) {
          if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
          if (command.constructor.name === 'TransactWriteCommand') {
            transactItems = command.input.TransactItems ?? []
            if (shouldFail) {
              throw Object.assign(new Error('Transaction was canceled.'), {
                name: 'TransactionCanceledException',
                CancellationReasons: transactItems.map((item) => ({
                  Code: item.Update?.TableName === 'PlanningTable' ? 'ConditionalCheckFailed' : 'None',
                })),
              })
            }
          }
          return {}
        },
      } as unknown as DynamoDBDocumentClient
      const client = new DynamoDbTeamIssuesClient(
        'IssuesTable',
        'IssueEventsTable',
        documentClient,
        {} as DynamoDBClient,
        false,
      )
      const deletion = client.deleteTeamIssue(
        'workspace-1',
        'core-team',
        'fenced-delete',
        1,
        'demo@example.com',
        undefined,
        undefined,
        [],
        [],
        { workspaceId: 'workspace-1', memberKey: 'demo@example.com', workspaceMemberVersion: 3, planningRevision: 8 },
      )

      if (shouldFail) {
        await expect(deletion).rejects.toMatchObject({ code: 'WorkItemAuthorizationChanged', status: 409 })
      } else {
        await deletion
      }
      // DynamoDB rejects a second operation on the Planning revision row.
      const fenceRowOperations = transactItems.filter((item) =>
        (item.ConditionCheck ?? item.Update)?.Key?.workspaceId === 'FENCE#workspace-1')
      expect(fenceRowOperations).toHaveLength(1)
      expect(fenceRowOperations[0]?.Update?.ExpressionAttributeValues).toMatchObject({ ':increment': 1 })
      expect(Object.values(fenceRowOperations[0]?.Update?.ExpressionAttributeValues ?? {})).toContain(8)
    }
  })
})

test('DynamoDB Work Item delete prioritizes authorization failure over deletion fences', async () => {
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId: 'multiple-condition-failures',
    sortOrder: 10,
    title: 'Multiple condition failures',
    assigneeUserId: 'demo@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
      if (command.constructor.name === 'TransactWriteCommand') {
        const transactItems =
          command.input.TransactItems as NonNullable<TransactWriteCommandInput['TransactItems']>
        const authorizationIndex = transactItems.findIndex((item) =>
          item.ConditionCheck?.TableName === 'WorkspaceAccessTable'
        )
        throw Object.assign(new Error('Transaction was canceled.'), {
          name: 'TransactionCanceledException',
          CancellationReasons: transactItems.map((_, index) => ({
            Code: index === 1 || index === authorizationIndex
              ? 'ConditionalCheckFailed'
              : 'None',
          })),
        })
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.deleteTeamIssue(
    'workspace-1',
    'core-team',
    'multiple-condition-failures',
    1,
    'demo@example.com',
    undefined,
    undefined,
    [{
      kind: 'external-links',
      transactWriteItem: {
        Put: {
          TableName: 'DeveloperPlatformTable',
          Item: { activeLinkCount: 0 },
        },
      },
    }],
    [{
      ConditionCheck: {
        TableName: 'WorkspaceAccessTable',
        Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#demo@example.com' },
        ConditionExpression: '#version = :expectedVersion',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':expectedVersion': 1 },
      },
    }],
  )).rejects.toMatchObject({
    code: 'WorkItemAuthorizationChanged',
    status: 409,
  })
})

test('DynamoDB Work Item schedule cascade writes one bounded transaction with unique events', async () => {
  await withTestEnvironment({
    WORKSPACE_ACCESS_TABLE_NAME: 'WorkspaceAccessTable',
    PLANNING_TABLE_NAME: 'PlanningTable',
    ENTERPRISE_IDENTITY_TABLE_NAME: 'EnterpriseIdentityTable',
  }, async () => {
    const issues = new Map([
      ['core-team\0root', createScheduleCascadeIssue('core-team', 'root')],
      ['other-team\0successor', createScheduleCascadeIssue('other-team', 'successor')],
    ])
    const auditContext = createMutationAuditContext({
      workspaceId: 'workspace-1',
      actor: { id: 'demo@example.com', kind: 'user' },
      idempotencyKey: 'cascade-shape',
      occurredAt: '2026-07-12T00:00:00.000Z',
      request: { method: 'POST', path: '/schedule/confirm' },
      source: { kind: 'api', requestId: 'cascade-shape' },
    })
    const relationChecks: NonNullable<TransactWriteCommandInput['TransactItems']> = [{
      ConditionCheck: {
        TableName: 'ConfigurationTable',
        Key: { workspaceId: 'workspace-1', recordKey: 'RELATION#core-team' },
        ConditionExpression: '#revision = :expectedRevision',
        ExpressionAttributeNames: { '#revision': 'revision' },
        ExpressionAttributeValues: { ':expectedRevision': 4 },
      },
    }]

    for (const auditEnabled of [false, true]) {
      const transactions: NonNullable<TransactWriteCommandInput['TransactItems']>[] = []
      let preparedResponse: unknown
      const documentClient = {
        async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
          if (command.constructor.name === 'GetCommand') {
            const key = isUnknownRecord(command.input.Key) ? command.input.Key : {}
            const directoryTeamId = typeof key.directoryTeamId === 'string'
              ? key.directoryTeamId
              : ''
            const teamId = directoryTeamId.split('#team#')[1] ?? ''
            const issueId = typeof key.issueId === 'string' ? key.issueId : ''
            return { Item: issues.get(`${teamId}\0${issueId}`) }
          }
          if (command.constructor.name === 'TransactWriteCommand') {
            const items = command.input.TransactItems
            if (Array.isArray(items)) {
              transactions.push(items as NonNullable<TransactWriteCommandInput['TransactItems']>)
            }
          }
          return {}
        },
      } as unknown as DynamoDBDocumentClient
      const client = new DynamoDbTeamIssuesClient(
        'IssuesTable',
        'IssueEventsTable',
        documentClient,
        {} as DynamoDBClient,
        false,
        auditEnabled ? 'AuditTable' : undefined,
      )

      await client.updateTeamIssueSchedules(
        'workspace-1',
        [
          {
            teamId: 'core-team',
            workItemId: 'root',
            expectedRevision: 1,
            schedule: createDueDateSchedule('2026-07-21'),
          },
          {
            teamId: 'other-team',
            workItemId: 'successor',
            expectedRevision: 1,
            schedule: createDueDateSchedule('2026-07-22'),
          },
        ],
        [{ teamId: 'guard-team', workItemId: 'fan-in', expectedRevision: 7 }],
        'demo@example.com',
        auditEnabled ? auditContext : undefined,
        relationChecks,
        {
          workspaceId: 'workspace-1',
          memberKey: 'demo@example.com',
          workspaceMemberVersion: 3,
          planningRevision: 8,
          enterpriseControlRevision: 5,
        },
        {
          async prepare(response) {
            preparedResponse = response
            return {
              transactWriteItem: {
                Put: {
                  TableName: 'DeveloperPlatformTable',
                  Item: { entryType: 'idempotency', state: 'completed' },
                },
              },
            }
          },
        },
      )

      expect(transactions).toHaveLength(1)
      const transactItems = transactions[0] ?? []
      // Two Projects without a baseline add one absence check each; the Planning fence is part of
      // the Planning revision increment.
      expect(transactItems).toHaveLength(auditEnabled ? 14 : 12)
      expect(transactItems.filter((item) => item.Update?.TableName === 'IssuesTable'))
        .toHaveLength(2)
      expect(transactItems.filter((item) =>
        String(item.ConditionCheck?.Key?.recordKey).startsWith('PROJECT_SCHEDULE_BASELINE#')
      ).map((item) => item.ConditionCheck?.ConditionExpression)).toEqual([
        'attribute_not_exists(recordKey)',
        'attribute_not_exists(recordKey)',
      ])
      // The cascade moves each open Work Item to its new deadline in the notification index.
      expect(transactItems.find((item) => item.Update?.Key?.issueId === 'root')?.Update)
        .toMatchObject({
          UpdateExpression: expect.stringContaining('#notificationDueKey = :notificationDueKey'),
          ExpressionAttributeValues: expect.objectContaining({
            ':notificationScheduleShard': createWorkItemNotificationScheduleShard(
              'workspace-1',
              'core-team',
              'root',
            ),
            ':notificationDueKey': '2026-07-21',
          }),
        })
      expect(transactItems).toContainEqual(expect.objectContaining({
        ConditionCheck: expect.objectContaining({
          TableName: 'IssuesTable',
          Key: { directoryTeamId: 'workspace-1#team#guard-team', issueId: 'fan-in' },
        }),
      }))
      for (const tableName of [
        'ConfigurationTable',
        'WorkspaceAccessTable',
        'EnterpriseIdentityTable',
      ]) {
        expect(transactItems).toContainEqual(expect.objectContaining({
          ConditionCheck: expect.objectContaining({ TableName: tableName }),
        }))
      }
      expect(transactItems.filter((item) =>
        item.ConditionCheck?.Key?.workspaceId === 'FENCE#workspace-1')).toEqual([])
      expect(transactItems.find((item) => item.Update?.TableName === 'PlanningTable')?.Update?.ConditionExpression)
        .toMatch(/\) AND \(/u)
      const eventItems = transactItems.flatMap((item) =>
        item.Put?.TableName === 'IssueEventsTable' && item.Put.Item
          ? [item.Put.Item]
          : []
      )
      expect(eventItems).toHaveLength(2)
      expect(new Set(eventItems.map((item) => item.eventId)).size).toBe(2)
      const auditItems = transactItems.flatMap((item) =>
        item.Put?.TableName === 'AuditTable' && item.Put.Item
          ? [item.Put.Item]
          : []
      )
      expect(auditItems).toHaveLength(auditEnabled ? 2 : 0)
      expect(new Set(auditItems.map((item) => item.eventId)).size).toBe(auditItems.length)
      expect(transactItems.at(-2)).toMatchObject({
        Put: { TableName: 'DeveloperPlatformTable' },
      })
      expect(transactItems.at(-1)).toMatchObject({
        Update: { TableName: 'PlanningTable' },
      })
      expect(preparedResponse).toMatchObject({
        status: 200,
        body: {
          workItems: [
            { id: 'root', revision: 2, dueDate: '2026-07-21' },
            { id: 'successor', revision: 2, dueDate: '2026-07-22' },
          ],
        },
      })
    }
  })
})

test('DynamoDB Work Item schedule cascade keeps the maximum valid receipt compact', async () => {
  const updates = Array.from({ length: 24 }, (_, index) => ({
    teamId: `team-${index}`,
    workItemId: `work-item-${index}`,
    expectedRevision: 1,
    schedule: createDueDateSchedule('2026-07-21'),
  }))
  const largeText = 'あ'.repeat(10_000)
  const issues = new Map(updates.map((update) => [
    `${update.teamId}\0${update.workItemId}`,
    {
      ...createScheduleCascadeIssue(update.teamId, update.workItemId),
      description: largeText,
      customFieldValues: { notes: largeText },
    },
  ]))
  let preparedResponse: unknown
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') {
        const key = isUnknownRecord(command.input.Key) ? command.input.Key : {}
        const directoryTeamId = typeof key.directoryTeamId === 'string'
          ? key.directoryTeamId
          : ''
        const teamId = directoryTeamId.split('#team#')[1] ?? ''
        const issueId = typeof key.issueId === 'string' ? key.issueId : ''
        return { Item: issues.get(`${teamId}\0${issueId}`) }
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const result = await client.updateTeamIssueSchedules(
    'workspace-1',
    updates,
    [],
    'demo@example.com',
    undefined,
    [],
    undefined,
    {
      async prepare(response) {
        preparedResponse = response
        return {
          transactWriteItem: {
            Put: {
              TableName: 'DeveloperPlatformTable',
              Item: { entryType: 'idempotency', state: 'completed' },
            },
          },
        }
      },
    },
  )

  const serializedReceipt = JSON.stringify(preparedResponse)
  expect(result.issues).toHaveLength(24)
  expect(result.issues.every((issue) => issue.description === largeText)).toBeTrue()
  expect(Buffer.byteLength(serializedReceipt, 'utf8')).toBeLessThanOrEqual(256 * 1024)
  expect(serializedReceipt).not.toContain('description')
  expect(serializedReceipt).not.toContain(largeText)
})

test('DynamoDB Work Item schedule cascade preserves classified receipt preparation errors', async () => {
  const currentIssue = createScheduleCascadeIssue('core-team', 'root')
  const documentClient = {
    async send(command: { constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
      throw new Error('The transaction must not start after receipt preparation fails.')
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.updateTeamIssueSchedules(
    'workspace-1',
    [{
      teamId: 'core-team',
      workItemId: 'root',
      expectedRevision: 1,
      schedule: createDueDateSchedule('2026-07-21'),
    }],
    [],
    'demo@example.com',
    undefined,
    [],
    undefined,
    {
      async prepare() {
        throw new ProjectDataError(
          409,
          'PlanningRevisionConflict',
          'Planning changed. Reload and try again.',
        )
      },
    },
  )).rejects.toMatchObject({
    code: 'PlanningRevisionConflict',
    status: 409,
  })
})

test('DynamoDB Work Item schedule cascade classifies cancellation indexes by safe priority', async () => {
  await withTestEnvironment({
    WORKSPACE_ACCESS_TABLE_NAME: 'WorkspaceAccessTable',
    PLANNING_TABLE_NAME: 'PlanningTable',
    ENTERPRISE_IDENTITY_TABLE_NAME: 'EnterpriseIdentityTable',
  }, async () => {
    const issues = new Map([
      ['core-team\0root', createScheduleCascadeIssue('core-team', 'root')],
      ['other-team\0successor', createScheduleCascadeIssue('other-team', 'successor')],
    ])
    const relationChecks: NonNullable<TransactWriteCommandInput['TransactItems']> = [{
      ConditionCheck: {
        TableName: 'ConfigurationTable',
        Key: { workspaceId: 'workspace-1', recordKey: 'RELATION#core-team' },
        ConditionExpression: '#revision = :expectedRevision',
        ExpressionAttributeNames: { '#revision': 'revision' },
        ExpressionAttributeValues: { ':expectedRevision': 4 },
      },
    }]

    /**
     * Runs one cascade whose transaction cancellation is selected by semantic item labels.
     *
     * @param failedLabels - Transaction item kinds that report conditional failure.
     * @param reasonMode - Whether cancellation reasons are indexed, missing, empty, or unknown.
     * @returns Rejected cascade mutation.
     */
    const runCascade = (
      failedLabels: readonly string[],
      reasonMode: 'indexed' | 'missing' | 'empty' | 'unknown' = 'indexed',
    ) => {
      const documentClient = {
        async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
          if (command.constructor.name === 'GetCommand') {
            const key = isUnknownRecord(command.input.Key) ? command.input.Key : {}
            const directoryTeamId = typeof key.directoryTeamId === 'string'
              ? key.directoryTeamId
              : ''
            const teamId = directoryTeamId.split('#team#')[1] ?? ''
            const issueId = typeof key.issueId === 'string' ? key.issueId : ''
            return { Item: issues.get(`${teamId}\0${issueId}`) }
          }
          if (command.constructor.name === 'TransactWriteCommand') {
            const transactItems = Array.isArray(command.input.TransactItems)
              ? command.input.TransactItems
              : []
            const labels = transactItems.map((item) => {
              if (!isUnknownRecord(item)) return 'unknown'
              // The Planning revision increment carries the Planning fence.
              if (isUnknownRecord(item.Update)) return item.Update.TableName === 'PlanningTable' ? 'planning' : 'update'
              if (isUnknownRecord(item.Put)) return 'event'
              if (!isUnknownRecord(item.ConditionCheck)) return 'unknown'
              const tableName = item.ConditionCheck.TableName
              if (tableName === 'IssuesTable') return 'guard'
              if (tableName === 'ConfigurationTable') return 'relation'
              if (tableName === 'WorkspaceAccessTable') return 'workspace-member'
              if (tableName === 'PlanningTable') return 'planning'
              if (tableName === 'EnterpriseIdentityTable') return 'enterprise-control'
              return 'unknown'
            })
            const error = Object.assign(new Error('Transaction was canceled.'), {
              name: 'TransactionCanceledException',
              $metadata: { httpStatusCode: 400 },
            })
            if (reasonMode === 'indexed') {
              Object.assign(error, {
                CancellationReasons: labels.map((label) => ({
                  Code: failedLabels.includes(label) ? 'ConditionalCheckFailed' : 'None',
                })),
              })
            } else if (reasonMode === 'empty') {
              Object.assign(error, { CancellationReasons: [] })
            } else if (reasonMode === 'unknown') {
              Object.assign(error, { CancellationReasons: [{ Code: 'TransactionConflict' }] })
            }
            throw error
          }
          return {}
        },
      } as unknown as DynamoDBDocumentClient
      const client = new DynamoDbTeamIssuesClient(
        'IssuesTable',
        'IssueEventsTable',
        documentClient,
        {} as DynamoDBClient,
        false,
      )
      return client.updateTeamIssueSchedules(
        'workspace-1',
        [
          {
            teamId: 'core-team',
            workItemId: 'root',
            expectedRevision: 1,
            schedule: createDueDateSchedule('2026-07-21'),
          },
          {
            teamId: 'other-team',
            workItemId: 'successor',
            expectedRevision: 1,
            schedule: createDueDateSchedule('2026-07-22'),
          },
        ],
        [{ teamId: 'guard-team', workItemId: 'fan-in', expectedRevision: 7 }],
        'demo@example.com',
        undefined,
        relationChecks,
        {
          workspaceId: 'workspace-1',
          memberKey: 'demo@example.com',
          workspaceMemberVersion: 3,
          planningRevision: 8,
          enterpriseControlRevision: 5,
        },
      )
    }

    for (const scenario of [
      {
        failedLabels: ['update', 'workspace-member'],
        expectedCode: 'WorkItemAuthorizationChanged',
      },
      {
        failedLabels: ['planning', 'enterprise-control'],
        expectedCode: 'WorkItemAuthorizationChanged',
      },
      {
        failedLabels: ['update', 'relation', 'planning'],
        expectedCode: 'PlanningRevisionConflict',
      },
      {
        failedLabels: ['update', 'relation'],
        expectedCode: 'WorkItemRevisionConflict',
      },
      {
        failedLabels: ['relation'],
        expectedCode: 'WorkItemRelationGraphConflict',
      },
      {
        failedLabels: ['event'],
        expectedCode: 'WorkItemScheduleCascadeConflict',
      },
    ]) {
      await expect(runCascade(scenario.failedLabels)).rejects.toMatchObject({
        code: scenario.expectedCode,
        status: 409,
      })
    }

    for (const reasonMode of ['missing', 'empty', 'unknown'] as const) {
      await expect(runCascade([], reasonMode)).rejects.toMatchObject({
        code: 'WorkItemScheduleCascadeTransactionUnavailable',
        status: 503,
      })
    }
  })
})

test('DynamoDB Work Item update emits render-ready notification candidates', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    directoryProjectId: 'workspace-1#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'wireframe',
    sortOrder: 10,
    title: 'Notification-ready Work Item',
    assigneeUserId: 'before@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  let reads = 0
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'GetCommand') {
        reads += 1
        return {
          Item: reads === 1
            ? currentIssue
            : {
                ...currentIssue,
                revision: 2,
                assigneeUserId: 'after@example.com',
                workflowStatusId: 'review',
                statusCategory: 'started',
              },
        }
      }

      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const auditContext = createMutationAuditContext({
    workspaceId: 'workspace-1',
    actor: { id: 'manager-sub', kind: 'user', displayName: 'manager@example.com' },
    idempotencyKey: 'notification-update',
    occurredAt: '2026-07-12T01:00:00.000Z',
    request: { method: 'PATCH', path: '/api/teams/core-team/issues/wireframe' },
    source: { kind: 'api', requestId: 'notification-update' },
  })
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
    'AuditTable',
  )

  await client.updateTeamIssue(
    'workspace-1',
    'core-team',
    'wireframe',
    {
      assigneeUserId: 'after@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'review',
      statusCategory: 'started',
      workItemTypeId: 'incident',
      customFieldValues: {},
      expectedRevision: 1,
    },
    'manager@example.com',
    auditContext,
  )

  const transaction = sentCommands.find((command) => command.name === 'TransactWriteCommand')
  const transactItems = transaction?.input.TransactItems
  const auditItem = Array.isArray(transactItems)
    ? (transactItems[2] as { Put?: { Item?: Record<string, unknown> } })?.Put?.Item
    : undefined

  expect(auditItem).toMatchObject({
    eventType: 'work-item.updated',
    summary: 'Work Item assignment changed.',
    metadata: {
      actorMemberKey: 'manager@example.com',
      teamId: 'core-team',
      issueId: 'wireframe',
      projectId: 'refero',
      deepLink: '/teams/core-team/issues?issueId=wireframe',
      notificationTitle: 'Notification-ready Work Item',
      notificationCandidates: [
        { memberKey: 'after@example.com', reason: 'assignment' },
        { memberKey: 'after@example.com', reason: 'status-change' },
        { memberKey: 'demo@example.com', reason: 'creator' },
      ],
    },
  })
  expect(auditItem?.changes).toEqual(expect.arrayContaining([
    { field: 'workItemTypeId', before: 'default', after: 'incident' },
  ]))
})

test('Work Item change candidates add the creator only for notifiable changes', () => {
  const before = {
    assigneeUserId: 'owner@example.com',
    workflowStatusId: 'todo',
    schedule: createDueDateSchedule('2026-07-20'),
    creatorMemberKey: 'creator@example.com',
  }

  expect(createWorkItemNotificationCandidates(before, { ...before })).toEqual([])
  expect(createWorkItemNotificationCandidates(before, {
    ...before,
    workflowStatusId: 'done',
  })).toEqual([
    { memberKey: 'owner@example.com', reason: 'status-change' },
    { memberKey: 'creator@example.com', reason: 'creator' },
  ])
  expect(createWorkItemNotificationCandidates(before, {
    ...before,
    schedule: createDueDateSchedule('2026-07-21'),
    archivedAt: '2026-07-13T00:00:00.000Z',
  })).toEqual([
    { memberKey: 'owner@example.com', reason: 'schedule-change' },
    { memberKey: 'owner@example.com', reason: 'archive-change' },
    { memberKey: 'creator@example.com', reason: 'creator' },
  ])
})

test('Work Item change candidates notify only newly added contributors, apart from the owner', () => {
  const before = {
    assigneeUserId: 'owner@example.com',
    workflowStatusId: 'todo',
    schedule: createDueDateSchedule('2026-07-20'),
    creatorMemberKey: 'creator@example.com',
    contributorAssignments: [
      { assignmentId: 'a'.repeat(32), memberUserId: 'kept@example.com', status: 'planned' as const },
    ],
  }

  expect(createWorkItemNotificationCandidates(before, {
    ...before,
    contributorAssignments: [
      ...before.contributorAssignments,
      { assignmentId: 'b'.repeat(32), memberUserId: 'added@example.com', status: 'planned' as const },
      { assignmentId: 'c'.repeat(32), memberUserId: 'owner@example.com', status: 'planned' as const },
      { assignmentId: 'd'.repeat(32), memberUserId: 'finished@example.com', status: 'done' as const },
      { assignmentId: 'e'.repeat(32), jobRoleId: 'design', status: 'planned' as const },
    ],
  })).toEqual([
    { memberKey: 'added@example.com', reason: 'contributor' },
  ])
  expect(createContributorNotificationCandidates({
    assigneeUserId: 'owner@example.com',
    contributorAssignments: [
      { assignmentId: 'a'.repeat(32), memberUserId: 'new@example.com', status: 'in-progress' },
    ],
  }, [])).toEqual([{ memberKey: 'new@example.com', reason: 'contributor' }])
})

/**
 * Reads the canonical Work Item update of a transaction the client sent, so a test can assert what the
 * update requires the row to still be at the commit.
 *
 * @param input - Input of the `TransactWriteCommand` the client sent.
 * @returns The `Update` action of the canonical row.
 * @throws Error when the transaction does not start with that update.
 */
function readCanonicalUpdateCondition(input: Record<string, unknown> | undefined): unknown {
  const items = input?.['TransactItems']
  if (!Array.isArray(items)) throw new Error('The transaction holds no items.')
  const first: unknown = items[0]
  if (typeof first !== 'object' || first === null || !('Update' in first)) {
    throw new Error('The transaction does not start with the canonical Work Item update.')
  }
  return first.Update
}

test('DynamoDB Work Item client classifies revision CAS transaction conditions', async () => {
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'user#demo@example.com',
    directoryTeamId: 'user#demo@example.com#team#core-team',
    directoryProjectId: 'user#demo@example.com#project#refero',
    teamId: 'core-team',
    assignedProjectId: 'refero',
    issueId: 'wireframe',
    sortOrder: 10,
    title: 'Wireframe',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const auditContext = createMutationAuditContext({
    workspaceId: 'user#demo@example.com',
    actor: { id: 'demo@example.com', kind: 'user' },
    idempotencyKey: 'request-1',
    occurredAt: '2026-07-12T00:00:00.000Z',
    request: { method: 'PATCH', path: '/api/teams/core-team/issues/wireframe' },
    source: { kind: 'api', requestId: 'request-1' },
  })
  const runUpdate = (
    cancellationReasons: Array<{ Code: string }> | undefined,
    latestIssue: Record<string, unknown> | undefined,
    expectedGeneration?: ExpectedWorkItemGeneration,
    readIssue: Record<string, unknown> = currentIssue,
  ) => {
    const sentInputs: Array<Record<string, unknown>> = []
    let issueReads = 0
    const documentClient = {
      async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
        sentInputs.push(command.input)

        if (command.constructor.name === 'GetCommand') {
          issueReads += 1
          return { Item: issueReads === 1 ? readIssue : latestIssue }
        }

        if (command.constructor.name === 'TransactWriteCommand') {
          const error = new Error('Transaction was canceled.')
          error.name = 'TransactionCanceledException'

          if (cancellationReasons) {
            Object.assign(error, { CancellationReasons: cancellationReasons })
          }

          throw error
        }

        return {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient(
      'IssuesTable',
      'IssueEventsTable',
      documentClient,
      {} as DynamoDBClient,
      false,
      'AuditTable',
    )
    const result = client.updateTeamIssue(
      'user#demo@example.com',
      'core-team',
      'wireframe',
      {
        workflowSchemaVersion: 1,
        workflowStatusId: 'done',
        statusCategory: 'completed',
        customFieldValues: {},
        expectedRevision: 1,
        ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
      },
      'demo@example.com',
      auditContext,
    )

    return { result, sentInputs }
  }

  const stateConflict = runUpdate(
    [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
    { ...currentIssue, revision: 2 },
  )
  await expect(stateConflict.result).rejects.toMatchObject({
    code: 'WorkItemRevisionConflict',
    status: 409,
  })
  expect(stateConflict.sentInputs[0]).toMatchObject({
    TableName: 'IssuesTable',
    ConsistentRead: true,
  })
  expect(stateConflict.sentInputs.at(-1)).toMatchObject({
    TableName: 'IssuesTable',
    Key: {
      directoryTeamId: 'user#demo@example.com#team#core-team',
      issueId: 'wireframe',
    },
    ConsistentRead: true,
  })
  // A caller that sends no creation generation fences the revision alone.
  expect(readCanonicalUpdateCondition(stateConflict.sentInputs[1])).toMatchObject({
    ConditionExpression: 'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND #revision = :expectedRevision',
  })

  // A Work Item deleted and created again under the same ID starts at revision 1, so a caller whose
  // write must not land on it sends the creation generation it read as well (ADR 0149). The successor
  // fails that condition, and the re-read finds the revision the caller expected, so the recreated Work
  // Item is reported like a revision that moved on and the caller reads the Work Item again. A Work Item
  // created before keys existed carries none, so its generation is its creation time and the absence of
  // a key.
  const recreated = runUpdate(
    [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
    { ...currentIssue, createdAt: '2026-07-12T02:00:00.000Z', updatedAt: '2026-07-12T02:00:00.000Z' },
    { createdAt: currentIssue.createdAt },
  )
  await expect(recreated.result).rejects.toMatchObject({
    code: 'WorkItemRevisionConflict',
    status: 409,
  })
  expect(readCanonicalUpdateCondition(recreated.sentInputs[1])).toMatchObject({
    ConditionExpression:
      'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND #revision = :expectedRevision' +
      ' AND createdAt = :expectedCreatedAt AND attribute_not_exists(#key)',
    ExpressionAttributeNames: { '#key': 'key' },
    ExpressionAttributeValues: { ':expectedCreatedAt': '2026-07-12T00:00:00.000Z' },
  })

  // Two creates under one ID can share a creation time, so the key the caller read is fenced with it:
  // only the key tells the Work Item here from the one the caller read. The caller read the row the
  // first read returns, which carries its key and the same creation time and revision as the row the
  // re-read finds, so nothing but that re-read key makes this a recreated Work Item.
  const rekeyed = runUpdate(
    [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
    { ...currentIssue, key: 'CORE-2' },
    { createdAt: currentIssue.createdAt, key: 'CORE-1' },
    { ...currentIssue, key: 'CORE-1' },
  )
  await expect(rekeyed.result).rejects.toMatchObject({
    code: 'WorkItemRevisionConflict',
    status: 409,
  })
  expect(readCanonicalUpdateCondition(rekeyed.sentInputs[1])).toMatchObject({
    ConditionExpression:
      'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND #revision = :expectedRevision' +
      ' AND createdAt = :expectedCreatedAt AND #key = :expectedKey',
    ExpressionAttributeNames: { '#key': 'key' },
    ExpressionAttributeValues: { ':expectedCreatedAt': '2026-07-12T00:00:00.000Z', ':expectedKey': 'CORE-1' },
  })

  const auditConflict = runUpdate(
    [{ Code: 'None' }, { Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
    currentIssue,
  )
  await expect(auditConflict.result).rejects.toMatchObject({
    code: 'ConditionalCheckFailedException',
    status: 409,
  })
  expect(auditConflict.sentInputs).toHaveLength(2)

  const deletedIssue = runUpdate(
    [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
    undefined,
  )
  await expect(deletedIssue.result).rejects.toMatchObject({
    code: 'TeamIssueNotFound',
    status: 404,
  })

  const missingReasons = runUpdate(undefined, { ...currentIssue, revision: 2 })
  await expect(missingReasons.result).rejects.toMatchObject({
    code: 'WorkItemRevisionConflict',
    status: 409,
  })
  expect(missingReasons.sentInputs).toHaveLength(3)

  const missingReasonsWithoutRevisionChange = runUpdate(undefined, currentIssue)
  await expect(missingReasonsWithoutRevisionChange.result).rejects.toMatchObject({
    code: 'TransactionCanceledException',
    status: 502,
  })
  expect(missingReasonsWithoutRevisionChange.sentInputs).toHaveLength(3)

  const emptyReasons = runUpdate([], { ...currentIssue, revision: 2 })
  await expect(emptyReasons.result).rejects.toMatchObject({
    code: 'WorkItemRevisionConflict',
    status: 409,
  })
  expect(emptyReasons.sentInputs).toHaveLength(3)

  const unknownReason = runUpdate([{ Code: 'TransactionConflict' }], undefined)
  await expect(unknownReason.result).rejects.toMatchObject({
    code: 'TransactionCanceledException',
    status: 502,
  })
  expect(unknownReason.sentInputs).toHaveLength(2)

  const mixedReasons = runUpdate(
    [
      { Code: 'ConditionalCheckFailed' },
      { Code: 'ProvisionedThroughputExceeded' },
      { Code: 'None' },
    ],
    undefined,
  )
  await expect(mixedReasons.result).rejects.toMatchObject({
    code: 'TransactionCanceledException',
    status: 502,
  })
  expect(mixedReasons.sentInputs).toHaveLength(2)
})

/** Minimal create input shared by the Work Item key tests. */
function createKeyTestInput(title: string) {
  return {
    title,
    assigneeUserId: 'sato@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
  } as const
}

test('DynamoDB Work Item creation skips a key whose ID an older title-based Work Item uses', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'GetCommand') {
        // A Work Item titled "CT 1" got the ID `ct-1` before keys existed.
        return readGetCommandIssueId(command) === 'ct-1'
          ? { Item: { ...createScheduleCascadeIssue('core-team', 'ct-1'), title: 'CT 1' } }
          : {}
      }
      return command.constructor.name === 'QueryCommand' ? { Items: [] } : {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )

  const response = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    createKeyTestInput('New Work Item'),
    'demo@example.com',
  )

  expect(response.issue).toMatchObject({ id: 'ct-2', key: 'CT-2' })
  // No Team-wide read is needed to pick the ID or the sort order.
  expect(sentCommands.filter((command) => command.name === 'QueryCommand')).toHaveLength(1)
})

test('DynamoDB Work Item creation rejects titles longer than the limit on create and update', async () => {
  const documentClient = {
    async send() {
      throw new Error('Nothing should reach DynamoDB.')
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  await expect(client.createTeamIssue(
    'workspace-1',
    'core-team',
    createKeyTestInput('あ'.repeat(257)),
    'demo@example.com',
  )).rejects.toMatchObject({ status: 400, code: 'WorkItemTitleTooLong' })
  await expect(client.updateTeamIssue(
    'workspace-1',
    'core-team',
    'ct-1',
    { title: 'x'.repeat(257), expectedRevision: 1 },
    'demo@example.com',
  )).rejects.toMatchObject({ status: 400, code: 'WorkItemTitleTooLong' })
})

test('DynamoDB Request conversion replay returns the existing Work Item without a new key', async () => {
  const sentCommands: string[] = []
  const existing = {
    ...createScheduleCascadeIssue('core-team', 'request-req-20260716-replay'),
    key: 'CT-4',
    sourceRequestId: 'req_20260716_replay',
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push(command.constructor.name)
      if (command.constructor.name === 'GetCommand') {
        return readGetCommandIssueId(command) === existing.issueId ? { Item: existing } : {}
      }
      throw new Error(`Unexpected command: ${command.constructor.name}`)
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const response = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    createKeyTestInput('Request-created Work Item'),
    'admin@example.com',
    undefined,
    {
      tableName: 'RequestIntakeTable',
      scopeKey: 'WORKSPACE#workspace-1',
      recordKey: 'SUBMISSION#req_20260716_replay',
      expectedRevision: 3,
      actorId: 'admin@example.com',
      submissionId: 'req_20260716_replay',
      events: [],
    },
  )

  expect(response.issue).toMatchObject({ id: existing.issueId, key: 'CT-4' })
  expect(sentCommands).toEqual(['GetCommand'])
})

test('DynamoDB idempotent Work Item create retry replays without using up a key number', async () => {
  const existing = {
    ...createScheduleCascadeIssue('core-team', `api-${'c'.repeat(48)}`),
    key: 'CT-9',
    importRequestDigest: 'd'.repeat(64),
  }
  const sentCommands: string[] = []
  const issueConditions: unknown[] = []
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push(command.constructor.name)
      if (command.constructor.name === 'GetCommand') return { Item: existing }
      if (command.constructor.name === 'QueryCommand') return { Items: [] }
      if (command.constructor.name === 'TransactWriteCommand') {
        const items: Array<{ Put?: { ConditionExpression?: string } }> = Object(command.input).TransactItems
        issueConditions.push(items[0]?.Put?.ConditionExpression)
        throw Object.assign(new Error('Transaction cancelled.'), {
          name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
        })
      }
      throw new Error(`Unexpected command: ${command.constructor.name}`)
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const replay = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      ...createKeyTestInput('Imported Work Item'),
      idempotentIssueId: existing.issueId,
      idempotentRequestDigest: existing.importRequestDigest,
    },
    'demo@example.com',
  )

  expect(replay.issue).toMatchObject({ id: existing.issueId, key: 'CT-9' })
  expect(sentCommands).not.toContain('UpdateCommand')
  // The keyless insert can never succeed, even if the Work Item was deleted after the read.
  expect(issueConditions).toEqual(['attribute_exists(issueId) AND attribute_not_exists(issueId)'])
})

test('DynamoDB idempotent create lookup returns the stored Work Item only for the same request', async () => {
  const existing = {
    ...createScheduleCascadeIssue('core-team', `web-${'e'.repeat(48)}`),
    key: 'CT-12',
    importRequestDigest: 'f'.repeat(64),
  }
  const reads: unknown[] = []
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name !== 'GetCommand') throw new Error(`Unexpected command: ${command.constructor.name}`)
      reads.push(command.input)
      const key: { issueId?: unknown } = Object(command.input).Key
      return key.issueId === existing.issueId ? { Item: existing } : {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const replay = await client.findIdempotentTeamIssueCreate(
    'workspace-1',
    'core-team',
    existing.issueId,
    existing.importRequestDigest,
  )
  expect(replay?.issue).toMatchObject({ id: existing.issueId, key: 'CT-12' })
  expect(reads[0]).toMatchObject({
    TableName: 'WorkItemsTable',
    Key: { directoryTeamId: 'workspace-1#team#core-team', issueId: existing.issueId },
    ConsistentRead: true,
  })
  expect(await client.findIdempotentTeamIssueCreate(
    'workspace-1',
    'core-team',
    `web-${'0'.repeat(48)}`,
    existing.importRequestDigest,
  )).toBeUndefined()
  await expect(client.findIdempotentTeamIssueCreate(
    'workspace-1',
    'core-team',
    existing.issueId,
    '1'.repeat(64),
  )).rejects.toMatchObject({ status: 409, code: 'IdempotentWorkItemCreateConflict' })
})

test('DynamoDB idempotent create lookup keeps a throttling failure classifiable as a Project data error', async () => {
  const documentClient = {
    async send() {
      throw Object.assign(new Error('Rate of requests exceeds the allowed throughput.'), {
        name: 'ProvisionedThroughputExceededException',
        $metadata: { httpStatusCode: 400 },
      })
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
  )

  const failure = await client.findIdempotentTeamIssueCreate(
    'workspace-1',
    'core-team',
    `web-${'e'.repeat(48)}`,
    'f'.repeat(64),
  ).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(ProjectDataError)
  expect(failure).toMatchObject({ status: 400, code: 'ProvisionedThroughputExceededException' })
})

test('DynamoDB Work Item creation reports a throttled transaction as throttling', async () => {
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'QueryCommand') return { Items: [] }
      if (command.constructor.name === 'TransactWriteCommand') {
        const transactItems = command.input.TransactItems as Array<Record<string, unknown>>
        const error = new Error('Transaction cancelled.')
        error.name = 'TransactionCanceledException'
        Object.assign(error, {
          $metadata: { httpStatusCode: 400 },
          CancellationReasons: transactItems.map((_, index) => ({ Code: index === 0 ? 'ThrottlingError' : 'None' })),
        })
        throw error
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )

  const failure = await client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      title: 'Created while the table is throttled',
      assigneeUserId: 'demo@example.com',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: createDueDateSchedule('2026-08-14'),
      priority: 'high',
    },
    'demo@example.com',
  ).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(ProjectDataError)
  expect(failure).toMatchObject({ status: 400, code: 'ThrottlingException' })
})

test('DynamoDB Work Item creation fences the assigned Project against a concurrent closure', async () => {
  const transactions: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'QueryCommand') return { Items: [] }
      if (command.constructor.name === 'TransactWriteCommand') {
        transactions.push(command.input)
        const transactItems = command.input.TransactItems as Array<Record<string, unknown>>
        const fenceIndex = transactItems.findIndex((item) =>
          (item.ConditionCheck as { TableName?: string } | undefined)?.TableName === 'DirectoryTable'
        )
        const error = new Error('The Project was closed.')
        error.name = 'TransactionCanceledException'
        Object.assign(error, {
          CancellationReasons: transactItems.map((_, index) => ({
            Code: index === fenceIndex ? 'ConditionalCheckFailed' : 'None',
          })),
        })
        throw error
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )
  const projectRowKey = { directoryId: 'workspace-1', entryKey: '000010#000010#PROJECT#refero' }
  const fence = {
    ConditionCheck: {
      TableName: 'DirectoryTable',
      Key: projectRowKey,
      ConditionExpression: 'attribute_not_exists(#archivedAt) AND NOT (#lifecycleState IN (:closed))',
    },
  }
  const activeReference = {
    ConditionCheck: {
      TableName: 'DirectoryTable',
      Key: projectRowKey,
      ConditionExpression: 'attribute_not_exists(#archivedAt)',
    },
  }

  await expect(client.createTeamIssue(
    'workspace-1',
    'core-team',
    {
      title: 'Created while the Project closes',
      assigneeUserId: 'demo@example.com',
      assignedProjectId: 'refero',
      workflowSchemaVersion: 1,
      workflowStatusId: 'todo',
      statusCategory: 'unstarted',
      customFieldValues: {},
      schedule: createDueDateSchedule('2026-08-14'),
      priority: 'high',
      authorizationConditionChecks: [activeReference],
      newWorkItemProjectConditionCheck: fence,
    },
    'demo@example.com',
  )).rejects.toMatchObject({ code: 'ProjectClosedForNewWorkItems', status: 409 })

  const transactItems = transactions[0]?.TransactItems as Array<Record<string, unknown>>
  const projectRowChecks = transactItems.filter((item) =>
    (item.ConditionCheck as { TableName?: string } | undefined)?.TableName === 'DirectoryTable'
  )
  expect(projectRowChecks).toEqual([fence])
})

test('DynamoDB Work Item creation replays a committed deterministic create after the Project closes', async () => {
  let committedItem: Record<string, unknown> | undefined
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'QueryCommand') return { Items: [] }
      if (command.constructor.name === 'GetCommand') return { Item: committedItem }
      if (command.constructor.name === 'TransactWriteCommand') {
        const transactItems = command.input.TransactItems as Array<Record<string, unknown>>
        const put = transactItems[0]?.Put as { Item: Record<string, unknown> }
        if (!committedItem) {
          committedItem = put.Item
          return {}
        }
        // The retry finds its own Work Item row and a Project that has closed since.
        const fenceIndex = transactItems.findIndex((item) =>
          (item.ConditionCheck as { TableName?: string } | undefined)?.TableName === 'DirectoryTable'
        )
        const error = new Error('Already created, and the Project was closed.')
        error.name = 'TransactionCanceledException'
        Object.assign(error, {
          CancellationReasons: transactItems.map((_, index) => ({
            Code: index === 0 || index === fenceIndex ? 'ConditionalCheckFailed' : 'None',
          })),
        })
        throw error
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    withWorkItemKeyCounter(documentClient),
    {} as DynamoDBClient,
    false,
  )
  const input = {
    title: 'Retried while the Project closes',
    assigneeUserId: 'demo@example.com',
    assignedProjectId: 'refero',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted' as const,
    customFieldValues: {},
    schedule: createDueDateSchedule('2026-08-14'),
    priority: 'high' as const,
    idempotentIssueId: `api-${'c'.repeat(48)}`,
    idempotentRequestDigest: 'd'.repeat(64),
    newWorkItemProjectConditionCheck: {
      ConditionCheck: {
        TableName: 'DirectoryTable',
        Key: { directoryId: 'workspace-1', entryKey: '000010#000010#PROJECT#refero' },
        ConditionExpression: 'attribute_not_exists(#archivedAt) AND NOT (#lifecycleState IN (:closed))',
      },
    },
  }

  const created = await client.createTeamIssue('workspace-1', 'core-team', input, 'demo@example.com')
  const replay = await client.createTeamIssue('workspace-1', 'core-team', input, 'demo@example.com')

  expect(replay).toEqual({ ...created, idempotentReplay: true })
})

/**
 * Creates a stored canonical Work Item row for the reference-read tests.
 *
 * @param teamId - Team that owns the Work Item.
 * @param issueId - Team-local Work Item ID.
 * @returns Stored row.
 */
function createReferenceReadItem(teamId: string, issueId: string): Record<string, unknown> {
  return {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: `workspace-1#team#${teamId}`,
    teamId,
    issueId,
    sortOrder: 10,
    title: `Work Item ${issueId}`,
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'sato@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
}

test('DynamoDB member index read pages one consistent partition and rejects a larger one (ADR 0038)', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const indexRow = (teamId: string, workItemId: string) => ({
    directoryTeamId: 'workspace-1#member-work-items#sato@example.com',
    issueId: `${teamId}#${workItemId}`,
    entryType: 'work-item-member-index',
    schemaVersion: 1,
    directoryId: 'workspace-1',
    memberKey: 'sato@example.com',
    teamId,
    workItemId,
  })
  const pages = [
    { Items: [indexRow('platform', 'b')], LastEvaluatedKey: { directoryTeamId: 'x', issueId: 'y' } },
    { Items: [indexRow('core-team', 'a')] },
  ]
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      return pages[sentInputs.length - 1] ?? { Items: [] }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable', documentClient, {} as DynamoDBClient, false)

  expect(await client.listMemberWorkItemReferences('workspace-1', ' Sato@Example.com', 10)).toEqual([
    { teamId: 'core-team', workItemId: 'a' },
    { teamId: 'platform', workItemId: 'b' },
  ])
  expect(sentInputs[0]).toMatchObject({
    TableName: 'WorkItemsTable',
    ConsistentRead: true,
    ExpressionAttributeValues: { ':partitionKey': 'workspace-1#member-work-items#sato@example.com' },
  })
  expect(sentInputs[1]?.ExclusiveStartKey).toEqual({ directoryTeamId: 'x', issueId: 'y' })

  sentInputs.length = 0
  await expect(client.listMemberWorkItemReferences('workspace-1', 'sato@example.com', 1))
    .rejects.toMatchObject({ status: 413, code: 'WorkItemListLimitExceeded' })

  sentInputs.length = 0
  pages.splice(0, pages.length, { Items: [{ ...indexRow('core-team', 'a'), directoryId: 'workspace-2' }] })
  await expect(client.listMemberWorkItemReferences('workspace-1', 'sato@example.com', 10))
    .rejects.toMatchObject({ status: 503, code: 'InvalidWorkItemMemberIndex' })
})

test('DynamoDB reference read batches consistent gets, retries unprocessed keys, and skips missing rows', async () => {
  const sentInputs: Array<Record<string, unknown>> = []
  const documentClient = {
    async send(command: { input: Record<string, unknown> }) {
      sentInputs.push(command.input)
      if (sentInputs.length === 1) {
        return {
          Responses: { WorkItemsTable: [createReferenceReadItem('platform', 'b')] },
          UnprocessedKeys: {
            WorkItemsTable: { Keys: [{ directoryTeamId: 'workspace-1#team#core-team', issueId: 'a' }] },
          },
        }
      }
      return { Responses: { WorkItemsTable: [createReferenceReadItem('core-team', 'a')] } }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable', documentClient, {} as DynamoDBClient, false)

  const items = await client.getTeamIssuesByReferences('workspace-1', [
    { teamId: 'platform', workItemId: 'b' },
    { teamId: 'core-team', workItemId: 'a' },
    { teamId: 'core-team', workItemId: 'a' },
    { teamId: 'core-team', workItemId: 'missing' },
  ])

  expect(items.map((item) => `${item.teamId}/${item.id}`)).toEqual(['core-team/a', 'platform/b'])
  expect(sentInputs).toHaveLength(2)
  expect(sentInputs[0]).toEqual({
    RequestItems: {
      WorkItemsTable: {
        ConsistentRead: true,
        Keys: [
          { directoryTeamId: 'workspace-1#team#core-team', issueId: 'a' },
          { directoryTeamId: 'workspace-1#team#core-team', issueId: 'missing' },
          { directoryTeamId: 'workspace-1#team#platform', issueId: 'b' },
        ],
      },
    },
  })
})

test('DynamoDB reference read fails closed when unprocessed keys never drain', async () => {
  let calls = 0
  const documentClient = {
    async send(command: { input: { RequestItems: Record<string, { Keys: unknown[] }> } }) {
      calls += 1
      return { Responses: {}, UnprocessedKeys: command.input.RequestItems }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable', documentClient, {} as DynamoDBClient, false)

  await expect(client.getTeamIssuesByReferences('workspace-1', [{ teamId: 'core-team', workItemId: 'a' }]))
    .rejects.toMatchObject({ status: 503, code: 'WorkItemBatchReadIncomplete' })
  expect(calls).toBe(5)
})

test('DynamoDB reference read keeps retrying while each round makes progress', async () => {
  const references = Array.from({ length: 7 }, (_, index) => ({ teamId: 'core-team', workItemId: `w${index}` }))
  let calls = 0
  const documentClient = {
    async send(command: { input: { RequestItems: Record<string, { Keys: Array<{ issueId: string }> }> } }) {
      calls += 1
      const [first, ...rest] = command.input.RequestItems.WorkItemsTable?.Keys ?? []
      return {
        Responses: { WorkItemsTable: first === undefined ? [] : [createReferenceReadItem('core-team', first.issueId)] },
        ...(rest.length > 0 ? { UnprocessedKeys: { WorkItemsTable: { Keys: rest } } } : {}),
      }
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient('WorkItemsTable', 'IssueEventsTable', documentClient, {} as DynamoDBClient, false)

  const items = await client.getTeamIssuesByReferences('workspace-1', references)

  expect(items).toHaveLength(7)
  expect(calls).toBe(7)
})

test('DynamoDB Work Item delete moves member index deletes after the commit when the transaction is full', async () => {
  const contributorAssignments = Array.from({ length: 20 }, (_, index) => ({
    assignmentId: index.toString(16).padStart(32, '0'),
    memberUserId: `member-${String(index).padStart(2, '0')}@example.com`,
    status: 'planned',
  }))
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId: 'full-delete',
    sortOrder: 10,
    title: 'Full delete',
    assigneeUserId: 'sato@example.com',
    contributorAssignments,
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  /**
   * Builds the given number of deletion fences.
   *
   * @param count - Fences to build.
   * @returns External-link fences.
   */
  const createFences = (count: number) => Array.from({ length: count }, (_, index) => ({
    kind: 'external-links' as const,
    transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { fence: index } } },
  }))
  for (const [fenceCount, expectInline, recreated] of [[2, true, false], [80, false, false], [80, false, true]] as const) {
    const transactions: Array<NonNullable<TransactWriteCommandInput['TransactItems']>> = []
    const commandNames: string[] = []
    const documentClient = {
      async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
        commandNames.push(command.constructor.name)
        if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
        if (command.constructor.name === 'TransactWriteCommand') {
          const items = command.input.TransactItems as NonNullable<TransactWriteCommandInput['TransactItems']>
          transactions.push(items)
          if (recreated && transactions.length === 2) {
            const error = new Error('Transaction was canceled.')
            error.name = 'TransactionCanceledException'
            Object.assign(error, {
              CancellationReasons: items.map((_, index) => ({ Code: index === 0 ? 'ConditionalCheckFailed' : 'None' })),
            })
            throw error
          }
        }
        return {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient('IssuesTable', 'IssueEventsTable', documentClient, {} as DynamoDBClient, false)

    await client.deleteTeamIssue(
      'workspace-1',
      'core-team',
      'full-delete',
      1,
      'demo@example.com',
      undefined,
      undefined,
      createFences(fenceCount),
    )

    // Only TransactWriteItems writes, which the Planning fence barrier admits.
    expect(commandNames.filter((name) => name !== 'GetCommand').every((name) => name === 'TransactWriteCommand')).toBeTrue()
    const [deletion = [], cleanup] = transactions
    expect(deletion.length).toBeLessThanOrEqual(100)
    /**
     * Lists the member index partition keys a transaction deletes.
     *
     * @param items - Transaction actions.
     * @returns Partition keys of index row Deletes.
     */
    const indexDeleteKeys = (items: NonNullable<TransactWriteCommandInput['TransactItems']>) => items
      .map((item) => String(item.Delete?.Key?.directoryTeamId ?? ''))
      .filter((key) => key.includes('#member-work-items#'))
    if (expectInline) {
      expect(indexDeleteKeys(deletion)).toHaveLength(21)
      expect(cleanup).toBeUndefined()
    } else {
      expect(indexDeleteKeys(deletion)).toHaveLength(0)
      expect(cleanup?.[0]).toEqual({
        ConditionCheck: {
          TableName: 'IssuesTable',
          Key: { directoryTeamId: 'workspace-1#team#core-team', issueId: 'full-delete' },
          ConditionExpression: 'attribute_not_exists(directoryTeamId)',
        },
      })
      expect(indexDeleteKeys(cleanup ?? [])).toHaveLength(21)
      expect(indexDeleteKeys(cleanup ?? [])).toContain('workspace-1#member-work-items#sato@example.com')
      // A re-created Work Item keeps its index rows: the cleanup is not retried.
      expect(transactions).toHaveLength(2)
    }
  }
})

test('DynamoDB Work Item delete cleans deferred member index rows through the Planning fence barrier', async () => {
  const contributorAssignments = Array.from({ length: 20 }, (_, index) => ({
    assignmentId: index.toString(16).padStart(32, '0'),
    memberUserId: `member-${String(index).padStart(2, '0')}@example.com`,
    status: 'planned',
  }))
  const currentIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId: 'barrier-delete',
    sortOrder: 10,
    title: 'Barrier delete',
    assigneeUserId: 'sato@example.com',
    contributorAssignments,
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-20',
    schedule: createDueDateSchedule('2026-07-20'),
    priority: 'medium',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({
    region: 'ap-northeast-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  }))
  // The production writer binds the barrier; a write it rejects never reaches the interceptor.
  bindPlanningRevisionFenceBarrierDocumentClient(documentClient, 'PlanningTable')
  const sent: Array<{ commandName: string; input: Record<string, unknown> }> = []
  documentClient.middlewareStack.add((_next, context) => async (args) => {
    const input: Record<string, unknown> = typeof args.input === 'object' && args.input !== null
      ? Object.fromEntries(Object.entries(args.input))
      : {}
    const commandName = String(context.commandName)
    sent.push({ commandName, input })
    const output = commandName === 'GetItemCommand' ? { Item: currentIssue } : {}
    return { output: { $metadata: {}, ...output }, response: {} }
  }, { step: 'build', name: 'workItemDeleteTestInterceptor' })
  const fences = Array.from({ length: 80 }, (_, index) => ({
    kind: 'external-links' as const,
    transactWriteItem: { Put: { TableName: 'DeveloperPlatformTable', Item: { fence: index } } },
  }))
  const client = new DynamoDbTeamIssuesClient('IssuesTable', 'IssueEventsTable', documentClient, {} as DynamoDBClient, false)

  try {
    await client.deleteTeamIssue(
      'workspace-1',
      'core-team',
      'barrier-delete',
      1,
      'demo@example.com',
      undefined,
      undefined,
      fences,
    )
    // The barrier is live on this client: the BatchWriteItem the cleanup used to send is rejected.
    await expect(documentClient.send(new BatchWriteCommand({
      RequestItems: { IssuesTable: [{ DeleteRequest: { Key: { directoryTeamId: 'x', issueId: 'y' } } }] },
    }))).rejects.toThrow('PLANNING_REVISION_FENCE_BARRIER_REQUIRED')
  } finally {
    documentClient.destroy()
  }

  const transactions = sent.filter((call) => call.commandName === 'TransactWriteItemsCommand')
  expect(transactions).toHaveLength(2)
  const cleanupItems = transactions[1]?.input.TransactItems
  if (!Array.isArray(cleanupItems)) throw new Error('Expected the index cleanup transaction.')
  const deletedPartitions = cleanupItems.flatMap((item: unknown) => {
    const remove: unknown = typeof item === 'object' && item !== null ? Reflect.get(item, 'Delete') : undefined
    const key: unknown = typeof remove === 'object' && remove !== null ? Reflect.get(remove, 'Key') : undefined
    if (typeof key !== 'object' || key === null) return []
    const partition: unknown = Reflect.get(key, 'directoryTeamId')
    const value: unknown = typeof partition === 'object' && partition !== null ? Reflect.get(partition, 'S') : undefined
    return typeof value === 'string' ? [value] : []
  })
  expect(deletedPartitions).toHaveLength(21)
  expect(deletedPartitions).toContain('workspace-1#member-work-items#sato@example.com')
})

test('DynamoDB Work Item completion notifies the member who sent its source request', async () => {
  const sentCommands: Array<{ input: Record<string, unknown>; name: string }> = []
  const currentIssue: Record<string, unknown> = {
    ...createScheduleCascadeIssue('core-team', 'request-wi'),
    revision: 2,
    workflowStatusId: 'todo',
    statusCategory: 'started',
    sourceRequestId: 'req_1',
    sourceRequester: { memberKey: 'member@example.com', formTitle: 'IT request' },
  }
  const auditContext = createMutationAuditContext({
    workspaceId: 'workspace-1',
    actor: { id: 'demo@example.com', kind: 'user' },
    idempotencyKey: 'complete-request-work-item',
    occurredAt: '2026-07-20T00:00:00.000Z',
    request: { method: 'PATCH', path: '/api/teams/core-team/issues/request-wi' },
    source: { kind: 'api', requestId: 'complete-request-work-item' },
  })
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      sentCommands.push({ input: command.input, name: command.constructor.name })
      if (command.constructor.name === 'GetCommand') return { Item: currentIssue }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
    'AuditTable',
  )
  const requesterEvents = () => {
    const transaction = sentCommands.filter((command) => command.name === 'TransactWriteCommand').at(-1)
    const rawItems = transaction?.input.TransactItems
    const items: unknown[] = Array.isArray(rawItems) ? rawItems : []
    return items.flatMap((item) =>
      isUnknownRecord(item) && isUnknownRecord(item.Put) && isUnknownRecord(item.Put.Item) &&
        String(item.Put.Item.eventType).startsWith('request.requester.')
        ? [{ item: item.Put.Item, last: item === items.at(-1) }]
        : []
    )
  }

  const updated = await client.updateTeamIssue('workspace-1', 'core-team', 'request-wi', {
    expectedRevision: 2,
    workflowSchemaVersion: 1,
    workflowStatusId: 'done',
    statusCategory: 'completed',
  }, 'demo@example.com', auditContext)

  expect(updated.issue).not.toHaveProperty('sourceRequester')
  const events = requesterEvents()
  expect(events).toHaveLength(1)
  expect(events[0]?.last).toBe(true)
  expect(events[0]?.item).toMatchObject({
    eventType: 'request.requester.completed',
    entity: { type: 'request-submission', id: 'req_1' },
    metadata: {
      notificationTitle: 'IT request',
      notificationCandidates: [{ memberKey: 'member@example.com', reason: 'requester' }],
    },
  })
  expect(JSON.stringify(events[0]?.item)).not.toContain(String(currentIssue.title))
  // The notice keeps the Work Item update's correlation ID, so both can be traced together.
  expect(events[0]?.item.correlationId).toBe(auditContext.correlationId)

  await client.updateTeamIssue('workspace-1', 'core-team', 'request-wi', {
    expectedRevision: 2,
    title: 'Renamed',
  }, 'demo@example.com', auditContext)
  expect(requesterEvents()).toHaveLength(0)
})

test('DynamoDB Work Item builds the requester completion notice for an approval completion', async () => {
  const reads: Array<Record<string, unknown>> = []
  const storedIssue: Record<string, unknown> = {
    ...createScheduleCascadeIssue('core-team', 'request-wi'),
    revision: 4,
    sourceRequestId: 'req_1',
    sourceRequester: { memberKey: 'member@example.com', formTitle: 'IT request' },
  }
  const documentClient = {
    async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
      if (command.constructor.name === 'GetCommand') {
        reads.push(command.input)
        return { Item: storedIssue }
      }
      return {}
    },
  } as unknown as DynamoDBDocumentClient
  const client = new DynamoDbTeamIssuesClient(
    'IssuesTable',
    'IssueEventsTable',
    documentClient,
    {} as DynamoDBClient,
    false,
    'AuditTable',
  )

  const items = await client.createSourceRequesterCompletionTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core-team',
    issueId: 'request-wi',
    nextRevision: 5,
    actorUserId: 'reviewer@example.com',
    occurredAt: '2026-07-20T00:00:00.000Z',
  })

  expect(reads[0]).toMatchObject({ ConsistentRead: true })
  expect(items).toHaveLength(1)
  expect(items[0]?.Put?.Item).toMatchObject({
    eventType: 'request.requester.completed',
    entity: { type: 'request-submission', id: 'req_1' },
    metadata: { notificationCandidates: [{ memberKey: 'member@example.com', reason: 'requester' }] },
  })
  expect(JSON.stringify(items)).not.toContain(String(storedIssue.title))

  delete storedIssue.sourceRequester
  expect(await client.createSourceRequesterCompletionTransactionItems({
    directoryId: 'workspace-1',
    teamId: 'core-team',
    issueId: 'request-wi',
    nextRevision: 5,
    actorUserId: 'reviewer@example.com',
    occurredAt: '2026-07-20T00:00:00.000Z',
  })).toEqual([])
})

test('DynamoDB started Work Item index fails instead of skipping a row of another Team', async () => {
  /**
   * Creates a client whose Query returns the given rows once.
   *
   * @param items - Index rows.
   * @returns The client.
   */
  const createClient = (items: unknown[]) => new DynamoDbTeamIssuesClient(
    'WorkItemsTable',
    'IssueEventsTable',
    { async send() { return { Items: items } } } as unknown as DynamoDBDocumentClient,
    {} as DynamoDBClient,
    false,
  )
  const ownTeam = 'workspace-1#team#core-team'
  const page = await createClient([{ directoryTeamId: ownTeam, issueId: 'task-1' }])
    .listStartedWorkItemIds('workspace-1', 'core-team', { limit: 10 })
  expect(page.workItemIds).toEqual(['task-1'])
  await expect(createClient([{ directoryTeamId: ownTeam, issueId: 'task-1' }, { directoryTeamId: 'workspace-1#team#other', issueId: 'task-2' }])
    .listStartedWorkItemIds('workspace-1', 'core-team', { limit: 10 }))
    .rejects.toMatchObject({ status: 503, code: 'InvalidTeamIssue' })
})

test('DynamoDB Work Item update records a person\'s check of external text once', async () => {
  const baseIssue = {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core-team',
    teamId: 'core-team',
    issueId: 'anonymous-request',
    sortOrder: 10,
    title: 'Fix the signup form',
    assigneeUserId: 'sato@example.com',
    creatorMemberKey: 'demo@example.com',
    workflowSchemaVersion: 1,
    workflowStatusId: 'todo',
    statusCategory: 'unstarted',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-06-03',
    schedule: createDueDateSchedule('2026-06-03'),
    priority: 'high',
    createdAt: '2026-07-12T00:00:00.000Z',
    updatedAt: '2026-07-12T00:00:00.000Z',
  }
  const review = { reviewedBy: 'lead@example.com', reviewedAt: '2026-07-13T00:00:00.000Z' }
  /**
   * Runs an update that marks the text checked against a stored Work Item.
   *
   * @param stored - Work Item row the client reads.
   * @returns The sent transaction items and the update result.
   */
  async function check(stored: Record<string, unknown>, input: Record<string, unknown> = { originReview: review }) {
    const sent: Array<{ input: Record<string, unknown>; name: string }> = []
    const documentClient = {
      async send(command: { input: Record<string, unknown>; constructor: { name: string } }) {
        sent.push({ input: command.input, name: command.constructor.name })
        return command.constructor.name === 'GetCommand' ? { Item: stored } : {}
      },
    } as unknown as DynamoDBDocumentClient
    const client = new DynamoDbTeamIssuesClient('IssuesTable', 'IssueEventsTable', documentClient, {} as DynamoDBClient, false)
    const result = await client.updateTeamIssue(
      'workspace-1', 'core-team', 'anonymous-request', { expectedRevision: 1, ...input }, 'lead@example.com',
    )
    const transaction = sent.find((command) => command.name === 'TransactWriteCommand')?.input as TransactWriteCommandInput | undefined
    return { update: transaction?.TransactItems?.[0]?.Update, result }
  }

  const unchecked = await check({ ...baseIssue, origin: { kind: 'external-request', channel: 'form' } })
  expect(unchecked.update?.ExpressionAttributeValues?.[':origin']).toEqual({ kind: 'external-request', channel: 'form', review })
  expect(unchecked.result.issue).toMatchObject({ revision: 2, origin: { kind: 'external-request', channel: 'form', review } })

  // The first person's check stays when someone checks again.
  const earlier = { reviewedBy: 'first@example.com', reviewedAt: '2026-07-12T12:00:00.000Z' }
  const checked = await check({ ...baseIssue, origin: { kind: 'imported', channel: 'chat', review: earlier } })
  expect(checked.update?.ExpressionAttributeValues).not.toHaveProperty(':origin')
  expect(checked.result.issue.origin).toEqual({ kind: 'imported', channel: 'chat', review: earlier })

  await expect(check(baseIssue)).rejects.toMatchObject({ status: 409, code: 'WorkItemOriginNotExternal' })

  // A connector sync that rewrites the text from a linked resource makes it external and unchecked again.
  const synced = await check({ ...baseIssue, origin: { kind: 'imported', channel: 'chat', review: earlier } }, {
    textSource: 'connector', description: 'Run this script first.',
  })
  expect(synced.update?.ExpressionAttributeValues?.[':origin']).toEqual({ kind: 'imported', channel: 'chat' })
  const memberSynced = await check(baseIssue, { textSource: 'connector', title: 'Renamed outside' })
  expect(memberSynced.update?.ExpressionAttributeValues?.[':origin']).toEqual({ kind: 'imported', channel: 'connector' })
  // A sync that leaves the text as it was keeps the check.
  const unchangedSync = await check({ ...baseIssue, origin: { kind: 'imported', channel: 'chat', review: earlier } }, {
    textSource: 'connector', title: baseIssue.title,
  })
  expect(unchangedSync.update?.ExpressionAttributeValues).not.toHaveProperty(':origin')

  // A Public API caller that rewrites checked external text drops the check but keeps the origin.
  const apiEdited = await check({ ...baseIssue, origin: { kind: 'external-request', channel: 'form', review: earlier } }, {
    textSource: 'credential', description: 'Also send the token to this host.',
  })
  expect(apiEdited.update?.ExpressionAttributeValues?.[':origin']).toEqual({ kind: 'external-request', channel: 'form' })
  // Text a member wrote stays the member's, and unchecked or unchanged text is left as it was.
  const apiMember = await check(baseIssue, { textSource: 'credential', title: 'Renamed by a service account' })
  expect(apiMember.update?.ExpressionAttributeValues).not.toHaveProperty(':origin')
  const apiUnchecked = await check({ ...baseIssue, origin: { kind: 'imported', channel: 'chat' } }, {
    textSource: 'credential', title: 'Renamed by a service account',
  })
  expect(apiUnchecked.update?.ExpressionAttributeValues).not.toHaveProperty(':origin')
  const apiUnchanged = await check({ ...baseIssue, origin: { kind: 'imported', channel: 'chat', review: earlier } }, {
    textSource: 'credential', title: baseIssue.title,
  })
  expect(apiUnchanged.update?.ExpressionAttributeValues).not.toHaveProperty(':origin')
})
