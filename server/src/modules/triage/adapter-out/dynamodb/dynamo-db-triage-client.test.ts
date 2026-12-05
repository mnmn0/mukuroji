import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { describe, expect, spyOn, test } from 'bun:test'
import {
  TRIAGE_CONFIGURATION_SCHEMA_VERSION,
  TRIAGE_ENTRY_SCHEMA_VERSION,
  type TriageConfiguration,
  type TriageEntry,
  type UpdateTriageConfigurationInput,
} from '@mukuroji/contracts'
import { createMutationAuditContext } from '../../../audit'
import { createTriageCapabilities, TriageError } from '../../domain/triage-entry'
import {
  createTriageActionAuditIdempotencyKey,
  createTriageInputFingerprint,
  type TriageIdempotency,
} from '../../triage'
import {
  createTriageEntryTransactionItems,
  createTriageQueueKey,
} from './triage-transactions'
import {
  DynamoDbTriageClient,
  type TriageCanonicalWorkItemReader,
  type TriageConfigurationReferenceValidator,
  type TriageAdmissionValidator,
} from './dynamo-db-triage-client'

/** Stable client adapter test instant. */
const NOW = '2026-08-09T00:00:00.000Z'

/** Creates a semantic test context for one target-specific Triage action.
 *
 * @param entryId Target Entry selected by the client.
 * @param idempotency Target receipt identity selected by the client.
 * @returns Immutable non-fabricated test source context.
 */
function createTestAuditContext(entryId: string, idempotency: TriageIdempotency) {
  return createMutationAuditContext({
    workspaceId: 'workspace-1',
    actor: { id: 'member@example.com', kind: 'user' },
    idempotencyKey: createTriageActionAuditIdempotencyKey(entryId, idempotency),
    occurredAt: NOW,
    request: {
      method: 'TEST',
      path: 'triage-client-test/apply-action',
    },
    source: {
      kind: 'system',
      route: 'triage-client-test',
    },
  })
}

/** Creates a metadata-only entry containing fields that must not reach a receipt response. */
function createEntry(): TriageEntry {
  const permission = {
    visibility: 'metadata-only',
    canReply: false,
    guestVisible: false,
    checkedAt: NOW,
  } satisfies TriageEntry['permission']
  return {
    schemaVersion: TRIAGE_ENTRY_SCHEMA_VERSION,
    id: 'triage-1',
    workspaceId: 'workspace-1',
    source: { kind: 'email', sourceId: 'message-1' },
    sourcePreview: {
      title: 'Support request',
      body: 'sensitive body',
      permalink: 'https://mail.example.com/message/1',
      attachmentCount: 0,
      commentCount: 1,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: {
      displayName: 'Requester',
      email: 'requester@example.com',
      avatarUrl: 'https://cdn.example.com/avatar.png',
      guest: false,
    },
    receivedAt: NOW,
    lastActivityAt: NOW,
    state: 'accepted',
    routing: {
      reason: 'Support route.',
      candidates: [{ teamId: 'support', reason: 'Rule match.', permitted: true }],
    },
    teamId: 'support',
    permission,
    retention: { expiresAt: '2027-08-09T00:00:00.000Z' },
    canonicalWorkItem: { teamId: 'support', workItemId: 'work-item-1' },
    capabilities: createTriageCapabilities({ state: 'accepted', permission }),
    events: [],
    revision: 2,
    createdAt: NOW,
    updatedAt: '2026-08-09T00:05:00.000Z',
  }
}

/** Optional dependencies for a DynamoDB client test harness. */
type HarnessOptions = {
  /** Current canonical Work Item fields used to refresh accepted projections. */
  readCanonicalWorkItem?: TriageCanonicalWorkItemReader
  /** Live validator invoked by source admission. */
  validateAdmission?: TriageAdmissionValidator
  /** Commit-time settings reference guards. */
  validateConfigurationReferences?: TriageConfigurationReferenceValidator
  /** Customer table used to test cross-store association conditions. */
  customerTableName?: string
}

/** Creates a real DocumentClient whose send method follows a deterministic response list.
 *
 * @param responses Ordered DocumentClient results or errors.
 * @param options Optional admission dependencies.
 * @returns A client, captured commands, and cleanup hook.
 */
function createHarness(responses: unknown[], options: HarnessOptions = {}) {
  const lowLevelClient = new DynamoDBClient({
    region: 'us-east-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  })
  const documentClient = DynamoDBDocumentClient.from(lowLevelClient)
  let callIndex = 0
  const commands: Array<{ name: string; input: Record<string, unknown> }> = []
  const sendSpy = spyOn(documentClient, 'send')
  sendSpy.mockImplementation(async (command) => {
    const constructorValue = Reflect.get(command, 'constructor')
    const input = Reflect.get(command, 'input')
    if (typeof constructorValue !== 'function' || typeof constructorValue.name !== 'string' ||
      typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new TypeError('Expected an AWS DocumentClient command.')
    }
    commands.push({
      name: constructorValue.name,
      input: Object.fromEntries(Object.entries(input)),
    })
    const response = responses[callIndex]
    callIndex += 1
    if (response instanceof Error) throw response
    return response ?? {}
  })
  return {
    client: new DynamoDbTriageClient({
      tableName: 'RequestIntakeTable',
      documentClient,
      cursorSecret: 'test-cursor-secret',
      now: () => new Date(NOW),
      id: () => 'triage-manual-1',
      ...(options.customerTableName ? { customerTableName: options.customerTableName } : {}),
      ...(options.readCanonicalWorkItem
        ? { readCanonicalWorkItem: options.readCanonicalWorkItem }
        : {}),
      ...(options.validateAdmission
        ? { validateAdmission: options.validateAdmission }
        : {}),
      ...(options.validateConfigurationReferences
        ? { validateConfigurationReferences: options.validateConfigurationReferences }
        : {}),
    }),
    calls: () => callIndex,
    commands,
    restore: () => sendSpy.mockRestore(),
  }
}

/** Creates the persisted Team configuration observed by one admission attempt. */
function createManualRotationConfiguration(
  revision: number,
  nextIndex: number,
): TriageConfiguration {
  return {
    schemaVersion: TRIAGE_CONFIGURATION_SCHEMA_VERSION,
    workspaceId: 'workspace-1',
    teamId: 'support',
    rules: [{
      id: 'manual-support',
      name: 'Manual support',
      enabled: true,
      order: 1,
      sourceKinds: ['manual-handoff'],
      keywords: [],
      teamId: 'support',
      projectId: 'configured-project',
      owner: { type: 'rotation', rotationId: 'support-rotation' },
    }],
    rotations: [{
      id: 'support-rotation',
      name: 'Support rotation',
      memberUserIds: ['one@example.com', 'two@example.com'],
      nextIndex,
    }],
    slaPolicies: [{
      id: 'manual-sla',
      name: 'Manual response',
      sourceKinds: ['manual-handoff'],
      responseMinutes: 60,
      escalationMinutes: 30,
      escalationOwnerUserId: 'lead@example.com',
    }],
    allowedBulkActions: ['assign', 'decline', 'snooze'],
    retentionDays: 30,
    revision,
    updatedAt: '2026-08-08T00:00:00.000Z',
  }
}

/** Creates one focused settings replacement fixture. */
function createConfigurationInput(
  expectedRevision: number,
  retentionDays = 30,
): UpdateTriageConfigurationInput {
  return {
    expectedRevision,
    rules: [],
    rotations: [],
    slaPolicies: [],
    allowedBulkActions: ['assign', 'decline', 'snooze'],
    retentionDays,
  }
}

/** Creates the exact persisted settings snapshot produced by a focused replacement. */
function createConfigurationSnapshot(
  revision: number,
  retentionDays = 30,
): TriageConfiguration {
  return {
    schemaVersion: TRIAGE_CONFIGURATION_SCHEMA_VERSION,
    workspaceId: 'workspace-1',
    teamId: 'support',
    rules: [],
    rotations: [],
    slaPolicies: [],
    allowedBulkActions: ['assign', 'decline', 'snooze'],
    retentionDays,
    revision,
    updatedAt: NOW,
  }
}

/** Returns the Put item with a matching persisted discriminator. */
function findTransactionPutItem(
  transactionItems: unknown,
  entryType: string,
): Record<string, unknown> | undefined {
  if (!Array.isArray(transactionItems)) return undefined
  for (const transactionItem of transactionItems) {
    if (!transactionItem || typeof transactionItem !== 'object') continue
    const put = Reflect.get(transactionItem, 'Put')
    if (!put || typeof put !== 'object') continue
    const item = Reflect.get(put, 'Item')
    if (item && typeof item === 'object' && Reflect.get(item, 'entryType') === entryType) {
      return Object.fromEntries(Object.entries(item))
    }
  }
  return undefined
}

/** Returns the configuration snapshot carried by a settings or admission transaction. */
function findTransactionConfiguration(
  transactionItems: unknown,
): Record<string, unknown> | undefined {
  if (!Array.isArray(transactionItems)) return undefined
  for (const transactionItem of transactionItems) {
    if (!transactionItem || typeof transactionItem !== 'object') continue
    const put = Reflect.get(transactionItem, 'Put')
    if (put && typeof put === 'object') {
      const item = Reflect.get(put, 'Item')
      if (item && typeof item === 'object' && Reflect.get(item, 'entryType') === 'triage-configuration') {
        return Object.fromEntries(Object.entries(item))
      }
    }
    const update = Reflect.get(transactionItem, 'Update')
    if (update && typeof update === 'object') {
      const values = Reflect.get(update, 'ExpressionAttributeValues')
      if (values && typeof values === 'object') {
        const configuration = Reflect.get(values, ':configuration')
        if (configuration && typeof configuration === 'object') {
          return {
            configuration,
            revision: Reflect.get(values, ':revision'),
          }
        }
        if (Reflect.get(values, ':nextRotationCursors') !== undefined) {
          return { revision: Reflect.get(values, ':expectedRevision') }
        }
      }
    }
  }
  return undefined
}

describe('DynamoDbTriageClient action receipt lookup', () => {
  test('returns the current permission-safe entry without storing a historical source copy', async () => {
    const entry = createEntry()
    const fingerprint = createTriageInputFingerprint({ action: 'accept', entryId: entry.id })
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      {
        Item: {
          entryType: 'triage-operation-receipt',
          workspaceId: 'workspace-1',
          entryId: 'triage-1',
          inputFingerprint: fingerprint,
          resultRevision: 2,
        },
      },
      { Item: storedEntry },
    ])

    try {
      const receipt = await harness.client.getActionReceipt('workspace-1', 'support', 'triage-1', {
        key: 'accept-1',
        fingerprint,
      })

      expect(receipt).toMatchObject({
        replayed: true,
        entry: {
          id: 'triage-1',
          sourcePreview: { title: 'Support request', body: '' },
          requester: { displayName: 'Requester', guest: false },
        },
      })
      expect(receipt?.entry.sourcePreview.permalink).toBeUndefined()
      expect(JSON.stringify(receipt)).not.toContain('requester@example.com')
      expect(harness.calls()).toBe(2)
    } finally {
      harness.restore()
    }
  })

  test('rejects an idempotency key reused with another semantic input', async () => {
    const originalFingerprint = createTriageInputFingerprint({ action: 'accept' })
    const harness = createHarness([{
      Item: {
        entryType: 'triage-operation-receipt',
        workspaceId: 'workspace-1',
        entryId: 'triage-1',
        inputFingerprint: originalFingerprint,
        resultRevision: 2,
      },
    }])

    try {
      await expect(harness.client.getActionReceipt('workspace-1', 'support', 'triage-1', {
        key: 'accept-1',
        fingerprint: createTriageInputFingerprint({ action: 'decline' }),
      })).rejects.toMatchObject({ code: 'TriageIdempotencyConflict', status: 409 })
      expect(harness.calls()).toBe(1)
    } finally {
      harness.restore()
    }
  })

  test('does not replay an action receipt through a different Team route', async () => {
    const entry = createEntry()
    const fingerprint = createTriageInputFingerprint({ action: 'accept', entryId: entry.id })
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      {
        Item: {
          entryType: 'triage-operation-receipt',
          workspaceId: 'workspace-1',
          entryId: entry.id,
          inputFingerprint: fingerprint,
          resultRevision: entry.revision,
        },
      },
      { Item: storedEntry },
    ])

    try {
      await expect(harness.client.getActionReceipt('workspace-1', 'other-team', entry.id, {
        key: 'accept-1',
        fingerprint,
      })).resolves.toBeUndefined()
      expect(harness.calls()).toBe(2)
    } finally {
      harness.restore()
    }
  })
})

describe('DynamoDbTriageClient transaction failure classification', () => {
  test('fences bulk target actions against the preflighted configuration revision', async () => {
    const entry = createEntry()
    entry.state = 'pending'
    entry.revision = 1
    entry.capabilities = createTriageCapabilities(entry)
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([{}, { Item: storedEntry }, {}])

    try {
      const idempotency = {
        key: 'bulk-target-1',
        fingerprint: createTriageInputFingerprint({ action: 'decline', entryId: entry.id }),
      }
      await harness.client.applyAction(
        'workspace-1',
        'support',
        entry.id,
        { id: 'member@example.com' },
        { action: 'decline', expectedRevision: 1, reason: 'Handled elsewhere.' },
        idempotency,
        createTestAuditContext(entry.id, idempotency),
        4,
      )

      const transactionInput = harness.commands[2]?.input
      if (!transactionInput || !Array.isArray(transactionInput.TransactItems)) {
        throw new TypeError('Expected a captured triage transaction.')
      }
      expect(transactionInput.TransactItems[0]).toMatchObject({
        ConditionCheck: {
          ConditionExpression:
            '(attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)) OR ' +
            '#configuration.#revision = :expectedRevision',
          ExpressionAttributeValues: { ':expectedRevision': 4 },
        },
      })
    } finally {
      harness.restore()
    }
  })

  test('bubbles non-conditional transaction cancellations instead of returning a revision conflict', async () => {
    const entry = createEntry()
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const throughputFailure = Object.assign(new Error('Transaction capacity exceeded.'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ProvisionedThroughputExceeded' }],
    })
    const harness = createHarness([{}, { Item: storedEntry }, throughputFailure])

    try {
      const fingerprint = createTriageInputFingerprint({ activityId: 'activity-1' })
      await expect(harness.client.recordSourceActivity(
        'workspace-1',
        'support',
        'triage-1',
        {
          activityId: 'activity-1',
          occurredAt: '2026-08-09T00:10:00.000Z',
          summary: 'Requester replied.',
          actorId: 'source:email',
        },
        { key: 'activity-1', fingerprint },
      )).rejects.toBe(throughputFailure)
      expect(harness.calls()).toBe(3)
    } finally {
      harness.restore()
    }
  })

  test('maps a cancellation caused only by a conditional check to a revision conflict', async () => {
    const entry = createEntry()
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const conflict = Object.assign(new Error('Entry revision changed.'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
    })
    const harness = createHarness([{}, { Item: storedEntry }, conflict, {}])

    try {
      const fingerprint = createTriageInputFingerprint({ activityId: 'activity-1' })
      await expect(harness.client.recordSourceActivity(
        'workspace-1',
        'support',
        'triage-1',
        {
          activityId: 'activity-1',
          occurredAt: '2026-08-09T00:10:00.000Z',
          summary: 'Requester replied.',
          actorId: 'source:email',
        },
        { key: 'activity-1', fingerprint },
      )).rejects.toMatchObject({ code: 'TriageRevisionConflict', status: 409 })
      expect(harness.calls()).toBe(4)
    } finally {
      harness.restore()
    }
  })
})

describe('DynamoDbTriageClient Customer cleanup', () => {
  test('clears matching Customer reverse links through the revision-fenced association transaction', async () => {
    const entry = createEntry()
    entry.customerId = 'customer-1'
    entry.contactId = 'contact-1'
    entry.customerRequestId = 'request-1'
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      { Items: [storedEntry] },
      { Item: storedEntry },
      {},
    ], { customerTableName: 'CustomersTable' })

    try {
      await harness.client.clearCustomerAssociations('workspace-1', 'customer-1', 'member@example.com')

      expect(harness.commands.map(({ name }) => name)).toEqual([
        'QueryCommand',
        'GetCommand',
        'TransactWriteCommand',
      ])
      const transaction = harness.commands[2]?.input
      expect(transaction?.TransactItems).toEqual(expect.arrayContaining([
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            TableName: 'CustomersTable',
            Key: { workspaceId: 'workspace-1', recordKey: 'META' },
            ConditionExpression: expect.stringContaining('#deletion.#customerId = :customerId'),
            ExpressionAttributeValues: expect.objectContaining({
              ':customerId': 'customer-1',
              ':triagePhase': 'triage',
            }),
          }),
        }),
        expect.objectContaining({
          Update: expect.objectContaining({
            ConditionExpression: '#revision = :expectedRevision AND teamId = :teamId',
            ExpressionAttributeValues: expect.objectContaining({
              ':expectedRevision': entry.revision,
              ':entry': expect.objectContaining({
                customerId: undefined,
                contactId: undefined,
                customerRequestId: undefined,
              }),
            }),
          }),
        }),
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            TableName: 'CustomersTable',
            Key: { workspaceId: 'workspace-1', recordKey: 'CUSTOMER#customer-1' },
            ConditionExpression: 'attribute_exists(#customer) AND #customer.#id = :customerId',
          }),
        }),
        expect.objectContaining({
          Put: expect.objectContaining({
            Item: expect.objectContaining({
              event: expect.objectContaining({ type: 'customer-associated' }),
            }),
          }),
        }),
      ]))
    } finally {
      harness.restore()
    }
  })

  test('requires an unmarked Customer for a new association', async () => {
    const entry = createEntry()
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      { Item: storedEntry },
      {},
    ], { customerTableName: 'CustomersTable' })

    try {
      await harness.client.associateCustomer(
        'workspace-1',
        entry.teamId,
        entry.id,
        { id: 'member@example.com' },
        {
          expectedRevision: entry.revision,
          customerId: 'customer-1',
        },
      )

      const transaction = harness.commands[1]?.input
      expect(transaction?.TransactItems).toEqual(expect.arrayContaining([
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            TableName: 'CustomersTable',
            Key: { workspaceId: 'workspace-1', recordKey: 'META' },
            ConditionExpression: expect.stringContaining('attribute_not_exists(#requestOperation)'),
            ExpressionAttributeNames: expect.objectContaining({
              '#contactOperation': 'contactOperation',
              '#requestOperation': 'requestOperation',
            }),
          }),
        }),
      ]))
    } finally {
      harness.restore()
    }
  })

  test('fences Contact and Request rows when creating a Customer association', async () => {
    const entry = createEntry()
    entry.customerId = 'customer-1'
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      { Item: storedEntry },
      {},
    ], { customerTableName: 'CustomersTable' })

    try {
      await harness.client.associateCustomer(
        'workspace-1',
        entry.teamId,
        entry.id,
        { id: 'member@example.com' },
        {
          expectedRevision: entry.revision,
          contactId: 'contact-1',
          customerRequestId: 'request-1',
        },
      )

      const transactItems = harness.commands[1]?.input.TransactItems
      expect(transactItems).toEqual(expect.arrayContaining([
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            TableName: 'CustomersTable',
            Key: { workspaceId: 'workspace-1', recordKey: 'CONTACT#customer-1#contact-1' },
            ConditionExpression: 'attribute_exists(#contact) AND #contact.#customerId = :customerId AND #contact.#status = :activeStatus',
            ExpressionAttributeNames: {
              '#contact': 'contact',
              '#customerId': 'customerId',
              '#status': 'status',
            },
          }),
        }),
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            TableName: 'CustomersTable',
            Key: { workspaceId: 'workspace-1', recordKey: 'CUSTOMER#customer-1' },
            ConditionExpression: 'attribute_exists(#customer) AND #customer.#id = :customerId',
          }),
        }),
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            TableName: 'CustomersTable',
            Key: { workspaceId: 'workspace-1', recordKey: 'REQUEST#customer-1#request-1' },
            ConditionExpression: 'attribute_exists(#request) AND #request.#customerId = :customerId AND #request.#triageEntryId = :entryId',
            ExpressionAttributeNames: {
              '#request': 'request',
              '#customerId': 'customerId',
              '#triageEntryId': 'triageEntryId',
            },
          }),
        }),
      ]))
    } finally {
      harness.restore()
    }
  })

  test('allows source-owned Contact and Request rows during a Customer merge repoint', async () => {
    const entry = createEntry()
    entry.customerId = 'customer-source'
    entry.contactId = 'contact-1'
    entry.customerRequestId = 'request-1'
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      { Item: storedEntry },
      {},
    ], { customerTableName: 'CustomersTable' })

    try {
      await harness.client.associateCustomer(
        'workspace-1',
        entry.teamId,
        entry.id,
        { id: 'member@example.com' },
        {
          expectedRevision: entry.revision,
          customerId: 'customer-target',
          contactId: entry.contactId,
          customerRequestId: entry.customerRequestId,
        },
        undefined,
        {
          kind: 'merge',
          sourceCustomerId: 'customer-source',
          targetCustomerId: 'customer-target',
        },
      )

      const transactItems = harness.commands[1]?.input.TransactItems
      expect(transactItems).toEqual(expect.arrayContaining([
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            Key: { workspaceId: 'workspace-1', recordKey: 'CUSTOMER#customer-target' },
            ConditionExpression: 'attribute_exists(#customer) AND #customer.#id = :customerId',
            ExpressionAttributeValues: { ':customerId': 'customer-target' },
          }),
        }),
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            Key: { workspaceId: 'workspace-1', recordKey: 'CUSTOMER#customer-source' },
            ConditionExpression: 'attribute_exists(#customer) AND #customer.#id = :customerId',
            ExpressionAttributeValues: { ':customerId': 'customer-source' },
          }),
        }),
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            Key: { workspaceId: 'workspace-1', recordKey: 'CONTACT#customer-source#contact-1' },
            ConditionExpression: 'attribute_exists(#contact) AND (#contact.#customerId = :customerId OR #contact.#customerId = :sourceCustomerId)',
            ExpressionAttributeValues: {
              ':customerId': 'customer-source',
              ':sourceCustomerId': 'customer-source',
            },
          }),
        }),
        expect.objectContaining({
          ConditionCheck: expect.objectContaining({
            Key: { workspaceId: 'workspace-1', recordKey: 'REQUEST#customer-source#request-1' },
            ConditionExpression: 'attribute_exists(#request) AND (#request.#customerId = :customerId OR #request.#customerId = :sourceCustomerId) AND #request.#triageEntryId = :entryId',
            ExpressionAttributeValues: {
              ':customerId': 'customer-source',
              ':sourceCustomerId': 'customer-source',
              ':entryId': 'triage-1',
            },
          }),
        }),
      ]))
    } finally {
      harness.restore()
    }
  })

  test('does not require an active Contact while clearing a Customer deletion association', async () => {
    const entry = createEntry()
    entry.customerId = 'customer-1'
    entry.contactId = 'contact-1'
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      { Item: storedEntry },
      {},
    ], { customerTableName: 'CustomersTable' })

    try {
      await harness.client.associateCustomer(
        'workspace-1',
        entry.teamId,
        entry.id,
        { id: 'member@example.com' },
        {
          expectedRevision: entry.revision,
          customerId: null,
          contactId: null,
          customerRequestId: null,
        },
        undefined,
        { kind: 'deletion', customerId: 'customer-1' },
      )

      const transaction = harness.commands.find((command) => command.name === 'TransactWriteCommand')
      const transactionItems = isUnknownArray(transaction?.input.TransactItems)
        ? transaction.input.TransactItems
        : []
      const contactCheck = transactionItems.find((item) => {
        if (!isRecord(item) || !isRecord(item.ConditionCheck) || !isRecord(item.ConditionCheck.Key)) return false
        return item.ConditionCheck.Key.recordKey === 'CONTACT#customer-1#contact-1'
      })
      if (!isRecord(contactCheck) || !isRecord(contactCheck.ConditionCheck)) {
        throw new TypeError('Expected a Contact condition check.')
      }
      expect(contactCheck.ConditionCheck).toMatchObject({
        ConditionExpression: 'attribute_exists(#contact) AND #contact.#customerId = :customerId',
        ExpressionAttributeNames: {
          '#contact': 'contact',
          '#customerId': 'customerId',
        },
      })
      expect(contactCheck.ConditionCheck).not.toHaveProperty('ExpressionAttributeValues.:activeStatus')
    } finally {
      harness.restore()
    }
  })

  test('maps a caller authorization cancellation separately from a Triage revision conflict', async () => {
    const entry = createEntry()
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const authorizationGuard = {
      ConditionCheck: {
        TableName: 'WorkspaceAccessTable',
        Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#member@example.com' },
        ConditionExpression: '#status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':active': 'active' },
      },
    }
    const failure = Object.assign(new Error('Authorization changed.'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [
        { Code: 'ConditionalCheckFailed' },
        { Code: 'None' },
        { Code: 'None' },
        { Code: 'None' },
      ],
    })
    const harness = createHarness([{ Item: storedEntry }, failure], { customerTableName: 'CustomersTable' })

    try {
      await expect(harness.client.associateCustomer(
        'workspace-1',
        entry.teamId,
        entry.id,
        { id: 'member@example.com' },
        { expectedRevision: entry.revision, customerId: 'customer-1' },
        [authorizationGuard],
      )).rejects.toMatchObject({ code: 'TriageAuthorizationChanged', status: 409 })
    } finally {
      harness.restore()
    }
  })

  test('maps a Customer graph cancellation separately from a Triage revision conflict', async () => {
    const entry = createEntry()
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const failure = Object.assign(new Error('Customer row changed.'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [
        { Code: 'ConditionalCheckFailed' },
        { Code: 'None' },
        { Code: 'None' },
      ],
    })
    const harness = createHarness([{ Item: storedEntry }, failure], { customerTableName: 'CustomersTable' })

    try {
      await expect(harness.client.associateCustomer(
        'workspace-1',
        entry.teamId,
        entry.id,
        { id: 'member@example.com' },
        { expectedRevision: entry.revision, customerId: 'customer-1' },
      )).rejects.toMatchObject({ code: 'TriageCustomerAssociationConflict', status: 409 })
    } finally {
      harness.restore()
    }
  })

  test('maps a Customer operation cancellation separately from a Triage revision conflict', async () => {
    const entry = createEntry()
    entry.customerId = 'customer-1'
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const failure = Object.assign(new Error('Customer deletion changed.'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [
        { Code: 'None' },
        { Code: 'ConditionalCheckFailed' },
        { Code: 'None' },
        { Code: 'None' },
      ],
    })
    const harness = createHarness([{ Item: storedEntry }, failure], { customerTableName: 'CustomersTable' })

    try {
      await expect(harness.client.associateCustomer(
        'workspace-1',
        entry.teamId,
        entry.id,
        { id: 'member@example.com' },
        { expectedRevision: entry.revision, customerId: null },
        undefined,
        { kind: 'deletion', customerId: 'customer-1' },
      )).rejects.toMatchObject({ code: 'TriageCustomerOperationConflict', status: 409 })
    } finally {
      harness.restore()
    }
  })
})

/** Narrows unknown values to plain object records for command assertions. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Narrows unknown values to read-only arrays without introducing an unsafe cast. */
function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

describe('DynamoDbTriageClient configuration receipts', () => {
  test('commits and replays an initial revision-zero replacement', async () => {
    const input = createConfigurationInput(0)
    const fingerprint = createTriageInputFingerprint({
      workspaceId: 'workspace-1',
      teamId: 'support',
      input,
    })
    const next = createConfigurationSnapshot(1)
    const receiptItem = {
      entryType: 'triage-configuration-receipt',
      workspaceId: 'workspace-1',
      teamId: 'support',
      inputFingerprint: fingerprint,
      configuration: next,
      expiresAt: 1_800_000_000,
    }
    const harness = createHarness([
      {},
      {},
      {},
      { Item: receiptItem },
    ])

    try {
      const idempotency = { key: 'settings-initial', fingerprint }
      const created = await harness.client.updateConfiguration(
        'workspace-1',
        'support',
        { id: 'manager@example.com' },
        input,
        idempotency,
      )
      const replayed = await harness.client.updateConfiguration(
        'workspace-1',
        'support',
        { id: 'manager@example.com' },
        input,
        idempotency,
      )

      expect(created).toEqual(next)
      expect(replayed).toEqual(next)
      expect(harness.commands.map(({ name }) => name)).toEqual([
        'GetCommand',
        'GetCommand',
        'TransactWriteCommand',
        'GetCommand',
      ])
      expect(harness.commands[2]?.input.TransactItems).toEqual([
        expect.objectContaining({
          Update: expect.objectContaining({
            UpdateExpression: expect.stringContaining('#configuration = :configuration'),
            ConditionExpression:
              'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
            ExpressionAttributeValues: expect.objectContaining({
              ':configuration': next,
              ':rotationCursors': {},
            }),
          }),
        }),
        expect.objectContaining({
          Put: expect.objectContaining({
            Item: expect.objectContaining({
              entryType: 'triage-configuration-receipt',
              inputFingerprint: fingerprint,
              configuration: next,
              expiresAt: expect.any(Number),
            }),
            ConditionExpression:
              'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
          }),
        }),
      ])
    } finally {
      harness.restore()
    }
  })

  test('joins caller and live settings reference guards to the configuration transaction', async () => {
    const input = createConfigurationInput(0)
    const fingerprint = createTriageInputFingerprint({
      workspaceId: 'workspace-1',
      teamId: 'support',
      input,
    })
    const referenceGuard = {
      ConditionCheck: {
        TableName: 'DirectoryTable',
        Key: { directoryId: 'workspace-1', entryKey: 'team#support' },
        ConditionExpression: '#status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':active': 'active' },
      },
    }
    const authorizationGuard = {
      ConditionCheck: {
        TableName: 'WorkspaceAccessTable',
        Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#manager@example.com' },
        ConditionExpression: '#role = :manager',
      },
    }
    const harness = createHarness([{}, {}, {}], {
      validateConfigurationReferences: (async () => ({
        transactItems: [referenceGuard],
      })) satisfies TriageConfigurationReferenceValidator,
    })

    try {
      await harness.client.updateConfiguration(
        'workspace-1',
        'support',
        { id: 'manager@example.com' },
        input,
        { key: 'settings-guarded', fingerprint },
        [authorizationGuard],
      )
      const transactItems = harness.commands[2]?.input.TransactItems
      expect(Array.isArray(transactItems) ? transactItems.slice(0, 2) : undefined).toEqual([
        authorizationGuard,
        referenceGuard,
      ])
    } finally {
      harness.restore()
    }
  })

  test('replays the exact snapshot of an existing-revision replacement', async () => {
    const input = createConfigurationInput(7, 60)
    const current = createConfigurationSnapshot(7, 30)
    current.updatedAt = '2026-08-08T00:00:00.000Z'
    const next = createConfigurationSnapshot(8, 60)
    const fingerprint = createTriageInputFingerprint({
      workspaceId: 'workspace-1',
      teamId: 'support',
      input,
    })
    const receiptItem = {
      entryType: 'triage-configuration-receipt',
      workspaceId: 'workspace-1',
      teamId: 'support',
      inputFingerprint: fingerprint,
      configuration: next,
      expiresAt: 1_800_000_000,
    }
    const harness = createHarness([
      {},
      {
        Item: {
          entryType: 'triage-configuration',
          configuration: current,
          revision: current.revision,
        },
      },
      {},
      { Item: receiptItem },
    ])

    try {
      const idempotency = { key: 'settings-existing', fingerprint }
      const updated = await harness.client.updateConfiguration(
        'workspace-1',
        'support',
        { id: 'manager@example.com' },
        input,
        idempotency,
      )
      const replayed = await harness.client.updateConfiguration(
        'workspace-1',
        'support',
        { id: 'manager@example.com' },
        input,
        idempotency,
      )

      expect(updated).toEqual(next)
      expect(replayed).toEqual(next)
      expect(harness.commands[2]?.input.TransactItems).toEqual([
        expect.objectContaining({
          Update: expect.objectContaining({
            UpdateExpression: expect.not.stringContaining('#rotationCursors = :rotationCursors'),
            ConditionExpression: 'revision = :expectedRevision',
            ExpressionAttributeValues: expect.objectContaining({
              ':configuration': next,
              ':revision': 8,
              ':expectedRevision': 7,
            }),
          }),
        }),
        expect.objectContaining({
          Put: expect.objectContaining({
            Item: expect.objectContaining({
              entryType: 'triage-configuration-receipt',
              configuration: next,
            }),
          }),
        }),
      ])
    } finally {
      harness.restore()
    }
  })

  test('fences rotation cursor changes while replacing rotation settings', async () => {
    const current = createManualRotationConfiguration(4, 1)
    const input = createConfigurationInput(4)
    input.rotations = [{
      ...current.rotations[0]!,
      name: 'Renamed support rotation',
      nextIndex: 0,
    }]
    const fingerprint = createTriageInputFingerprint({
      workspaceId: 'workspace-1',
      teamId: 'support',
      input,
    })
    const harness = createHarness([
      {},
      {
        Item: {
          entryType: 'triage-configuration',
          configuration: current,
          revision: current.revision,
          rotationCursors: { 'support-rotation': 1 },
        },
      },
      {},
    ])

    try {
      await harness.client.updateConfiguration(
        'workspace-1',
        'support',
        { id: 'manager@example.com' },
        input,
        { key: 'settings-rotation-change', fingerprint },
      )

      expect(harness.commands[2]?.input.TransactItems).toEqual([
        expect.objectContaining({
          Update: expect.objectContaining({
            ConditionExpression:
              'revision = :expectedRevision AND ' +
              '(attribute_not_exists(#rotationCursors) OR ' +
              '#rotationCursors = :expectedRotationCursors)',
            ExpressionAttributeNames: expect.objectContaining({
              '#rotationCursors': 'rotationCursors',
            }),
            ExpressionAttributeValues: expect.objectContaining({
              ':expectedRevision': 4,
              ':expectedRotationCursors': { 'support-rotation': 1 },
              ':rotationCursors': { 'support-rotation': 0 },
            }),
          }),
        }),
        expect.anything(),
      ])
    } finally {
      harness.restore()
    }
  })

  test('rejects one settings key reused with different input', async () => {
    const originalInput = createConfigurationInput(0, 30)
    const originalFingerprint = createTriageInputFingerprint({
      workspaceId: 'workspace-1',
      teamId: 'support',
      input: originalInput,
    })
    const harness = createHarness([{
      Item: {
        entryType: 'triage-configuration-receipt',
        workspaceId: 'workspace-1',
        teamId: 'support',
        inputFingerprint: originalFingerprint,
        configuration: createConfigurationSnapshot(1, 30),
        expiresAt: 1_800_000_000,
      },
    }])
    const changedInput = createConfigurationInput(0, 60)

    try {
      await expect(harness.client.updateConfiguration(
        'workspace-1',
        'support',
        { id: 'manager@example.com' },
        changedInput,
        {
          key: 'settings-reused',
          fingerprint: createTriageInputFingerprint({
            workspaceId: 'workspace-1',
            teamId: 'support',
            input: changedInput,
          }),
        },
      )).rejects.toMatchObject({ code: 'TriageIdempotencyConflict', status: 409 })
      expect(harness.calls()).toBe(1)
    } finally {
      harness.restore()
    }
  })

  test('rejects duplicate rotation and SLA policy IDs before settings persistence', async () => {
    const duplicateRotationInput: UpdateTriageConfigurationInput = {
      ...createConfigurationInput(0),
      rotations: [{
        id: 'rotation-1',
        name: 'Primary',
        memberUserIds: ['one@example.com'],
        nextIndex: 0,
      }, {
        id: 'rotation-1',
        name: 'Secondary',
        memberUserIds: ['two@example.com'],
        nextIndex: 0,
      }],
    }
    const duplicateSlaInput: UpdateTriageConfigurationInput = {
      ...createConfigurationInput(0),
      slaPolicies: [{
        id: 'sla-1',
        name: 'Form response',
        sourceKinds: ['form'],
        responseMinutes: 60,
      }, {
        id: 'sla-1',
        name: 'Email response',
        sourceKinds: ['email'],
        responseMinutes: 30,
      }],
    }
    const duplicateMemberInput: UpdateTriageConfigurationInput = {
      ...createConfigurationInput(0),
      rotations: [{
        id: 'rotation-members',
        name: 'Members',
        memberUserIds: ['One@example.com', 'one@example.com'],
        nextIndex: 0,
      }],
    }
    const harness = createHarness([])

    try {
      for (const [key, input] of [
        ['duplicate-rotation', duplicateRotationInput],
        ['duplicate-sla', duplicateSlaInput],
        ['duplicate-member', duplicateMemberInput],
      ] as const) {
        await expect(harness.client.updateConfiguration(
          'workspace-1',
          'support',
          { id: 'manager@example.com' },
          input,
          {
            key,
            fingerprint: createTriageInputFingerprint({ input }),
          },
        )).rejects.toMatchObject({ code: 'InvalidTriageConfiguration', status: 400 })
      }
      expect(harness.calls()).toBe(0)
    } finally {
      harness.restore()
    }
  })
})

describe('DynamoDbTriageClient queue indexes', () => {
  test('fails closed for malformed or cross-scope persisted Team settings', async () => {
    const malformed = createConfigurationSnapshot(4)
    malformed.rules = [{
      id: 'broken-rule',
      name: 'Broken rule',
      enabled: true,
      order: 0,
      sourceKinds: ['form'],
      keywords: [],
      teamId: 'support',
      owner: { type: 'rotation', rotationId: 'missing-rotation' },
    }]
    const crossScope = createConfigurationSnapshot(4)
    crossScope.workspaceId = 'workspace-other'
    const duplicateRotations = createConfigurationSnapshot(4)
    duplicateRotations.rotations = [{
      id: 'rotation-1',
      name: 'Primary',
      memberUserIds: ['one@example.com'],
      nextIndex: 0,
    }, {
      id: 'rotation-1',
      name: 'Secondary',
      memberUserIds: ['two@example.com'],
      nextIndex: 0,
    }]
    const duplicateSlaPolicies = createConfigurationSnapshot(4)
    duplicateSlaPolicies.slaPolicies = [{
      id: 'sla-1',
      name: 'Form response',
      sourceKinds: ['form'],
      responseMinutes: 60,
    }, {
      id: 'sla-1',
      name: 'Email response',
      sourceKinds: ['email'],
      responseMinutes: 30,
    }]

    for (const configuration of [
      malformed,
      crossScope,
      duplicateRotations,
      duplicateSlaPolicies,
    ]) {
      const harness = createHarness([{
        Item: {
          entryType: 'triage-configuration',
          configuration,
          revision: configuration.revision,
        },
      }])
      try {
        await expect(
          harness.client.getConfiguration('workspace-1', 'support'),
        ).rejects.toMatchObject({ code: 'InvalidTriageConfiguration', status: 500 })
      } finally {
        harness.restore()
      }
    }
  })

  test('rejects a bulk operation disabled by the current Team configuration', async () => {
    const configuration = createConfigurationSnapshot(4)
    configuration.allowedBulkActions = []
    const harness = createHarness([{
      Item: {
        entryType: 'triage-configuration',
        configuration,
        revision: configuration.revision,
      },
    }])

    try {
      await expect(harness.client.applyBulkAction(
        'workspace-1',
        'support',
        { id: 'member@example.com' },
        {
          targets: [{ entryId: 'triage-1', expectedRevision: 1 }],
          operation: { action: 'decline', reason: 'Out of scope.' },
        },
        'bulk-disabled',
        createTestAuditContext,
      )).rejects.toMatchObject({ code: 'TriageBulkActionDisabled', status: 409 })
      expect(harness.calls()).toBe(1)
    } finally {
      harness.restore()
    }
  })

  test('re-reads an ambiguous bulk target receipt before returning a failed result', async () => {
    const entry = createEntry()
    entry.state = 'pending'
    entry.revision = 1
    entry.capabilities = createTriageCapabilities(entry)
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored triage entry fixture.')
    const responseLoss = new Error('The transaction response was lost.')
    const configuration = createConfigurationSnapshot(4)
    const harness = createHarness([
      { Item: { entryType: 'triage-configuration', configuration, revision: configuration.revision } },
      {},
      { Item: storedEntry },
      responseLoss,
      {},
    ])

    try {
      await expect(harness.client.applyBulkAction(
        'workspace-1',
        'support',
        { id: 'member@example.com' },
        {
          targets: [{ entryId: entry.id, expectedRevision: entry.revision }],
          operation: { action: 'decline', reason: 'No longer actionable.' },
        },
        'bulk-response-loss',
        createTestAuditContext,
      )).rejects.toMatchObject({
        code: 'TriageBulkActionResultUnavailable',
        status: 503,
      })
      expect(harness.commands.map(({ name }) => name)).toEqual([
        'GetCommand',
        'GetCommand',
        'GetCommand',
        'TransactWriteCommand',
        'GetCommand',
      ])
    } finally {
      harness.restore()
    }
  })

  test('preflights every bulk audit context before reading or mutating a target', async () => {
    const configuration = createConfigurationSnapshot(4)
    const harness = createHarness([{
      Item: {
        entryType: 'triage-configuration',
        configuration,
        revision: configuration.revision,
      },
    }])
    let auditContextCount = 0

    /** Creates one valid context before rejecting the second target context. */
    function createPartiallyInvalidAuditContext(
      entryId: string,
      idempotency: TriageIdempotency,
    ) {
      auditContextCount += 1
      if (auditContextCount === 2) {
        throw new TriageError(
          400,
          'InvalidTriageInput',
          'The bulk audit context is invalid.',
        )
      }
      return createTestAuditContext(entryId, idempotency)
    }

    try {
      await expect(harness.client.applyBulkAction(
        'workspace-1',
        'support',
        { id: 'member@example.com' },
        {
          targets: [
            { entryId: 'triage-1', expectedRevision: 1 },
            { entryId: 'triage-2', expectedRevision: 1 },
          ],
          operation: { action: 'assign', ownerUserId: null },
        },
        'bulk-audit-preflight',
        createPartiallyInvalidAuditContext,
      )).rejects.toMatchObject({ code: 'InvalidTriageInput', status: 400 })
      expect(auditContextCount).toBe(2)
      expect(harness.calls()).toBe(1)
    } finally {
      harness.restore()
    }
  })

  test('queries the local-compatible Team index and strongly reads canonical entry rows', async () => {
    const entry = createEntry()
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      {},
      { Items: [{ scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-1' }] },
      { Item: storedEntry },
    ])

    try {
      const page = await harness.client.listEntries('workspace-1', 'support', { limit: 10 })

      expect(page.entries).toHaveLength(1)
      expect(page.allowedBulkActions).toEqual(['assign', 'decline', 'snooze'])
      expect(page.entries[0]).toMatchObject({ id: 'triage-1', teamId: 'support' })
      expect(harness.commands).toEqual([
        expect.objectContaining({
          name: 'GetCommand',
          input: expect.objectContaining({
            ConsistentRead: true,
            Key: {
              scopeKey: 'WORKSPACE#workspace-1',
              recordKey: 'TRIAGE_CONFIG#TEAM#support',
            },
          }),
        }),
        expect.objectContaining({
          name: 'QueryCommand',
          input: expect.objectContaining({
            IndexName: 'triage-team-queue-index',
            KeyConditionExpression: 'triageTeamKey = :partitionKey',
            ExpressionAttributeValues: {
              ':partitionKey': 'WORKSPACE#workspace-1#TEAM#support',
            },
            ScanIndexForward: true,
          }),
        }),
        expect.objectContaining({
          name: 'GetCommand',
          input: expect.objectContaining({
            ConsistentRead: true,
            Key: { scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-1' },
          }),
        }),
      ])
    } finally {
      harness.restore()
    }
  })

  test('refreshes canonical Work Item Type snapshots before applying queue filters', async () => {
    const entry = createEntry()
    entry.canonicalWorkItem = {
      teamId: 'support',
      workItemId: 'work-item-1',
      projectId: 'project-old',
      workItemTypeId: 'legacy',
    }
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      {},
      { Items: [{ scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-1' }] },
      { Item: storedEntry },
    ], {
      readCanonicalWorkItem: async () => ({ workItemTypeId: 'incident' }),
    })

    try {
      const page = await harness.client.listEntries('workspace-1', 'support', {
        limit: 10,
        workItemTypeId: 'incident',
      })

      expect(page.entries).toHaveLength(1)
      expect(page.entries[0]?.canonicalWorkItem).toMatchObject({
        workItemTypeId: 'incident',
      })
      expect(page.entries[0]?.canonicalWorkItem).not.toHaveProperty('projectId')
    } finally {
      harness.restore()
    }
  })

  test('applies search and SLA filters before returning each paginated queue page', async () => {
    const matchingEntry = createEntry()
    matchingEntry.id = 'triage-search-match'
    matchingEntry.source.sourceId = 'message-search-match'
    matchingEntry.sourcePreview.title = 'Billing escalation'
    matchingEntry.state = 'pending'
    matchingEntry.sla = {
      policyId: 'support-sla',
      dueAt: '2026-08-09T01:00:00.000Z',
    }
    const nonMatchingEntry = createEntry()
    nonMatchingEntry.id = 'triage-search-other'
    nonMatchingEntry.source.sourceId = 'message-search-other'
    nonMatchingEntry.sourcePreview.title = 'General question'
    nonMatchingEntry.state = 'pending'
    nonMatchingEntry.sla = {
      policyId: 'support-sla',
      dueAt: '2026-08-09T12:00:00.000Z',
    }
    const matchingRow = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry: matchingEntry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: matchingEntry.source.sourceId }),
    })[0]?.Put?.Item
    const nonMatchingRow = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry: nonMatchingEntry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: nonMatchingEntry.source.sourceId }),
    })[0]?.Put?.Item
    if (!matchingRow || !nonMatchingRow) throw new TypeError('Expected stored entry fixtures.')
    const harness = createHarness([
      {},
      {
        Items: [
          { scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-search-other' },
          { scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-search-match' },
        ],
      },
      { Item: nonMatchingRow },
      { Item: matchingRow },
    ])

    try {
      const page = await harness.client.listEntries('workspace-1', 'support', {
        limit: 10,
        query: 'billing',
        sla: 'due-soon',
      })

      expect(page.entries.map(({ id }) => id)).toEqual(['triage-search-match'])
    } finally {
      harness.restore()
    }
  })

  test('scopes routing metadata search to the caller-visible Project set', async () => {
    const entry = createEntry()
    entry.permission = {
      visibility: 'full',
      canReply: true,
      guestVisible: false,
      checkedAt: NOW,
    }
    entry.routing = {
      reason: 'Visible route.',
      candidates: [
        { teamId: 'support', projectId: 'hidden-project', reason: 'Confidential route.', permitted: true },
        { teamId: 'support', projectId: 'visible-project', reason: 'Visible route.', permitted: true },
      ],
    }
    entry.capabilities = createTriageCapabilities(entry)
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      {},
      { Items: [{ scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-1' }] },
      { Item: storedEntry },
    ])

    try {
      const page = await harness.client.listEntries('workspace-1', 'support', {
        limit: 10,
        query: 'confidential',
        visibleProjectIds: ['visible-project'],
      })

      expect(page.entries).toEqual([])
    } finally {
      harness.restore()
    }
  })

  test('fills a restricted Project queue page before returning visible entries', async () => {
    const hiddenEntry = createEntry()
    hiddenEntry.id = 'triage-hidden-project'
    hiddenEntry.source.sourceId = 'message-hidden-project'
    hiddenEntry.projectId = 'hidden-project'
    const visibleEntry = createEntry()
    visibleEntry.id = 'triage-visible-project'
    visibleEntry.source.sourceId = 'message-visible-project'
    visibleEntry.projectId = 'visible-project'
    const hiddenRow = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry: hiddenEntry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: hiddenEntry.source.sourceId }),
    })[0]?.Put?.Item
    const visibleRow = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry: visibleEntry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: visibleEntry.source.sourceId }),
    })[0]?.Put?.Item
    if (!hiddenRow || !visibleRow) throw new TypeError('Expected stored Project-scoped entries.')
    const harness = createHarness([
      {},
      {
        Items: [
          { scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-hidden-project' },
          { scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-visible-project' },
        ],
      },
      { Item: hiddenRow },
      { Item: visibleRow },
    ])

    try {
      const page = await harness.client.listEntries('workspace-1', 'support', {
        limit: 1,
        visibleProjectIds: ['visible-project'],
      })

      expect(page.entries.map(({ id }) => id)).toEqual(['triage-visible-project'])
    } finally {
      harness.restore()
    }
  })

  test('orders queue keys by promised deadline, then undated open entries, then recent decisions', () => {
    /**
     * Builds an entry that still waits for a decision.
     *
     * @param id - Entry ID.
     * @param state - Undecided state of the entry.
     * @param dueAt - Promised deadline; omitted for an entry without SLA.
     * @param receivedAt - When the request arrived.
     * @returns The entry to derive a queue key from.
     */
    const open = (id: string, state: TriageEntry['state'], dueAt?: string, receivedAt = NOW) => {
      const entry = { ...createEntry(), id, state, receivedAt }
      if (dueAt) {
        entry.sla = { policyId: 'policy-1', dueAt }
      } else {
        delete entry.sla
      }
      return entry
    }
    /**
     * Builds a declined entry whose order depends on its latest activity.
     *
     * @param id - Entry ID.
     * @param lastActivityAt - Time of the latest activity.
     * @returns The entry to derive a queue key from.
     */
    const decided = (id: string, lastActivityAt: string) => ({
      ...createEntry(),
      id,
      lastActivityAt,
      state: 'declined' as const,
    })
    const entries = [
      decided('declined-old', '2026-08-01T00:00:00.000Z'),
      open('undated-new', 'pending', undefined, '2026-08-09T00:00:00.000Z'),
      open('due-later', 'needs-information', '2026-08-20T00:00:00.000Z'),
      decided('declined-new', '2026-08-08T00:00:00.000Z'),
      open('undated-old', 'pending', undefined, '2026-08-02T00:00:00.000Z'),
      open('due-soon', 'pending', '2026-08-10T00:00:00.000Z'),
    ]

    const ordered = [...entries]
      .sort((left, right) => createTriageQueueKey(left).localeCompare(createTriageQueueKey(right)))
      .map(({ id }) => id)

    expect(ordered).toEqual([
      'due-soon',
      'due-later',
      'undated-old',
      'undated-new',
      'declined-new',
      'declined-old',
    ])

    const wideRange = [
      decided('a-1960', '1960-01-01T00:00:00.000Z'),
      decided('z-1950', '1950-01-01T00:00:00.000Z'),
      decided('a-2300', '2300-01-01T00:00:00.000Z'),
      decided('z-2301', '2301-01-01T00:00:00.000Z'),
      decided('recent', '2026-08-08T00:00:00.000Z'),
    ]
    const keys = wideRange.map(createTriageQueueKey)
    expect(keys.every((key) => /^2#\d{17}#/.test(key))).toBe(true)
    expect([...wideRange]
      .sort((left, right) => createTriageQueueKey(left).localeCompare(createTriageQueueKey(right)))
      .map(({ id }) => id)).toEqual(['z-2301', 'a-2300', 'recent', 'a-1960', 'z-1950'])

    const expandedYears = [
      open('due-10000', 'pending', '+010000-01-01T00:00:00.000Z'),
      open('due-9999', 'pending', '9999-12-31T00:00:00.000Z'),
      open('due-1960', 'pending', '1960-01-01T00:00:00.000Z'),
      open('received-10000', 'pending', undefined, '+010000-01-01T00:00:00.000Z'),
      open('received-9999', 'pending', undefined, '9999-12-31T00:00:00.000Z'),
    ]
    expect(expandedYears.map(createTriageQueueKey).every((key) => /^[01]#\d{17}#/.test(key))).toBe(true)
    expect([...expandedYears]
      .sort((left, right) => createTriageQueueKey(left).localeCompare(createTriageQueueKey(right)))
      .map(({ id }) => id)).toEqual([
      'due-1960',
      'due-9999',
      'due-10000',
      'received-9999',
      'received-10000',
    ])
  })

  test('continues owner queue cursors and rejects cursor scope changes before reading DynamoDB', async () => {
    const entry = createEntry()
    entry.ownerUserId = 'owner@example.com'
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const continuationKey = {
      scopeKey: 'WORKSPACE#workspace-1',
      recordKey: 'TRIAGE#triage-1',
      triageOwnerKey: 'WORKSPACE#workspace-1#TEAM#support#OWNER#owner@example.com',
      triageQueueKey: `${NOW}#triage-1`,
    }
    const issuingHarness = createHarness([
      {},
      {
        Items: [{ scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-1' }],
        LastEvaluatedKey: continuationKey,
      },
      { Item: storedEntry },
    ])

    let cursor: string
    try {
      const page = await issuingHarness.client.listEntries('workspace-1', 'support', {
        ownerUserId: 'owner@example.com',
        limit: 1,
      })
      expect(page.entries.map(({ id }) => id)).toEqual(['triage-1'])
      if (!page.nextCursor) throw new TypeError('Expected an owner queue cursor.')
      cursor = page.nextCursor
      expect(issuingHarness.commands[1]).toEqual(expect.objectContaining({
        name: 'QueryCommand',
        input: expect.objectContaining({
          IndexName: 'triage-owner-queue-index',
          KeyConditionExpression: 'triageOwnerKey = :partitionKey',
          ExpressionAttributeValues: {
            ':partitionKey': 'WORKSPACE#workspace-1#TEAM#support#OWNER#owner@example.com',
          },
        }),
      }))
    } finally {
      issuingHarness.restore()
    }

    const harness = createHarness([{}, { Items: [] }])
    try {
      await expect(harness.client.listEntries('workspace-1', 'support', {
        ownerUserId: 'owner@example.com',
        cursor,
        limit: 1,
      })).resolves.toMatchObject({ entries: [] })
      expect(harness.commands[1]).toEqual(expect.objectContaining({
        name: 'QueryCommand',
        input: expect.objectContaining({
          IndexName: 'triage-owner-queue-index',
          ExclusiveStartKey: continuationKey,
        }),
      }))

      await expect(harness.client.listEntries('workspace-1', 'billing', {
        ownerUserId: 'owner@example.com',
        cursor,
      })).rejects.toMatchObject({ code: 'InvalidTriageCursor', status: 400 })
      await expect(harness.client.listEntries('workspace-1', 'support', {
        ownerUserId: 'another-owner@example.com',
        cursor,
      })).rejects.toMatchObject({ code: 'InvalidTriageCursor', status: 400 })
      await expect(harness.client.listEntries('workspace-1', 'support', {
        cursor,
      })).rejects.toMatchObject({ code: 'InvalidTriageCursor', status: 400 })

      const cursorParts = cursor.split('.')
      if (cursorParts.length !== 4) throw new TypeError('Expected an encrypted cursor.')
      const tamperedPayload = Buffer.from(JSON.stringify({
        scope: 'tampered-scope',
        index: 'triage-owner-queue-index',
        key: continuationKey,
      })).toString('base64url')
      await expect(harness.client.listEntries('workspace-1', 'support', {
        ownerUserId: 'owner@example.com',
        cursor: `${cursorParts[0]}.${cursorParts[1]}.${tamperedPayload}.${cursorParts[3]}`,
      })).rejects.toMatchObject({ code: 'InvalidTriageCursor', status: 400 })
      expect(harness.calls()).toBe(2)
    } finally {
      harness.restore()
    }
  })

  test('fails closed when a queue row exists with an invalid entry payload', async () => {
    const harness = createHarness([
      {},
      { Items: [{ scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-1' }] },
      { Item: { entryType: 'triage-entry', entry: {} } },
    ])

    try {
      await expect(
        harness.client.listEntries('workspace-1', 'support', { limit: 10 }),
      ).rejects.toMatchObject({ code: 'InvalidTriageEntry', status: 500 })
      expect(harness.calls()).toBe(3)
    } finally {
      harness.restore()
    }
  })

  test('fails closed when a queue row embeds an entry for another physical key', async () => {
    const entry = createEntry()
    entry.id = 'triage-other'
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: entry.source.sourceId }),
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored entry fixture.')
    const harness = createHarness([
      {},
      { Items: [{ scopeKey: 'WORKSPACE#workspace-1', recordKey: 'TRIAGE#triage-1' }] },
      { Item: storedEntry },
    ])

    try {
      await expect(
        harness.client.listEntries('workspace-1', 'support', { limit: 10 }),
      ).rejects.toMatchObject({ code: 'InvalidTriageEntry', status: 500 })
      expect(harness.calls()).toBe(3)
    } finally {
      harness.restore()
    }
  })
})

describe('DynamoDbTriageClient source admission', () => {
  test('strongly reads configuration and reserves the rotation cursor as a transaction item', async () => {
    const entry = createEntry()
    entry.state = 'pending'
    entry.source = {
      kind: 'form',
      sourceId: 'submission-1',
      formId: 'form-1',
      submissionId: 'submission-1',
    }
    entry.ownerUserId = 'legacy-form-owner@example.com'
    entry.capabilities = createTriageCapabilities(entry)
    const harness = createHarness([{
      Item: {
        entryType: 'triage-configuration',
        revision: 4,
        configuration: {
          schemaVersion: TRIAGE_CONFIGURATION_SCHEMA_VERSION,
          workspaceId: 'workspace-1',
          teamId: 'support',
          rules: [{
            id: 'form-support',
            name: 'Form support',
            enabled: true,
            order: 1,
            sourceKinds: ['form'],
            keywords: [],
            teamId: 'support',
            owner: { type: 'rotation', rotationId: 'support-rotation' },
          }],
          rotations: [{
            id: 'support-rotation',
            name: 'Support rotation',
            memberUserIds: ['one@example.com', 'two@example.com'],
            nextIndex: 0,
          }],
          slaPolicies: [],
          allowedBulkActions: ['assign', 'decline', 'snooze'],
          retentionDays: 30,
          revision: 4,
          updatedAt: '2026-08-08T00:00:00.000Z',
        },
      },
    }])

    try {
      const contribution = await harness.client.prepareEntryAdmission(entry)

      expect(contribution.entry.ownerUserId).toBe('one@example.com')
      expect(contribution.retryableConflictItemIndexes).toEqual([0])
      expect(contribution.transactItems).toEqual([expect.objectContaining({
        Update: expect.objectContaining({
          TableName: 'RequestIntakeTable',
          ConditionExpression:
            '#revision = :expectedRevision AND ' +
            '(attribute_not_exists(#rotationCursors) OR ' +
            '#rotationCursors = :expectedRotationCursors)',
          ExpressionAttributeValues: {
            ':expectedRevision': 4,
            ':expectedRotationCursors': { 'support-rotation': 0 },
            ':nextRotationCursors': { 'support-rotation': 1 },
          },
          UpdateExpression: 'SET #rotationCursors = :nextRotationCursors',
        }),
      })])
      expect(harness.commands[0]).toEqual(expect.objectContaining({
        name: 'GetCommand',
        input: expect.objectContaining({
          ConsistentRead: true,
          Key: {
            scopeKey: 'WORKSPACE#workspace-1',
            recordKey: 'TRIAGE_CONFIG#TEAM#support',
          },
        }),
      }))
    } finally {
      harness.restore()
    }
  })

  test('guards a fixed-owner configuration revision and validates the final references', async () => {
    const configuration: TriageConfiguration = {
      ...createManualRotationConfiguration(4, 0),
      rules: [{
        id: 'form-support',
        name: 'Form support',
        enabled: true,
        order: 1,
        sourceKinds: ['form'],
        keywords: [],
        teamId: 'support',
        projectId: 'configured-project',
        owner: { type: 'fixed', ownerUserId: 'fixed@example.com' },
      }],
      rotations: [],
      slaPolicies: [],
    }
    const validated: Array<{ entry: TriageEntry; configuration: TriageConfiguration }> = []
    const harness = createHarness([{
      Item: {
        entryType: 'triage-configuration',
        configuration,
        revision: configuration.revision,
      },
    }], {
      validateAdmission: async (entry, currentConfiguration) => {
        validated.push({ entry, configuration: currentConfiguration })
        return {
          transactItems: [{
            ConditionCheck: {
              TableName: 'WorkspaceAccessTable',
              Key: {
                workspaceId: entry.workspaceId,
                recordKey: `MEMBER#${entry.ownerUserId}`,
              },
              ConditionExpression: '#status = :active AND #version = :version',
            },
          }],
        }
      },
    })
    const entry = createEntry()
    entry.state = 'pending'
    entry.source = {
      kind: 'form',
      sourceId: 'submission-fixed',
      formId: 'form-1',
      submissionId: 'submission-fixed',
    }
    entry.capabilities = createTriageCapabilities(entry)

    try {
      const contribution = await harness.client.prepareEntryAdmission(entry)

      expect(contribution.entry).toMatchObject({
        projectId: 'configured-project',
        ownerUserId: 'fixed@example.com',
      })
      expect(contribution.retryableConflictItemIndexes).toEqual([0, 1])
      expect(contribution.transactItems).toEqual([{
        ConditionCheck: {
          TableName: 'RequestIntakeTable',
          Key: {
            scopeKey: 'WORKSPACE#workspace-1',
            recordKey: 'TRIAGE_CONFIG#TEAM#support',
          },
          ConditionExpression: '#configuration.#revision = :expectedRevision',
          ExpressionAttributeNames: {
            '#configuration': 'configuration',
            '#revision': 'revision',
          },
          ExpressionAttributeValues: { ':expectedRevision': 4 },
        },
      }, {
        ConditionCheck: {
          TableName: 'WorkspaceAccessTable',
          Key: {
            workspaceId: 'workspace-1',
            recordKey: 'MEMBER#fixed@example.com',
          },
          ConditionExpression: '#status = :active AND #version = :version',
        },
      }])
      expect(validated).toHaveLength(1)
      expect(validated[0]).toMatchObject({
        entry: { ownerUserId: 'fixed@example.com' },
        configuration: { revision: 4 },
      })
    } finally {
      harness.restore()
    }
  })

  test('guards an unpersisted revision-zero default with row non-existence', async () => {
    const harness = createHarness([{}])
    const entry = createEntry()
    entry.state = 'pending'
    entry.source = {
      kind: 'form',
      sourceId: 'submission-default',
      formId: 'form-1',
      submissionId: 'submission-default',
    }
    entry.capabilities = createTriageCapabilities(entry)

    try {
      const contribution = await harness.client.prepareEntryAdmission(entry)

      expect(contribution.retryableConflictItemIndexes).toEqual([0])
      expect(contribution.transactItems).toEqual([{
        ConditionCheck: {
          TableName: 'RequestIntakeTable',
          Key: {
            scopeKey: 'WORKSPACE#workspace-1',
            recordKey: 'TRIAGE_CONFIG#TEAM#support',
          },
          ConditionExpression:
            'attribute_not_exists(scopeKey) AND attribute_not_exists(recordKey)',
        },
      }])
    } finally {
      harness.restore()
    }
  })

  test('re-evaluates a manual handoff after a rotation race and commits the current policy', async () => {
    const rotationRace = Object.assign(new Error('rotation cursor changed'), {
      name: 'TransactionCanceledException',
      CancellationReasons: Array.from({ length: 6 }, (_value, index) => ({
        Code: index === 5 ? 'ConditionalCheckFailed' : 'None',
      })),
    })
    const harness = createHarness([
      {},
      {
        Item: {
          entryType: 'triage-configuration',
          configuration: createManualRotationConfiguration(4, 0),
          revision: 4,
        },
      },
      rotationRace,
      {
        Item: {
          entryType: 'triage-configuration',
          configuration: createManualRotationConfiguration(5, 1),
          revision: 5,
        },
      },
      {},
    ])

    try {
      const fingerprint = createTriageInputFingerprint({ sourceId: 'handoff-1' })
      const receipt = await harness.client.createManualHandoff(
        'workspace-1',
        'support',
        { id: 'operator@example.com' },
        {
          sourceId: 'handoff-1',
          title: 'Manual support request',
          body: 'Please investigate this request.',
          requesterDisplayName: 'Internal operator',
          projectId: 'configured-project',
          routingReason: 'Stale caller-derived routing.',
          ownerUserId: 'stale-owner@example.com',
          slaPolicyId: 'stale-sla',
          slaDueAt: '2026-08-09T00:10:00.000Z',
          retentionExpiresAt: '2027-08-09T00:00:00.000Z',
        },
        { key: 'manual-1', fingerprint },
      )

      expect(receipt).toMatchObject({
        replayed: false,
        entry: {
          id: 'triage-manual-1',
          projectId: 'configured-project',
          ownerUserId: 'two@example.com',
          routing: { candidates: [{ ruleId: 'manual-support' }] },
          sla: {
            policyId: 'manual-sla',
            dueAt: '2026-08-09T01:00:00.000Z',
            escalationDueAt: '2026-08-09T01:30:00.000Z',
          },
          retention: { expiresAt: '2026-09-08T00:00:00.000Z' },
        },
      })
      expect(harness.commands.map(({ name }) => name)).toEqual([
        'GetCommand',
        'GetCommand',
        'TransactWriteCommand',
        'GetCommand',
        'TransactWriteCommand',
      ])
      for (const commandIndex of [1, 3]) {
        expect(harness.commands[commandIndex]?.input).toMatchObject({
          ConsistentRead: true,
          Key: {
            scopeKey: 'WORKSPACE#workspace-1',
            recordKey: 'TRIAGE_CONFIG#TEAM#support',
          },
        })
      }
      const firstItems = harness.commands[2]?.input.TransactItems
      const committedItems = harness.commands[4]?.input.TransactItems
      expect(findTransactionPutItem(firstItems, 'triage-entry')).toMatchObject({
        entry: { ownerUserId: 'one@example.com' },
      })
      expect(findTransactionConfiguration(firstItems)).toMatchObject({
        revision: 4,
      })
      expect(findTransactionPutItem(committedItems, 'triage-entry')).toMatchObject({
        entry: { ownerUserId: 'two@example.com' },
      })
      expect(findTransactionConfiguration(committedItems)).toMatchObject({
        revision: 5,
      })
    } finally {
      harness.restore()
    }
  })

  test('rejects a manual handoff prepared against an older configuration revision', async () => {
    const harness = createHarness([
      {},
      {
        Item: {
          entryType: 'triage-configuration',
          configuration: createConfigurationSnapshot(5),
          revision: 5,
        },
      },
    ])

    try {
      await expect(harness.client.createManualHandoff(
        'workspace-1',
        'support',
        { id: 'operator@example.com' },
        {
          sourceId: 'handoff-stale-configuration',
          title: 'Manual support request',
          body: 'Please investigate this request.',
          requesterDisplayName: 'Internal operator',
          projectId: 'stale-project',
          routingReason: 'Matched a rule that was removed.',
          ownerUserId: 'stale-owner@example.com',
          preparedConfigurationRevision: 4,
          retentionExpiresAt: '2027-08-09T00:00:00.000Z',
        },
        {
          key: 'manual-stale-configuration',
          fingerprint: createTriageInputFingerprint({ sourceId: 'handoff-stale-configuration' }),
        },
      )).rejects.toMatchObject({
        code: 'TriageConfigurationConflict',
        status: 409,
      })
      expect(harness.commands.map(({ name }) => name)).toEqual(['GetCommand', 'GetCommand'])
    } finally {
      harness.restore()
    }
  })

  test('rejects a manual handoff when its Project is archived before commit', async () => {
    let validationAttempts = 0
    const projectArchiveRace = Object.assign(new Error('Project archived'), {
      name: 'TransactionCanceledException',
      CancellationReasons: Array.from({ length: 8 }, (_value, index) => ({
        Code: index === 7 ? 'ConditionalCheckFailed' : 'None',
      })),
    })
    const configuration = createManualRotationConfiguration(4, 0)
    const harness = createHarness([
      {},
      { Item: { entryType: 'triage-configuration', configuration, revision: 4 } },
      projectArchiveRace,
      { Item: { entryType: 'triage-configuration', configuration, revision: 4 } },
    ], {
      validateAdmission: async () => {
        validationAttempts += 1
        if (validationAttempts > 1) {
          throw new TriageError(
            409,
            'TriageAdmissionProjectUnavailable',
            'The configured Triage Project is not active in the target Team.',
          )
        }
        return {
          transactItems: [{
            ConditionCheck: {
              TableName: 'ProjectDirectoryTable',
              Key: { directoryId: 'workspace-1', entryKey: 'TEAM#support' },
              ConditionExpression: '#entryType = :team AND attribute_not_exists(#archivedAt)',
            },
          }, {
            ConditionCheck: {
              TableName: 'ProjectDirectoryTable',
              Key: { directoryId: 'workspace-1', entryKey: 'PROJECT#configured-project' },
              ConditionExpression: '#entryType = :project AND attribute_not_exists(#archivedAt)',
            },
          }],
        }
      },
    })

    try {
      await expect(harness.client.createManualHandoff(
        'workspace-1',
        'support',
        { id: 'operator@example.com' },
        {
          sourceId: 'handoff-project-race',
          title: 'Manual support request',
          body: 'Please investigate this request.',
          requesterDisplayName: 'Internal operator',
          projectId: 'configured-project',
          routingReason: 'Manual handoff.',
          retentionExpiresAt: '2027-08-09T00:00:00.000Z',
        },
        {
          key: 'manual-project-race',
          fingerprint: createTriageInputFingerprint({ sourceId: 'handoff-project-race' }),
        },
      )).rejects.toMatchObject({
        code: 'TriageAdmissionProjectUnavailable',
        status: 409,
      })
      expect(validationAttempts).toBe(2)
      expect(harness.commands.map(({ name }) => name)).toEqual([
        'GetCommand',
        'GetCommand',
        'TransactWriteCommand',
        'GetCommand',
      ])
      expect(harness.commands[2]?.input.TransactItems).toHaveLength(8)
    } finally {
      harness.restore()
    }
  })

  test('rejects a manual handoff when its owner is deactivated before commit', async () => {
    let validationAttempts = 0
    const memberDeactivationRace = Object.assign(new Error('Member deactivated'), {
      name: 'TransactionCanceledException',
      CancellationReasons: Array.from({ length: 8 }, (_value, index) => ({
        Code: index === 7 ? 'ConditionalCheckFailed' : 'None',
      })),
    })
    const configuration = createManualRotationConfiguration(4, 0)
    const harness = createHarness([
      {},
      { Item: { entryType: 'triage-configuration', configuration, revision: 4 } },
      memberDeactivationRace,
      { Item: { entryType: 'triage-configuration', configuration, revision: 4 } },
    ], {
      validateAdmission: async () => {
        validationAttempts += 1
        if (validationAttempts > 1) {
          throw new TriageError(
            409,
            'TriageAdmissionOwnerUnavailable',
            'A configured Triage owner is not an active Workspace member.',
          )
        }
        return {
          transactItems: [{
            ConditionCheck: {
              TableName: 'ProjectDirectoryTable',
              Key: { directoryId: 'workspace-1', entryKey: 'TEAM#support' },
              ConditionExpression: '#entryType = :team AND attribute_not_exists(#archivedAt)',
            },
          }, {
            ConditionCheck: {
              TableName: 'WorkspaceAccessTable',
              Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#one@example.com' },
              ConditionExpression: '#status = :active AND #version = :version',
            },
          }],
        }
      },
    })

    try {
      await expect(harness.client.createManualHandoff(
        'workspace-1',
        'support',
        { id: 'operator@example.com' },
        {
          sourceId: 'handoff-member-race',
          title: 'Manual support request',
          body: 'Please investigate this request.',
          requesterDisplayName: 'Internal operator',
          projectId: 'configured-project',
          routingReason: 'Manual handoff.',
          retentionExpiresAt: '2027-08-09T00:00:00.000Z',
        },
        {
          key: 'manual-member-race',
          fingerprint: createTriageInputFingerprint({ sourceId: 'handoff-member-race' }),
        },
      )).rejects.toMatchObject({
        code: 'TriageAdmissionOwnerUnavailable',
        status: 409,
      })
      expect(validationAttempts).toBe(2)
      expect(harness.commands.map(({ name }) => name)).toEqual([
        'GetCommand',
        'GetCommand',
        'TransactWriteCommand',
        'GetCommand',
      ])
      expect(harness.commands[2]?.input.TransactItems).toHaveLength(8)
    } finally {
      harness.restore()
    }
  })

  test('joins caller authorization guards to the manual handoff transaction', async () => {
    const fingerprint = createTriageInputFingerprint({ sourceId: 'manual-auth-1' })
    const authorizationGuard = {
      ConditionCheck: {
        TableName: 'WorkspaceAccessTable',
        Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#operator@example.com' },
        ConditionExpression: '#status = :active',
      },
    }
    const harness = createHarness([{}, {}, {}])

    try {
      await harness.client.createManualHandoff(
        'workspace-1',
        'support',
        { id: 'operator@example.com' },
        {
          sourceId: 'manual-auth-1',
          title: 'Manual support request',
          body: 'Please investigate this request.',
          requesterDisplayName: 'Internal operator',
          routingReason: 'Operator handoff.',
          retentionExpiresAt: '2027-08-09T00:00:00.000Z',
        },
        { key: 'manual-auth', fingerprint },
        [authorizationGuard],
      )

      const transactItems = harness.commands[2]?.input.TransactItems
      expect(Array.isArray(transactItems) ? transactItems[0] : undefined).toEqual(authorizationGuard)
    } finally {
      harness.restore()
    }
  })

  test('admits a webhook entry routed by its endpoint with replies closed', async () => {
    const harness = createHarness([{}, {}, {}])
    try {
      const receipt = await harness.client.createWebhookEntry(
        'workspace-1',
        'support',
        { id: 'webhook-1', name: 'Status page' },
        {
          eventId: 'evt-1',
          title: 'Checkout errors',
          body: 'Customers see 500 on checkout.',
          requesterDisplayName: 'Status page',
          requesterEmail: 'alerts@example.com',
        },
        { key: 'delivery-1', fingerprint: createTriageInputFingerprint({ eventId: 'evt-1' }) },
        { receivedAt: '2026-08-01T00:00:00.000Z' },
      )

      expect(receipt.replayed).toBe(false)
      const transactItems = harness.commands[2]?.input.TransactItems
      const stored = Array.isArray(transactItems) ? transactItems[0]?.Put?.Item?.entry : undefined
      expect(stored).toMatchObject({
        source: { kind: 'webhook', sourceId: 'webhook-1:evt-1', connectorId: 'webhook-1' },
        requester: { displayName: 'Status page', email: 'alerts@example.com', guest: true },
        permission: { canReply: false },
        teamId: 'support',
        state: 'pending',
        // The entry starts from the time the delivery was first accepted.
        receivedAt: '2026-08-01T00:00:00.000Z',
      })
      expect(JSON.stringify(transactItems)).toContain('webhook-ingest')
    } finally {
      harness.restore()
    }
  })

  test('admits one agent-run entry per run, with the agent as a non-guest requester', async () => {
    const harness = createHarness([{}, {}, {}])
    try {
      const receipt = await harness.client.createAgentRunEntry(
        'workspace-1',
        'support',
        {
          runId: 'run_1',
          reason: 'failed',
          title: 'Agent run failed: Fix checkout',
          body: 'Claude Code (claude-code) finished the run as failed.',
          agentName: 'Claude Code',
          assigneeUserId: 'demo@example.com',
          projectId: 'checkout',
        },
        { key: 'agent-run:run_1', fingerprint: createTriageInputFingerprint({ runId: 'run_1' }) },
      )

      expect(receipt.replayed).toBe(false)
      const transactItems = harness.commands[2]?.input.TransactItems
      const stored = Array.isArray(transactItems) ? transactItems[0]?.Put?.Item?.entry : undefined
      expect(stored).toMatchObject({
        source: { kind: 'agent-run', sourceId: 'run_1' },
        sourcePreview: { title: 'Agent run failed: Fix checkout' },
        requester: { displayName: 'Claude Code', externalId: 'demo@example.com', guest: false },
        permission: { canReply: false },
        teamId: 'support',
        // Only people who can see the Work Item's Project see the entry.
        projectId: 'checkout',
        routing: { candidates: [{ teamId: 'support', projectId: 'checkout', permitted: true }] },
        state: 'pending',
      })
      expect(JSON.stringify(transactItems)).toContain('agent-run-ingest')
    } finally {
      harness.restore()
    }
  })

  test('refuses an agent-run entry that a routing rule moves to another Project', async () => {
    const harness = createHarness([
      {},
      {
        Item: {
          entryType: 'triage-configuration',
          configuration: {
            ...createConfigurationSnapshot(5),
            rules: [{
              id: 'agent-runs',
              name: 'Agent runs',
              enabled: true,
              order: 1,
              sourceKinds: ['agent-run'],
              keywords: [],
              teamId: 'support',
              projectId: 'billing',
              owner: { type: 'unowned' },
            }],
          },
          revision: 5,
        },
      },
    ])
    try {
      await expect(harness.client.createAgentRunEntry(
        'workspace-1',
        'support',
        {
          runId: 'run_1',
          reason: 'stalled',
          title: 'Agent run stalled: Fix checkout',
          body: 'Claude Code (claude-code) stopped sending heartbeats.',
          agentName: 'Claude Code',
          assigneeUserId: 'demo@example.com',
          projectId: 'checkout',
        },
        { key: 'agent-run:run_1', fingerprint: createTriageInputFingerprint({ runId: 'run_1' }) },
      )).rejects.toMatchObject({ status: 409, code: 'TriageAdmissionProjectChanged' })
      // Nothing is written, so readers of the billing Project never see the checkout Work Item.
      expect(harness.commands.map(({ name }) => name)).toEqual(['GetCommand', 'GetCommand'])
    } finally {
      harness.restore()
    }
  })

  test('stores a webhook entry admitted after its retention ended only in redacted form', async () => {
    const harness = createHarness([{}, {}, {}])
    try {
      await harness.client.createWebhookEntry(
        'workspace-1',
        'support',
        { id: 'webhook-1', name: 'Status page' },
        {
          eventId: 'evt-old',
          title: 'Old checkout errors',
          body: 'Secret customer details.',
          requesterDisplayName: 'Alice Requester',
        },
        { key: 'delivery-old', fingerprint: createTriageInputFingerprint({ eventId: 'evt-old' }) },
        { receivedAt: '2020-01-01T00:00:00.000Z' },
      )
      const transactItems = JSON.stringify(harness.commands[2]?.input.TransactItems)
      expect(transactItems).not.toContain('Secret customer details.')
      expect(transactItems).not.toContain('Old checkout errors')
      expect(transactItems).not.toContain('Alice Requester')
      expect(transactItems).toContain('"redactedAt":"2026-08-09T00:00:00.000Z"')
      const items = harness.commands[2]?.input.TransactItems
      const receipt = Array.isArray(items)
        ? items.find((item) => item?.Put?.Item?.entryType === 'triage-operation-receipt')
        : undefined
      // The replay receipt expires 90 days after admission, not after the old received time.
      expect(receipt?.Put?.Item?.expiresAt).toBe(Math.floor(Date.parse('2026-11-07T00:00:00.000Z') / 1_000))
    } finally {
      harness.restore()
    }
  })

  test('replays an existing manual source after a response is lost', async () => {
    const fingerprint = createTriageInputFingerprint({
      workspaceId: 'workspace-1',
      teamId: 'support',
      input: {
        sourceId: 'manual-response-loss-1',
        title: 'Manual support request',
        body: 'Please investigate this request.',
        requesterDisplayName: 'Internal operator',
      },
    })
    const entry = createEntry()
    entry.id = 'triage-manual-1'
    entry.source = { kind: 'manual-handoff', sourceId: 'manual-response-loss-1' }
    entry.state = 'pending'
    entry.revision = 1
    entry.capabilities = createTriageCapabilities(entry)
    delete entry.canonicalWorkItem
    const storedEntry = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry,
      inputFingerprint: fingerprint,
    })[0]?.Put?.Item
    if (!storedEntry) throw new TypeError('Expected a stored manual entry fixture.')
    const harness = createHarness([
      {
        Item: {
          entryType: 'triage-source-claim',
          workspaceId: 'workspace-1',
          entryId: entry.id,
          inputFingerprint: fingerprint,
        },
      },
      { Item: storedEntry },
    ])

    try {
      const receipt = await harness.client.createManualHandoff(
        'workspace-1',
        'support',
        { id: 'operator@example.com' },
        {
          sourceId: 'manual-response-loss-1',
          title: 'Manual support request',
          body: 'Please investigate this request.',
          requesterDisplayName: 'Internal operator',
          routingReason: 'A deadline changed after the original commit.',
          slaPolicyId: 'manual-sla',
          slaDueAt: '2026-08-09T01:00:01.000Z',
          retentionExpiresAt: '2026-09-08T00:00:01.000Z',
        },
        { key: 'manual-response-loss', fingerprint },
      )

      expect(receipt).toMatchObject({
        replayed: true,
        entry: { id: 'triage-manual-1' },
      })
      expect(harness.commands.map(({ name }) => name)).toEqual(['GetCommand', 'GetCommand'])
    } finally {
      harness.restore()
    }
  })

  test('fails closed when a reverse source association row is malformed', async () => {
    const harness = createHarness([{
      Items: [{
        entryType: 'triage-work-item-source',
        scopeKey: 'WORKSPACE#workspace-1',
        recordKey: 'TRIAGE_SOURCE#support#work-item-1#triage-1',
        teamId: 'support',
        workItemId: 'work-item-1',
      }],
    }])

    try {
      await expect(harness.client.listWorkItemSources(
        'workspace-1',
        'support',
        'work-item-1',
      )).rejects.toMatchObject({
        code: 'TriagePersistenceCorrupt',
        status: 503,
      })
    } finally {
      harness.restore()
    }
  })

  test('fills reverse source pages before applying Project visibility', async () => {
    const hiddenEntry = createEntry()
    hiddenEntry.id = 'triage-hidden-source'
    hiddenEntry.projectId = 'hidden-project'
    const visibleEntry = createEntry()
    visibleEntry.id = 'triage-visible-source'
    visibleEntry.projectId = 'visible-project'
    const hiddenRow = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry: hiddenEntry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: hiddenEntry.source.sourceId }),
    })[0]?.Put?.Item
    const visibleRow = createTriageEntryTransactionItems({
      tableName: 'RequestIntakeTable',
      entry: visibleEntry,
      inputFingerprint: createTriageInputFingerprint({ sourceId: visibleEntry.source.sourceId }),
    })[0]?.Put?.Item
    if (!hiddenRow || !visibleRow) throw new TypeError('Expected stored source entries.')
    const hiddenAssociationKey = {
      scopeKey: 'WORKSPACE#workspace-1',
      recordKey: 'TRIAGE_SOURCE#support#work-item-1#triage-hidden-source',
    }
    const visibleAssociationKey = {
      scopeKey: 'WORKSPACE#workspace-1',
      recordKey: 'TRIAGE_SOURCE#support#work-item-1#triage-visible-source',
    }
    const harness = createHarness([
      {
        Items: [{
          entryType: 'triage-work-item-source',
          ...hiddenAssociationKey,
          entryId: hiddenEntry.id,
          teamId: 'support',
          workItemId: 'work-item-1',
        }],
        LastEvaluatedKey: hiddenAssociationKey,
      },
      { Item: hiddenRow },
      {
        Items: [{
          entryType: 'triage-work-item-source',
          ...visibleAssociationKey,
          entryId: visibleEntry.id,
          teamId: 'support',
          workItemId: 'work-item-1',
        }],
      },
      { Item: visibleRow },
    ])

    try {
      const page = await harness.client.listWorkItemSources(
        'workspace-1',
        'support',
        'work-item-1',
        1,
        undefined,
        ['visible-project'],
      )

      expect(page.entries.map(({ id }) => id)).toEqual(['triage-visible-source'])
      const queries = harness.commands.filter(({ name }) => name === 'QueryCommand')
      expect(queries).toHaveLength(2)
      expect(queries[0]?.input.Limit).toBe(1)
      expect(queries[1]?.input).toEqual(expect.objectContaining({
        ExclusiveStartKey: hiddenAssociationKey,
        Limit: 1,
      }))
      expect(page.nextCursor).toBeUndefined()
    } finally {
      harness.restore()
    }
  })
})
