import { describe, expect, spyOn, test } from 'bun:test'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import type { GoogleCalendarCredentialRecord } from '../../google-calendar-connection'
import { DynamoDbGoogleCalendarCredentialRepository } from './google-calendar-credential-repository'

/** Creates the repository over a DocumentClient whose `send` answers from a script. */
function createRepository(answer: (input: Record<string, unknown>, index: number) => unknown) {
  const inputs: Array<Record<string, unknown>> = []
  const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'ap-northeast-1' }))
  spyOn(documentClient, 'send').mockImplementation(async (command: { input: Record<string, unknown> }) => {
    inputs.push(command.input)
    return answer(command.input, inputs.length - 1)
  })
  return { inputs, repository: new DynamoDbGoogleCalendarCredentialRepository('capacity', documentClient) }
}

const credential = { refreshToken: 'kms-v1.a.b.c.d', accountName: 'one@gmail.com', connectedAt: '2026-08-01T00:00:00.000Z', generation: 1 }

describe('DynamoDbGoogleCalendarCredentialRepository', () => {
  test('keeps one item per member apart from the time-off records and fences writes by revision', async () => {
    const { inputs, repository } = createRepository((_input, index) => {
      if (index === 1) throw Object.assign(new Error('conflict'), { name: 'ConditionalCheckFailedException' })
      return {}
    })
    const record = { workspaceId: 'workspace-1', memberId: 'member-1', credential, revision: 1 }

    await repository.save(record, 0)
    await expect(repository.save({ ...record, revision: 2 }, 1)).rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionConflict' })

    expect(inputs[0]).toMatchObject({ ConditionExpression: 'attribute_not_exists(recordKey)', Item: { recordKey: 'GOOGLE_CALENDAR#MEMBER#member-1' } })
    expect(inputs[1]).toMatchObject({ ConditionExpression: 'revision = :expectedRevision', ExpressionAttributeValues: { ':expectedRevision': 1 } })
  })

  test('writes an account together with the member condition and tells a lost race from a lost membership', async () => {
    const cancelled = (codes: string[]) => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) })
    const { inputs, repository } = createRepository((_input, index) => {
      if (index === 1) throw cancelled(['ConditionalCheckFailed', 'None'])
      if (index === 2) throw cancelled(['None', 'ConditionalCheckFailed'])
      return {}
    })
    const record = { workspaceId: 'workspace-1', memberId: 'member-1', credential, revision: 2 }
    const check = { ConditionCheck: { TableName: 'access', Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#member-1' }, ConditionExpression: '#status = :active' } }
    const condition = { check }

    await repository.save(record, 1, { memberCondition: condition })
    await expect(repository.save(record, 1, { memberCondition: condition })).rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionConflict' })
    await expect(repository.save(record, 1, { memberCondition: condition })).rejects.toMatchObject({ status: 403, code: 'GoogleCalendarConnectionForbidden' })
    await expect(repository.save(record, 1, { memberCondition: { check: { Put: {} } } })).rejects.toThrow('not a DynamoDB condition check')

    expect(inputs[0]).toEqual({
      TransactItems: [
        { Put: { TableName: 'capacity', Item: { ...record, recordKey: 'GOOGLE_CALENDAR#MEMBER#member-1' }, ConditionExpression: 'revision = :expectedRevision', ExpressionAttributeValues: { ':expectedRevision': 1 } } },
        check,
      ],
    })
    expect(inputs).toHaveLength(3)
  })

  test('tells a transaction cancelled by another transaction apart from a lost race and an unknown failure', async () => {
    const cancelled = (codes: string[]) => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) })
    const { repository } = createRepository((_input, index) => {
      if (index === 0) throw cancelled(['TransactionConflict', 'None'])
      if (index === 1) throw cancelled(['None', 'TransactionConflict'])
      if (index === 2) throw cancelled(['ConditionalCheckFailed', 'TransactionConflict'])
      throw cancelled(['None', 'ValidationError'])
    })
    const record: GoogleCalendarCredentialRecord = { workspaceId: 'workspace-1', memberId: 'member-1', disconnected: true, revision: 2 }
    const timeOff = { record: { workspaceId: 'workspace-1', memberId: 'member-1', entries: [], excludedIds: [], connections: [], forgottenGeneration: { 'google-calendar': 2 }, revision: 4 }, expectedRevision: 3 }

    await expect(repository.save(record, 1, { timeOff })).rejects.toMatchObject({ status: 409, code: 'GoogleCalendarTransactionConflict' })
    await expect(repository.save(record, 1, { timeOff })).rejects.toMatchObject({ status: 409, code: 'GoogleCalendarTransactionConflict' })
    // A failed condition decides the outcome, whatever else cancelled the transaction.
    await expect(repository.save(record, 1, { timeOff })).rejects.toMatchObject({ status: 409, code: 'GoogleCalendarConnectionConflict' })
    await expect(repository.save(record, 1, { timeOff })).rejects.toMatchObject({ name: 'TransactionCanceledException' })
  })

  test('tells a single write that met another transaction on the same item apart from a lost race', async () => {
    const { repository } = createRepository(() => {
      throw Object.assign(new Error('conflict'), { name: 'TransactionConflictException' })
    })
    const record: GoogleCalendarCredentialRecord = { workspaceId: 'workspace-1', memberId: 'member-1', disconnected: true, revision: 2 }

    await expect(repository.save(record, 1)).rejects.toMatchObject({ status: 409, code: 'GoogleCalendarTransactionConflict' })
  })

  test('saves the time-off record in the same transaction and tells its lost race apart', async () => {
    const cancelled = (codes: string[]) => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map((Code) => ({ Code })) })
    const { inputs, repository } = createRepository((_input, index) => {
      if (index === 1) throw cancelled(['None', 'ConditionalCheckFailed', 'None'])
      if (index === 2) throw cancelled(['None', 'None', 'ConditionalCheckFailed'])
      return {}
    })
    const record = { workspaceId: 'workspace-1', memberId: 'member-1', credential, revision: 2 }
    const check = { ConditionCheck: { TableName: 'access', Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#member-1' }, ConditionExpression: '#status = :active' } }
    const timeOff = { record: { workspaceId: 'workspace-1', memberId: 'member-1', entries: [], excludedIds: [], connections: [], forgottenGeneration: { 'google-calendar': 1 }, revision: 4 }, expectedRevision: 3 }
    const options = { memberCondition: { check }, timeOff }

    await repository.save(record, 1, options)
    await expect(repository.save(record, 1, options)).rejects.toMatchObject({ status: 409, code: 'CalendarTimeOffRevisionConflict' })
    await expect(repository.save(record, 1, options)).rejects.toMatchObject({ status: 403, code: 'GoogleCalendarConnectionForbidden' })

    expect(inputs[0]).toEqual({
      TransactItems: [
        { Put: { TableName: 'capacity', Item: { ...record, recordKey: 'GOOGLE_CALENDAR#MEMBER#member-1' }, ConditionExpression: 'revision = :expectedRevision', ExpressionAttributeValues: { ':expectedRevision': 1 } } },
        { Put: { TableName: 'capacity', Item: { ...timeOff.record, recordKey: 'TIME_OFF#MEMBER#member-1' }, ConditionExpression: 'revision = :expectedRevision', ExpressionAttributeValues: { ':expectedRevision': 3 } } },
        check,
      ],
    })
  })

  test('reads a stored connection, an empty one, and refuses a malformed item', async () => {
    const items: unknown[] = [
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', recordKey: 'GOOGLE_CALENDAR#MEMBER#member-1', credential, revision: 2 } },
      {},
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', recordKey: 'GOOGLE_CALENDAR#MEMBER#member-1', disconnected: true, revision: 3 } },
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', credential: { ...credential, refreshToken: 1 }, revision: 2 } },
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', disconnected: 'yes', revision: 2 } },
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', disconnected: true, credential, revision: 2 } },
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', pending: { stateDigest: 'short', codeVerifier: 'x', expiresAt: '2026-08-01T00:00:00.000Z' }, revision: 2 } },
      // An account cannot have been saved at a revision newer than its record.
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', credential: { ...credential, generation: 3 }, revision: 2 } },
      { Item: { workspaceId: 'workspace-1', memberId: 'member-1', credential: { ...credential, generation: undefined }, revision: 2 } },
    ]
    const { inputs, repository } = createRepository((_input, index) => items[index])

    expect(await repository.get('workspace-1', 'member-1')).toEqual({ workspaceId: 'workspace-1', memberId: 'member-1', credential, revision: 2 })
    expect(await repository.get('workspace-1', 'member-1')).toEqual({ workspaceId: 'workspace-1', memberId: 'member-1', revision: 0 })
    expect(await repository.get('workspace-1', 'member-1')).toEqual({ workspaceId: 'workspace-1', memberId: 'member-1', disconnected: true, revision: 3 })
    for (let index = 0; index < 6; index += 1) {
      await expect(repository.get('workspace-1', 'member-1')).rejects.toMatchObject({ code: 'GoogleCalendarConnectionCorrupt' })
    }
    expect(inputs[0]).toMatchObject({ ConsistentRead: true })
  })
})
