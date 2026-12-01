import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import {
  DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb'
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type {
  TenantOperation,
} from '@mukuroji/contracts'
import {
  DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS,
  DEFAULT_WORKSPACE_WORK_PHASE_SETTINGS,
  DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS,
  type WorkspaceFileTypeSettings,
} from '@mukuroji/contracts'
import {
  createDefaultTenantAdministrationSnapshot,
} from '../../domain/tenant-administration'
import type {
  TenantAdministrationAuditWriter,
} from '../../application/ports/tenant-administration-port'
import { createDynamoDbTenantAdministrationAuditWriter } from '../audit/tenant-administration-audit-writer'
import {
  DynamoDbTenantAdministrationClient,
  createTenantProfileRevisionConditionCheck,
} from './tenant-administration-client'

type CapturedCommand = {
  /** Command input inspected by the test transport. */
  input: Record<string, unknown>
  /** Runtime command constructor metadata. */
  constructor: {
    /** AWS SDK command class name. */
    name: string
  }
}

/** Concrete DynamoDB transaction item used by adapter tests. */
type TestTransactionItem = NonNullable<
  TransactWriteCommandInput['TransactItems']
>[number]

/** Installs a deterministic, network-free responder on a DocumentClient. */
function createDocumentClient(
  handler: (command: CapturedCommand) => unknown,
): DynamoDBDocumentClient {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  Object.defineProperty(client, 'send', {
    configurable: true,
    value: async (command: CapturedCommand): Promise<unknown> => handler(command),
  })
  return client
}

/** Returns true when a value is a non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads a DynamoDB record key without asserting an untrusted command shape. */
function readRecordKey(command: CapturedCommand): string | undefined {
  const key = command.input.Key
  return isRecord(key) && typeof key.recordKey === 'string'
    ? key.recordKey
    : undefined
}

/** Creates serialized aggregate records returned by the adapter test transport. */
function createAggregateItems() {
  const snapshot = createDefaultTenantAdministrationSnapshot(
    'workspace-1',
    'owner-1',
    '2026-08-02T00:00:00.000Z',
    { dataResidency: 'us-east-1', encryptionKeyPolicy: 'aws-managed' },
  )
  return new Map<string, object>([
    ['PROFILE', snapshot.profile],
    ['GOVERNANCE', snapshot.governance],
  ])
}

/** Moves the tenant profile fixture into the durable closure lifecycle. */
function markTenantClosing(items: Map<string, object>): void {
  const profile = items.get('PROFILE')
  if (!profile) throw new Error('Tenant profile fixture is unavailable.')
  items.set('PROFILE', {
    ...profile,
    status: 'closing',
    revision: 1,
    updatedAt: '2026-08-02T00:01:00.000Z',
  })
}

/** Creates one deterministic digest-only operation evidence reference. */
function createEvidenceReference(seed: string): string {
  return `evidence:sha256:${createHash('sha256').update(seed).digest('hex')}`
}

/** Creates one DynamoDB state item for a serialized aggregate value. */
function createStateItem(recordKey: string, value: object) {
  const revision = 'revision' in value && typeof value.revision === 'number'
    ? value.revision
    : 0
  return {
    workspaceId: 'workspace-1',
    recordKey,
    revision,
    payload: JSON.stringify(value),
  }
}

/** Creates a deterministic audit transaction contributor for adapter tests. */
function createAuditWriter(): TenantAdministrationAuditWriter<TestTransactionItem> {
  return {
    createTransactionItem(event) {
      return {
        Put: {
          TableName: 'AuditEventsTable',
          Item: {
            directoryId: event.workspaceId,
            eventId: event.idempotencyKey,
          },
          ConditionExpression: 'attribute_not_exists(eventId)',
        },
      }
    },
  }
}

describe('DynamoDbTenantAdministrationClient', () => {
  test('fences another write on the profile revision it read, or on a missing profile', () => {
    expect(createTenantProfileRevisionConditionCheck('tenant-table', 'workspace-1', 4)).toEqual({
      ConditionCheck: {
        TableName: 'tenant-table',
        Key: { workspaceId: 'workspace-1', recordKey: 'PROFILE' },
        ConditionExpression: 'revision = :expectedRevision',
        ExpressionAttributeValues: { ':expectedRevision': 4 },
      },
    })
    expect(createTenantProfileRevisionConditionCheck('tenant-table', 'workspace-1', undefined)).toEqual({
      ConditionCheck: {
        TableName: 'tenant-table',
        Key: { workspaceId: 'workspace-1', recordKey: 'PROFILE' },
        ConditionExpression: 'attribute_not_exists(recordKey)',
      },
    })
  })

  test('returns the data-plane governance controls with the tenant aggregate', async () => {
    const items = createAggregateItems()
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:00:00.000Z',
      undefined,
      { dataResidency: 'us-east-1', encryptionKeyPolicy: 'aws-managed' },
    )

    const snapshot = await client.getSnapshot('workspace-1')

    expect(snapshot.schemaVersion).toBe(3)
    expect(snapshot).not.toHaveProperty('entitlement')
    expect(snapshot).not.toHaveProperty('usage')
    expect(snapshot).not.toHaveProperty('billingPeriods')
    expect(snapshot.governanceEnforcement).toEqual({
      dataResidency: 'us-east-1',
      encryptionKeyPolicy: 'aws-managed',
    })
  })

  test('reads only the profile for calendar settings and reports a missing profile as absent', async () => {
    const items = createAggregateItems()
    items.delete('GOVERNANCE')
    items.set('PROFILE', { ...items.get('PROFILE'), calendar: { fiscalYearStartMonth: 4, weekStartDay: 0 } })
    const handler = (command: CapturedCommand) => {
      const recordKey = readRecordKey(command)
      const value = recordKey ? items.get(recordKey) : undefined
      return value && recordKey ? { Item: createStateItem(recordKey, value) } : {}
    }
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient(handler),
      () => '2026-08-02T00:00:00.000Z',
    )

    // A missing governance record does not hide the stored calendar settings.
    // Settings stored before working days existed read as Monday to Friday without company
    // holidays, and settings stored before national holidays existed use the Japanese ones.
    expect((await client.getProfile('workspace-1'))?.calendar).toEqual({
      fiscalYearStartMonth: 4,
      weekStartDay: 0,
      workingWeekdays: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
      holidays: [],
      publicHolidays: 'japan',
      timeZone: 'Asia/Tokyo',
    })
    const reminders = {
      enabled: true,
      reminder: { weekday: 4, hour: 9 },
      escalationEnabled: false,
      escalation: { weekday: 1, hour: 10 },
    }
    items.set('PROFILE', { ...items.get('PROFILE'), weeklyReportReminders: reminders })
    expect((await client.getProfile('workspace-1'))?.weeklyReportReminders).toEqual(reminders)
    // Stored settings that no longer validate fail the read instead of falling back to defaults.
    items.set('PROFILE', { ...items.get('PROFILE'), weeklyReportReminders: { ...reminders, reminder: { weekday: 9, hour: 9 } } })
    await expect(client.getProfile('workspace-1')).rejects.toThrow()
    items.set('PROFILE', { ...items.get('PROFILE'), weeklyReportReminders: reminders, defaultCurrency: 'USD' })
    expect((await client.getProfile('workspace-1'))?.defaultCurrency).toBe('USD')
    items.set('PROFILE', { ...items.get('PROFILE'), defaultCurrency: 'usd' })
    await expect(client.getProfile('workspace-1')).rejects.toThrow()
    items.delete('PROFILE')
    expect(await client.getProfile('workspace-1')).toBeUndefined()
  })

  test('fails closed when a stored profile omits its lifecycle status', async () => {
    const items = createAggregateItems()
    const profile = items.get('PROFILE')
    if (!isRecord(profile)) throw new Error('Tenant profile fixture is unavailable.')
    const profileWithoutStatus = { ...profile }
    delete profileWithoutStatus.status
    items.set('PROFILE', profileWithoutStatus)
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
    )

    await expect(client.getSnapshot('workspace-1')).rejects.toMatchObject({
      code: 'TenantAdministrationCorrupt',
      status: 503,
    })
  })

  test('fails closed when a serialized tenant payload crosses Workspace scope', async () => {
    const items = createAggregateItems()
    const profile = items.get('PROFILE')
    if (!profile) throw new Error('Tenant profile fixture is unavailable.')
    items.set('PROFILE', { ...profile, workspaceId: 'workspace-2' })
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
    )

    await expect(client.getSnapshot('workspace-1')).rejects.toMatchObject({
      code: 'TenantAdministrationCorrupt',
      status: 503,
    })
  })

  test('treats an existing malformed tenant row as corruption, not missing state', async () => {
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        const recordKey = readRecordKey(command)
        if (recordKey !== 'PROFILE') return {}
        return {
          Item: {
            workspaceId: 'workspace-1',
            recordKey,
            revision: 0,
          },
        }
      }),
    )

    await expect(client.getSnapshot('workspace-1')).rejects.toMatchObject({
      code: 'TenantAdministrationCorrupt',
      status: 503,
    })
  })

  test('reconciles an authoritative Workspace owner without trusting the administrator', async () => {
    const items = createAggregateItems()
    const transactions: Array<Record<string, unknown>> = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:01:00.000Z',
      createAuditWriter(),
    )

    const snapshot = await client.ensureSnapshot(
      'workspace-1',
      'new-owner@example.com',
    )

    expect(snapshot.profile).toMatchObject({
      ownerMemberKey: 'new-owner@example.com',
      revision: 1,
      updatedAt: '2026-08-02T00:01:00.000Z',
    })
    expect(transactions[0]).toMatchObject({
      TransactItems: [
        {
          Put: {
            Item: {
              workspaceId: 'workspace-1',
              recordKey: 'PROFILE',
              revision: 1,
            },
            ConditionExpression: 'revision = :expectedRevision',
            ExpressionAttributeValues: { ':expectedRevision': 0 },
          },
        },
        {
          ConditionCheck: {
            Key: { workspaceId: 'workspace-1', recordKey: 'GOVERNANCE' },
            ExpressionAttributeValues: { ':expectedRevision': 0 },
          },
        },
        {
          Put: {
            TableName: 'AuditEventsTable',
            Item: {
              directoryId: 'workspace-1',
              eventId: 'tenant-profile-owner:workspace-1:1',
            },
          },
        },
      ],
    })
  })

  test('returns a completed closure while administrator verification is pending', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    const closure = {
      operationId: 'closure-1',
      workspaceId: 'workspace-1',
      kind: 'closure',
      status: 'completed',
      requestedBy: 'owner-1',
      requestedAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:06:00.000Z',
      updatedBy: 'executor:tenant-operation-capability',
      currentStep: 'verify',
      completedSteps: [
        'export',
        'revoke-access',
        'anonymize-members',
        'delete-data',
        'delete-secrets',
        'verify',
      ],
      lastEvidenceReference: createEvidenceReference('closure-completed'),
      revision: 7,
    }
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        if (recordKey === 'ACTIVE_OPERATION') {
          return {
            Item: {
              workspaceId: 'workspace-1',
              recordKey,
              operationId: 'closure-1',
              kind: 'closure',
            },
          }
        }
        if (recordKey === 'OPERATION#closure-1') {
          return { Item: createStateItem(recordKey, closure) }
        }
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
    )

    const snapshot = await client.getSnapshot('workspace-1')

    expect(snapshot.activeOperation).toMatchObject({
      operationId: 'closure-1',
      status: 'completed',
    })
  })

  test('rejects residency and key settings that the deployment cannot enforce', async () => {
    const items = createAggregateItems()
    let transactionWrites = 0
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') transactionWrites += 1
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:01:00.000Z',
      undefined,
      { dataResidency: 'us-east-1', encryptionKeyPolicy: 'aws-managed' },
    )

    await expect(client.updateGovernance('workspace-1', 'owner-1', {
      auditRetentionDays: 365,
      legalHold: false,
      dataResidency: 'eu-west-1',
      encryptionKeyPolicy: 'customer-managed',
      expectedRevision: 0,
    })).rejects.toMatchObject({
      code: 'TenantDataResidencyUnavailable',
      status: 409,
    })
    expect(transactionWrites).toBe(0)
  })

  test('maps only all-conditional transaction cancellations to a revision conflict', async () => {
    const items = createAggregateItems()
    const createClient = (cancellationReasons: unknown[]) =>
      new DynamoDbTenantAdministrationClient(
        'TenantAdministrationTable',
        createDocumentClient((command) => {
          if (command.constructor.name === 'TransactWriteCommand') {
            throw {
              name: 'TransactionCanceledException',
              CancellationReasons: cancellationReasons,
            }
          }
          const recordKey = readRecordKey(command)
          if (!recordKey) return {}
          const value = items.get(recordKey)
          return value ? { Item: createStateItem(recordKey, value) } : {}
        }),
      )
    const input = {
      region: 'ap-northeast-1',
      locale: 'ja',
      defaultPolicy: { defaultMemberRole: 'member' },
      expectedRevision: 0,
    } satisfies import('@mukuroji/contracts').UpdateTenantProfileInput

    await expect(createClient([
      { Code: 'None' },
      { Code: 'ConditionalCheckFailed' },
    ]).updateProfile('workspace-1', 'system-admin-1', input)).rejects.toMatchObject({
      code: 'TenantRevisionConflict',
      status: 409,
    })
    await expect(createClient([
      { Code: 'ConditionalCheckFailed' },
      { Code: 'TransactionConflict' },
    ]).updateProfile('workspace-1', 'system-admin-1', input)).rejects.toMatchObject({
      code: 'TenantAdministrationUnavailable',
      status: 503,
    })
  })

  test('stores File type settings and records the change in the same audit transaction', async () => {
    const items = createAggregateItems()
    const transactions: unknown[][] = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          const transactItems = command.input.TransactItems
          transactions.push(Array.isArray(transactItems) ? transactItems : [])
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:00:00.000Z',
      createDynamoDbTenantAdministrationAuditWriter('AuditEventsTable', 'ab'.repeat(32)),
    )
    const fileTypes: WorkspaceFileTypeSettings = { allowed: ['rar'], blocked: ['xlsm'] }
    const saved = await client.updateProfile('workspace-1', 'admin-1', {
      region: 'ap-northeast-1',
      locale: 'ja',
      defaultPolicy: { defaultMemberRole: 'member' },
      fileTypes,
      expectedRevision: 0,
    })
    expect(saved.fileTypes).toEqual(fileTypes)

    expect(transactions).toHaveLength(1)
    const auditItem = (transactions[0] ?? [])
      .map((item) => isRecord(item) && isRecord(item.Put) ? item.Put : undefined)
      .find((put) => put?.TableName === 'AuditEventsTable')?.Item
    if (!isRecord(auditItem)) throw new Error('Tenant profile audit Put was not created.')
    expect(auditItem.eventType).toBe('tenant.profile.updated')
    expect(auditItem.changes).toEqual(expect.arrayContaining([
      { field: 'fileTypes.allowed', after: ['rar'] },
      { field: 'fileTypes.blocked', after: ['xlsm'] },
    ]))

    items.set('PROFILE', { ...items.get('PROFILE'), fileTypes })
    expect((await client.getProfile('workspace-1'))?.fileTypes).toEqual(fileTypes)
    // A stored row that would enable a type outside the catalog fails the read instead of applying it.
    items.set('PROFILE', { ...items.get('PROFILE'), fileTypes: { allowed: ['exe'], blocked: [] } })
    await expect(client.getProfile('workspace-1')).rejects.toThrow()
  })

  test('retires work categories but refuses to drop one already offered', async () => {
    const items = createAggregateItems()
    let transactionWrites = 0
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactionWrites += 1
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:00:00.000Z',
    )
    const input = {
      region: 'ap-northeast-1',
      locale: 'ja',
      defaultPolicy: { defaultMemberRole: 'member' },
      expectedRevision: 0,
    } satisfies import('@mukuroji/contracts').UpdateTenantProfileInput
    const builtIns = DEFAULT_WORKSPACE_TIME_ENTRY_CATEGORY_SETTINGS.categories

    // Without stored settings the built-in categories are in effect, so they cannot be dropped.
    await expect(client.updateProfile('workspace-1', 'system-admin-1', {
      ...input,
      timeEntryCategories: { categories: builtIns.filter((category) => category.key !== 'leave') },
    })).rejects.toMatchObject({ code: 'TimeEntryCategoryRemoved', status: 400 })
    expect(transactionWrites).toBe(0)

    const retired = {
      categories: [
        ...builtIns.map((category) => category.key === 'leave' ? { ...category, active: false } : category),
        { key: 'custom-sales', label: '営業支援', active: true },
      ],
    }
    const saved = await client.updateProfile('workspace-1', 'system-admin-1', { ...input, timeEntryCategories: retired })
    expect(saved.timeEntryCategories).toEqual(retired)
    expect(transactionWrites).toBe(1)

    items.set('PROFILE', { ...items.get('PROFILE'), timeEntryCategories: retired })
    expect((await client.getProfile('workspace-1'))?.timeEntryCategories).toEqual(retired)
    await expect(client.updateProfile('workspace-1', 'system-admin-1', {
      ...input,
      timeEntryCategories: { categories: retired.categories.filter((category) => category.key !== 'custom-sales') },
    })).rejects.toMatchObject({ code: 'TimeEntryCategoryRemoved', status: 400 })
    // Stored settings that no longer validate fail the read instead of falling back to defaults.
    items.set('PROFILE', { ...items.get('PROFILE'), timeEntryCategories: { categories: [] } })
    await expect(client.getProfile('workspace-1')).rejects.toThrow()
  })

  test('retires work phases but refuses to drop one already offered', async () => {
    const items = createAggregateItems()
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') return {}
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:00:00.000Z',
    )
    const input = {
      region: 'ap-northeast-1',
      locale: 'ja',
      defaultPolicy: { defaultMemberRole: 'member' },
      expectedRevision: 0,
    } satisfies import('@mukuroji/contracts').UpdateTenantProfileInput
    const builtIns = DEFAULT_WORKSPACE_WORK_PHASE_SETTINGS.phases

    await expect(client.updateProfile('workspace-1', 'system-admin-1', {
      ...input,
      workPhases: { phases: builtIns.filter((phase) => phase.key !== 'evaluation'), categoryPhases: {} },
    })).rejects.toMatchObject({ code: 'WorkPhaseRemoved', status: 400 })

    const retired = {
      phases: [
        ...builtIns.map((phase) => phase.key === 'evaluation' ? { ...phase, active: false } : phase),
        { key: 'custom-operation', label: '運用', active: true },
      ],
      categoryPhases: { implementation: 'implementation', meeting: 'custom-operation' },
    }
    const saved = await client.updateProfile('workspace-1', 'system-admin-1', { ...input, workPhases: retired })
    expect(saved.workPhases).toEqual(retired)
    items.set('PROFILE', { ...items.get('PROFILE'), workPhases: retired })
    expect((await client.getProfile('workspace-1'))?.workPhases).toEqual(retired)
    // A category mapped to a phase that is not listed fails the read instead of falling back.
    items.set('PROFILE', { ...items.get('PROFILE'), workPhases: { ...retired, categoryPhases: { meeting: 'unknown' } } })
    await expect(client.getProfile('workspace-1')).rejects.toThrow()
  })

  test('retires investment categories but refuses to drop one already offered (ADR 0116)', async () => {
    const items = createAggregateItems()
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') return {}
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:00:00.000Z',
    )
    const input = {
      region: 'ap-northeast-1',
      locale: 'ja',
      defaultPolicy: { defaultMemberRole: 'member' },
      expectedRevision: 0,
    } satisfies import('@mukuroji/contracts').UpdateTenantProfileInput
    const builtIns = DEFAULT_WORKSPACE_INVESTMENT_CATEGORY_SETTINGS.categories

    await expect(client.updateProfile('workspace-1', 'system-admin-1', {
      ...input,
      investmentCategories: { categories: builtIns.filter((category) => category.key !== 'management'), personMonthHours: 160 },
    })).rejects.toMatchObject({ code: 'InvestmentCategoryRemoved', status: 400 })

    const retired = {
      categories: [
        ...builtIns.map((category) => category.key === 'management' ? { ...category, active: false } : category),
        { key: 'custom-security', label: 'セキュリティ', group: 'opex' as const, active: true },
      ],
      personMonthHours: 140,
    }
    const saved = await client.updateProfile('workspace-1', 'system-admin-1', { ...input, investmentCategories: retired })
    expect(saved.investmentCategories).toEqual(retired)
    items.set('PROFILE', { ...items.get('PROFILE'), investmentCategories: retired })
    expect((await client.getProfile('workspace-1'))?.investmentCategories).toEqual(retired)
    items.set('PROFILE', { ...items.get('PROFILE'), investmentCategories: { ...retired, personMonthHours: 0 } })
    await expect(client.getProfile('workspace-1')).rejects.toThrow()
  })

  test('replays an export request from its digest-derived operation identifier', async () => {
    const items = createAggregateItems()
    let transactionWrites = 0
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        if (command.constructor.name === 'TransactWriteCommand') {
          transactionWrites += 1
          const transactionItems = command.input.TransactItems
          if (Array.isArray(transactionItems)) {
            const firstItem = transactionItems[0]
            const put = isRecord(firstItem) && isRecord(firstItem.Put)
              ? firstItem.Put
              : undefined
            const item = put && isRecord(put.Item) ? put.Item : undefined
            if (
              item &&
              typeof item.recordKey === 'string' &&
              typeof item.payload === 'string'
            ) {
              const payload: unknown = JSON.parse(item.payload)
              if (isRecord(payload)) items.set(item.recordKey, payload)
            }
          }
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:01:00.000Z',
    )

    const first = await client.requestExport(
      'workspace-1',
      'owner-1',
      { format: 'jsonl' },
      'export-request-1',
    )
    const replayed = await client.requestExport(
      'workspace-1',
      'owner-1',
      { format: 'jsonl' },
      'export-request-1',
    )

    expect(first.operationId).toMatch(/^operation-[a-f0-9]{64}$/u)
    expect(replayed).toEqual(first)
    expect(transactionWrites).toBe(1)
  })

  test('blocks closure progress when legal hold becomes active after the request', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    const governance = items.get('GOVERNANCE')
    if (!governance || !('legalHold' in governance)) {
      throw new Error('Governance fixture is unavailable.')
    }
    items.set('GOVERNANCE', { ...governance, legalHold: true, revision: 1 })
    items.set('OPERATION#closure-1', {
      operationId: 'closure-1',
      workspaceId: 'workspace-1',
      kind: 'closure',
      status: 'requested',
      requestedBy: 'owner-1',
      requestedAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:00:00.000Z',
      updatedBy: 'owner-1',
      completedSteps: [],
      revision: 0,
    })
    let transactionWrites = 0
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactionWrites += 1
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
    )

    await expect(client.advanceOperation(
      'workspace-1',
      'executor:tenant-operation-stream',
      'closure-1',
      undefined,
    )).resolves.toMatchObject({
      status: 'requested',
      revision: 0,
    })
    expect(transactionWrites).toBe(0)
  })

  test('allows only legal-hold changes while a closure is active', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    const transactions: Array<Record<string, unknown>> = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:01:00.000Z',
      createAuditWriter(),
      { dataResidency: 'us-east-1', encryptionKeyPolicy: 'aws-managed' },
      'AuditEventsTable',
    )

    await expect(client.updateGovernance('workspace-1', 'owner-1', {
      auditRetentionDays: 365,
      legalHold: true,
      dataResidency: 'us-east-1',
      encryptionKeyPolicy: 'aws-managed',
      expectedRevision: 0,
    })).resolves.toMatchObject({ legalHold: true, revision: 1 })
    expect(transactions).toHaveLength(1)
    const legalHoldItems = transactions[0]?.TransactItems
    if (!Array.isArray(legalHoldItems)) {
      throw new Error('Expected a legal-hold transaction.')
    }
    expect(legalHoldItems.some((item: unknown) =>
      JSON.stringify(item).includes('OPERATION_EXECUTION_LEASE')
    )).toBe(true)

    await expect(client.updateGovernance('workspace-1', 'owner-1', {
      auditRetentionDays: 730,
      legalHold: true,
      dataResidency: 'us-east-1',
      encryptionKeyPolicy: 'aws-managed',
      expectedRevision: 0,
    })).rejects.toMatchObject({
      code: 'TenantGovernanceLockedDuringClosure',
      status: 409,
    })
  })

  test('fences resource pages and pause with one expiring execution lease', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    const operation: TenantOperation = {
      operationId: 'closure-1',
      workspaceId: 'workspace-1',
      kind: 'closure',
      status: 'running',
      requestedBy: 'owner-1',
      requestedAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:02:00.000Z',
      updatedBy: 'executor:tenant-member-anonymization',
      currentStep: 'delete-data',
      completedSteps: ['export', 'revoke-access', 'anonymize-members'],
      lastEvidenceReference: createEvidenceReference('anonymize-members'),
      revision: 4,
    }
    items.set('OPERATION#closure-1', {
      ...operation,
      completedSteps: [...operation.completedSteps],
    })
    const commands: CapturedCommand[] = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        commands.push(command)
        if (command.constructor.name === 'TransactWriteCommand') return {}
        if (command.constructor.name === 'DeleteCommand') return {}
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:02:00.000Z',
    )
    const expiresAt = Math.floor(Date.parse('2026-08-02T00:08:00.000Z') / 1_000)

    await expect(client.acquireOperationExecutionLease(
      operation,
      'lease-owner-1',
      expiresAt,
    )).resolves.toBe(true)
    await client.releaseOperationExecutionLease(
      'workspace-1',
      'closure-1',
      'lease-owner-1',
    )
    await expect(client.pauseOperation(
      'workspace-1',
      'owner-1',
      'closure-1',
    )).resolves.toMatchObject({ status: 'paused' })

    const transactions = commands
      .filter((command) => command.constructor.name === 'TransactWriteCommand')
      .map((command) => command.input)
    expect(transactions[0]).toMatchObject({
      TransactItems: [
        { ConditionCheck: { Key: { recordKey: 'OPERATION#closure-1' } } },
        { ConditionCheck: { Key: { recordKey: 'GOVERNANCE' } } },
        {
          Put: {
            Item: {
              recordKey: 'OPERATION_EXECUTION_LEASE',
              leaseOwner: 'lease-owner-1',
              leaseExpiresAtEpochSeconds: expiresAt,
            },
          },
        },
      ],
    })
    const pauseItems = transactions[1]?.TransactItems
    if (!Array.isArray(pauseItems)) throw new Error('Expected a pause transaction.')
    expect(pauseItems.some((item: unknown) =>
      JSON.stringify(item).includes('OPERATION_EXECUTION_LEASE')
    )).toBe(true)
    expect(commands.find((command) => command.constructor.name === 'DeleteCommand'))
      .toMatchObject({
        input: {
          Key: { recordKey: 'OPERATION_EXECUTION_LEASE' },
          ConditionExpression:
            'operationId = :operationId AND leaseOwner = :leaseOwner',
        },
      })
  })

  test('atomically seals new access on closure request and replays the same request', async () => {
    const items = createAggregateItems()
    const transactions: Array<Record<string, unknown>> = []
    let activeOperationId: string | undefined
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        if (command.constructor.name === 'QueryCommand') return { Items: [] }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        if (recordKey === 'ACTIVE_OPERATION' && activeOperationId) {
          return {
            Item: {
              workspaceId: 'workspace-1',
              recordKey,
              operationId: activeOperationId,
              kind: 'closure',
            },
          }
        }
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:01:00.000Z',
    )

    const requested = await client.requestClosure(
      'workspace-1',
      'owner-1',
      { confirmation: 'CLOSE' },
      'close-workspace-1',
    )

    expect(requested.status).toBe('requested')
    expect(transactions[0]).toMatchObject({
      TransactItems: [
        { Put: { Item: { recordKey: `OPERATION#${requested.operationId}` } } },
        { Put: { Item: { recordKey: expect.stringMatching(/^OPERATION_HISTORY#/u) } } },
        {
          Put: {
            Item: {
              recordKey: 'ACTIVE_OPERATION',
              operationId: requested.operationId,
              kind: 'closure',
            },
          },
        },
        { ConditionCheck: { Key: { recordKey: 'GOVERNANCE' } } },
        { Put: { Item: { recordKey: 'PROFILE', revision: 1 } } },
      ],
    })
    expect(JSON.stringify(transactions[0])).toContain(
      '\\"status\\":\\"closing\\"',
    )

    markTenantClosing(items)
    items.set(`OPERATION#${requested.operationId}`, requested)
    activeOperationId = requested.operationId
    const replayed = await client.requestClosure(
      'workspace-1',
      'owner-1',
      { confirmation: 'CLOSE' },
      'close-workspace-1',
    )

    expect(replayed).toEqual(requested)
    expect(transactions).toHaveLength(1)
  })

  test('keeps a completed closure locked until its terminal verification', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    const completedSteps = [
      'export',
      'revoke-access',
      'anonymize-members',
      'delete-data',
      'delete-secrets',
    ]
    items.set('OPERATION#closure-1', {
      operationId: 'closure-1',
      workspaceId: 'workspace-1',
      kind: 'closure',
      status: 'running',
      requestedBy: 'owner-1',
      requestedAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:05:00.000Z',
      updatedBy: 'executor:tenant-operation-capability',
      currentStep: 'verify',
      completedSteps,
      lastEvidenceReference: createEvidenceReference('delete-secrets'),
      revision: 6,
    })
    const transactions: Array<Record<string, unknown>> = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:06:00.000Z',
      undefined,
      undefined,
      undefined,
      'WorkspaceAccessTable',
      '1'.repeat(64),
    )

    const completed = await client.advanceOperation(
      'workspace-1',
      'executor:tenant-operation-capability',
      'closure-1',
      {
        step: 'verify',
        evidenceReference: `evidence:sha256:${'6'.padStart(64, '0')}`,
      },
    )

    expect(completed.status).toBe('completed')
    expect(JSON.stringify(transactions[0])).not.toContain('ACTIVE_OPERATION')

    items.set('OPERATION#closure-1', completed)
    const governance = items.get('GOVERNANCE')
    if (!governance) throw new Error('Governance fixture is unavailable.')
    items.set('GOVERNANCE', { ...governance, legalHold: true, revision: 1 })
    await expect(client.verifyClosure(
      'workspace-1',
      'owner-1',
      'closure-1',
    )).rejects.toMatchObject({
      code: 'TenantLegalHoldActive',
      status: 409,
    })
    expect(transactions).toHaveLength(1)
    items.set('GOVERNANCE', governance)
    const verified = await client.verifyClosure(
      'workspace-1',
      'owner-1',
      'closure-1',
    )

    expect(verified.status).toBe('verified')
    expect(transactions[1]).toMatchObject({
      TransactItems: [
        { Put: { Item: { recordKey: 'OPERATION#closure-1' } } },
        { Put: { Item: { recordKey: expect.stringMatching(/^OPERATION_HISTORY#/u) } } },
        { ConditionCheck: { Key: { recordKey: 'GOVERNANCE' } } },
        {
          Put: {
            Item: {
              recordKey: 'PROFILE',
              revision: 2,
            },
          },
        },
        {
          Delete: {
            Key: {
              workspaceId: 'workspace-1',
              recordKey: 'ACTIVE_OPERATION',
            },
            ConditionExpression: 'operationId = :operationId',
          },
        },
      ],
    })
    expect(JSON.stringify(transactions[1])).not.toContain('WorkspaceAccessTable')
    expect(verified.requestedBy)
      .toMatch(/^deleted\+[a-f0-9]{16}\.[a-f0-9]{24}@invalid\.example$/u)
    expect(verified.updatedBy).toBe(verified.requestedBy)
    expect(JSON.stringify(transactions[1])).toContain(
      '\\"status\\":\\"closed\\"',
    )
    expect(JSON.stringify(transactions[1])).toContain(
      '\\"closedByOperationId\\":\\"closure-1\\"',
    )

    items.set('OPERATION#closure-1', verified)
    await expect(client.verifyClosure(
      'workspace-1',
      'owner-1',
      'closure-1',
    )).resolves.toEqual(verified)
    expect(transactions).toHaveLength(2)
  })

  test('persists a verified residual repair as a valid cleanup-step prefix', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    items.set('OPERATION#closure-1', {
      operationId: 'closure-1',
      workspaceId: 'workspace-1',
      kind: 'closure',
      status: 'running',
      requestedBy: 'owner-1',
      requestedAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:06:00.000Z',
      updatedBy: 'executor:tenant-secret-deletion',
      currentStep: 'verify',
      completedSteps: [
        'export',
        'revoke-access',
        'anonymize-members',
        'delete-data',
        'delete-secrets',
      ],
      lastEvidenceReference: createEvidenceReference('delete-secrets'),
      revision: 6,
    })
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') return {}
        if (command.constructor.name === 'QueryCommand') {
          return {
            Items: [{
              workspaceId: 'workspace-1',
              recordKey:
                'EVIDENCE#closure-1#delete-data#REVISION#0000000000000004',
              kind: 'operation-evidence',
              operationId: 'closure-1',
              operationRevision: 4,
              step: 'delete-data',
              evidenceDigest: createHash('sha256')
                .update('delete-data')
                .digest('hex'),
            }],
          }
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:07:00.000Z',
    )

    const repaired = await client.repairOperation(
      'workspace-1',
      'executor:tenant-closure-verification',
      'closure-1',
      'delete-secrets',
    )

    expect(repaired).toMatchObject({
      status: 'running',
      currentStep: 'delete-secrets',
      completedSteps: ['export', 'revoke-access', 'anonymize-members', 'delete-data'],
      lastEvidenceReference: createEvidenceReference('delete-data'),
      revision: 7,
    })
    items.set('OPERATION#closure-1', repaired)
    await expect(client.getOperation('workspace-1', 'closure-1'))
      .resolves.toEqual(repaired)
  })

  test('reopens a closing tenant when a reversible capability fails safely', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    items.set('OPERATION#closure-1', {
      operationId: 'closure-1',
      workspaceId: 'workspace-1',
      kind: 'closure',
      status: 'running',
      requestedBy: 'owner-1',
      requestedAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:04:00.000Z',
      updatedBy: 'executor:tenant-operation-stream',
      currentStep: 'revoke-access',
      completedSteps: ['export'],
      lastEvidenceReference: createEvidenceReference('export'),
      revision: 2,
    })
    const transactions: Array<Record<string, unknown>> = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:05:00.000Z',
    )

    const failed = await client.failOperation(
      'workspace-1',
      'executor:tenant-access-revocation',
      'closure-1',
      'ACCESS_REVOKE_FAILED',
    )

    expect(failed).toMatchObject({
      status: 'failed',
      failureCode: 'ACCESS_REVOKE_FAILED',
      updatedBy: 'executor:tenant-access-revocation',
    })
    expect(transactions[0]).toMatchObject({
      TransactItems: [
        { Put: { Item: { recordKey: 'OPERATION#closure-1' } } },
        { Put: { Item: { recordKey: expect.stringMatching(/^OPERATION_HISTORY#/u) } } },
        { ConditionCheck: { Key: { recordKey: 'GOVERNANCE' } } },
        { Put: { Item: { recordKey: 'PROFILE', revision: 2 } } },
        { Delete: { Key: { recordKey: 'ACTIVE_OPERATION' } } },
      ],
    })
    expect(JSON.stringify(transactions[0])).toContain(
      '\\"status\\":\\"active\\"',
    )
  })

  test('keeps a closing tenant sealed after an irreversible capability failure', async () => {
    const items = createAggregateItems()
    markTenantClosing(items)
    items.set('OPERATION#closure-1', {
      operationId: 'closure-1',
      workspaceId: 'workspace-1',
      kind: 'closure',
      status: 'running',
      requestedBy: 'owner-1',
      requestedAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:04:00.000Z',
      updatedBy: 'executor:tenant-member-anonymization',
      currentStep: 'delete-data',
      completedSteps: ['export', 'revoke-access', 'anonymize-members'],
      lastEvidenceReference: createEvidenceReference('anonymize-members'),
      revision: 4,
    })
    const transactions: Array<Record<string, unknown>> = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:05:00.000Z',
    )

    await expect(client.failOperation(
      'workspace-1',
      'executor:tenant-data-deletion',
      'closure-1',
      'DATA_DELETE_FAILED',
    )).rejects.toMatchObject({
      code: 'TenantClosureRecoveryRequired',
      status: 409,
    })
    expect(transactions).toEqual([])
  })

  test('applies current legal hold to each newly inserted tenant audit event', async () => {
    const items = createAggregateItems()
    const governance = items.get('GOVERNANCE')
    if (!governance) throw new Error('Governance fixture is unavailable.')
    items.set('GOVERNANCE', { ...governance, legalHold: true, revision: 2 })
    const transactions: Array<Record<string, unknown>> = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      undefined,
      undefined,
      undefined,
      'AuditEventsTable',
    )

    await client.reconcileAuditEventRetention(
      'workspace-1',
      'event-1',
      '2026-08-02T00:00:00.000Z',
    )

    expect(transactions[0]).toMatchObject({
      TransactItems: [
        {
          ConditionCheck: {
            Key: { workspaceId: 'workspace-1', recordKey: 'GOVERNANCE' },
            ExpressionAttributeValues: { ':expectedRevision': 2 },
          },
        },
        {
          Update: {
            TableName: 'AuditEventsTable',
            Key: { directoryId: 'workspace-1', eventId: 'event-1' },
            UpdateExpression: 'REMOVE expiresAt',
            ExpressionAttributeValues: {
              ':occurredAt': '2026-08-02T00:00:00.000Z',
            },
          },
        },
      ],
    })
  })

  test('creates a durable retention job with a legal-hold policy change', async () => {
    const items = createAggregateItems()
    const transactions: Array<Record<string, unknown>> = []
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactions.push(command.input)
          return {}
        }
        const recordKey = readRecordKey(command)
        if (!recordKey) return {}
        const value = items.get(recordKey)
        return value ? { Item: createStateItem(recordKey, value) } : {}
      }),
      () => '2026-08-02T00:01:00.000Z',
      createAuditWriter(),
      { dataResidency: 'us-east-1', encryptionKeyPolicy: 'aws-managed' },
      'AuditEventsTable',
    )

    await client.updateGovernance('workspace-1', 'owner-1', {
      auditRetentionDays: 365,
      legalHold: true,
      dataResidency: 'us-east-1',
      encryptionKeyPolicy: 'aws-managed',
      expectedRevision: 0,
    })

    expect(transactions[0]).toMatchObject({
      TransactItems: [
        {
          Put: {
            TableName: 'TenantAdministrationTable',
            Item: { recordKey: 'GOVERNANCE', revision: 1 },
            ConditionExpression: 'revision = :expectedRevision',
          },
        },
        {
          Put: {
            TableName: 'TenantAdministrationTable',
            Item: {
              recordKey: 'RETENTION_JOB',
              kind: 'retention-job',
              status: 'pending',
            },
          },
        },
        {
          ConditionCheck: {
            TableName: 'TenantAdministrationTable',
            Key: { workspaceId: 'workspace-1', recordKey: 'PROFILE' },
            ConditionExpression: 'revision = :expectedRevision',
            ExpressionAttributeValues: { ':expectedRevision': 0 },
          },
        },
        { Put: { TableName: 'AuditEventsTable' } },
      ],
    })
  })

  test('removes audit TTLs and seals bounded legal-hold reconciliation', async () => {
    const transactions: Array<Record<string, unknown>> = []
    const job = {
      workspaceId: 'workspace-1',
      governanceRevision: 1,
      status: 'pending',
      retentionDays: 365,
      legalHold: true,
      processedEvents: 0,
      revision: 0,
      updatedAt: '2026-08-02T00:01:00.000Z',
      updatedBy: 'owner-1',
    }
    const client = new DynamoDbTenantAdministrationClient(
      'TenantAdministrationTable',
      createDocumentClient((command) => {
        if (command.constructor.name === 'GetCommand') {
          return { Item: createStateItem('RETENTION_JOB', job) }
        }
        if (command.constructor.name === 'QueryCommand') {
          return {
            Items: [{
              directoryId: 'workspace-1',
              eventId: 'event-1',
              occurredAt: '2026-08-01T00:00:00.000Z',
              expiresAt: 1_800_000_000,
            }],
          }
        }
        transactions.push(command.input)
        return {}
      }),
      () => '2026-08-02T00:02:00.000Z',
      createAuditWriter(),
      undefined,
      'AuditEventsTable',
    )

    const result = await client.reconcileAuditRetention('workspace-1')

    expect(result).toMatchObject({
      status: 'completed',
      processedEvents: 1,
      revision: 1,
    })
    expect(transactions[0]).toMatchObject({
      TransactItems: [
        {
          Update: {
            TableName: 'AuditEventsTable',
            Key: { directoryId: 'workspace-1', eventId: 'event-1' },
            UpdateExpression: 'REMOVE expiresAt',
          },
        },
        {
          Put: {
            TableName: 'TenantAdministrationTable',
            Item: {
              recordKey: 'RETENTION_JOB',
              status: 'completed',
              revision: 1,
            },
          },
        },
        { Put: { TableName: 'AuditEventsTable' } },
      ],
    })
  })
})
