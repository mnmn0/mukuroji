import { describe, expect, test } from 'bun:test'
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { DynamoDbSlackDeliveryStore } from './slack-delivery-store'
import { slackDeliveryShard } from '../../domain/slack-delivery'
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../../notifications'

const now = new Date('2026-09-26T12:00:00.000Z')
const recipientKey = 'workspace-1#member@example.test'
const shard = slackDeliveryShard(recipientKey)
const row = {
  recipientKey, notificationKey: '2026-09-26T11:00:00.000Z#event-1',
  workspaceId: 'workspace-1', recipientMemberKey: 'member@example.test',
  itemType: 'notification', version: 1, eventId: 'event-1', eventType: 'comment.created',
  occurredAt: '2026-09-26T11:00:00.000Z', reasons: ['mention'],
  inAppVisible: false, inboxState: 'archived', archivedAt: '2026-09-26T11:00:00.000Z',
  recipientStatusKey: `${recipientKey}#archived`,
  deliveryChannels: ['slack'], slackQueueShard: shard, slackDeliveryStatus: 'pending',
  slackNextAttemptAt: '2026-09-26T11:00:00.000Z', slackAttempts: 0, expiresAt: 2_000_000_000,
}

/** Creates a queue with recorded commands and a replaceable canonical row. */
function fixture(item: Record<string, unknown> = row) {
  const commands: Array<GetCommand | QueryCommand | UpdateCommand> = []
  const store = new DynamoDbSlackDeliveryStore({
    async send(command) {
      commands.push(command)
      if (command instanceof QueryCommand) return { Items: [row] }
      if (command instanceof GetCommand) return { Item: item }
      return {}
    },
  }, 'notifications')
  return { store, commands }
}

describe('Slack DynamoDB delivery queue', () => {
  test('keeps approval source identity for authorization after queueing', async () => {
    const f = fixture({ ...row, fileId: 'file-1', targetId: 'approval-1' })
    expect((await f.store.listDue(shard, now, 2)).deliveries[0]).toMatchObject({ fileId: 'file-1', targetId: 'approval-1' })
  })
  test('keeps the scheduled due date and stale reminder baseline for authorization', async () => {
    const f = fixture({ ...row, dueDate: '2026-07-15', workItemUpdatedAt: '2026-07-01T09:00:00.000Z', daysUntilDue: -7 })
    expect((await f.store.listDue(shard, now, 2)).deliveries[0])
      .toMatchObject({ dueDate: '2026-07-15', workItemUpdatedAt: '2026-07-01T09:00:00.000Z', daysUntilDue: -7 })
    expect((await fixture({ ...row, dueDate: '2026-07-15' }).store.listDue(shard, now, 2)).deliveries[0]?.daysUntilDue).toBeUndefined()
    expect((await fixture({ ...row, workItemReopenedAt: '2026-07-10T09:00:00.000Z' }).store.listDue(shard, now, 2))
      .deliveries[0]?.workItemReopenedAt).toBe('2026-07-10T09:00:00.000Z')
    for (const workItemReopenedAt of ['yesterday', 1]) {
      expect(await fixture({ ...row, workItemReopenedAt }).store.listDue(shard, now, 2))
        .toEqual({ deliveries: [], invalidCount: 1 })
    }
    for (const daysUntilDue of ['3', 1.5, null]) {
      expect(await fixture({ ...row, dueDate: '2026-07-15', daysUntilDue }).store.listDue(shard, now, 2))
        .toEqual({ deliveries: [], invalidCount: 1 })
    }
  })
  test('keeps a timesheet reminder\'s entries and due instant for the delivery-time recheck', async () => {
    const timesheet = { ...row, timeEntryIds: ['entry-1', 'entry-2'], timesheetDueBefore: '2026-09-19T12:00:00.000Z' }
    expect((await fixture(timesheet).store.listDue(shard, now, 2)).deliveries[0])
      .toMatchObject({ timeEntryIds: ['entry-1', 'entry-2'], timesheetDueBefore: '2026-09-19T12:00:00.000Z' })
    const plain = (await fixture().store.listDue(shard, now, 2)).deliveries[0]
    expect(plain?.timeEntryIds).toBeUndefined()
    expect(plain?.timesheetDueBefore).toBeUndefined()
    for (const timeEntryIds of [[], 'entry-1', [''], [1], null]) {
      expect(await fixture({ ...timesheet, timeEntryIds }).store.listDue(shard, now, 2))
        .toEqual({ deliveries: [], invalidCount: 1 })
    }
    for (const timesheetDueBefore of ['last week', 1, null]) {
      expect(await fixture({ ...timesheet, timesheetDueBefore }).store.listDue(shard, now, 2))
        .toEqual({ deliveries: [], invalidCount: 1 })
    }
  })
  test('keeps a weekly report reminder\'s week for the delivery-time recheck', async () => {
    const weekly = { ...row, weeklyReportAuthorMemberKey: 'member@example.test', weeklyReportWeekStart: '2026-09-21' }
    expect((await fixture(weekly).store.listDue(shard, now, 2)).deliveries[0])
      .toMatchObject({ weeklyReportAuthorMemberKey: 'member@example.test', weeklyReportWeekStart: '2026-09-21' })
    expect((await fixture().store.listDue(shard, now, 2)).deliveries[0]?.weeklyReportWeekStart).toBeUndefined()
    for (const weeklyReportWeekStart of ['', 'last week', '2026-09-21T00:00:00.000Z', 20260921, null]) {
      expect(await fixture({ ...weekly, weeklyReportWeekStart }).store.listDue(shard, now, 2))
        .toEqual({ deliveries: [], invalidCount: 1 })
    }
  })
  test('keeps an access expiry notice\'s member and expiry for the delivery-time recheck', async () => {
    const notice = { ...row, accessExpiryMemberKey: 'guest@example.test', accessExpiresAt: '2026-09-28T00:00:00.000Z' }
    expect((await fixture(notice).store.listDue(shard, now, 2)).deliveries[0])
      .toMatchObject({ accessExpiryMemberKey: 'guest@example.test', accessExpiresAt: '2026-09-28T00:00:00.000Z' })
    expect((await fixture().store.listDue(shard, now, 2)).deliveries[0]?.accessExpiresAt).toBeUndefined()
    for (const invalid of [{ accessExpiryMemberKey: ' ' }, { accessExpiryMemberKey: 1 }, { accessExpiresAt: 'soon' }, { accessExpiresAt: 0 }]) {
      expect(await fixture({ ...notice, ...invalid }).store.listDue(shard, now, 2))
        .toEqual({ deliveries: [], invalidCount: 1 })
    }
  })
  test('keeps a workload overload notification\'s member for the delivery-time recheck', async () => {
    const overload = { ...row, workloadMemberKey: 'member@example.test' }
    expect((await fixture(overload).store.listDue(shard, now, 2)).deliveries[0]).toMatchObject({ workloadMemberKey: 'member@example.test' })
    for (const invalid of [{ workloadMemberKey: ' ' }, { workloadMemberKey: 1 }]) {
      expect(await fixture({ ...overload, ...invalid }).store.listDue(shard, now, 2)).toEqual({ deliveries: [], invalidCount: 1 })
    }
  })
  test('distinguishes absent legacy preferences from malformed persisted preferences', async () => {
    const delivery = (await fixture().store.listDue(shard, now, 2)).deliveries[0]
    if (!delivery) throw new Error('Expected delivery')
    const preferences = { ...DEFAULT_NOTIFICATION_PREFERENCES, itemType: 'preferences' }
    for (const item of [undefined, preferences]) {
      const store = new DynamoDbSlackDeliveryStore({ async send(command) {
        expect(command.input).toMatchObject({ ConsistentRead: true,
          Key: { recipientKey, notificationKey: '!PREFERENCES' } })
        return { Item: item }
      } }, 'notifications')
      expect((await store.getPreferences(delivery)).channels.slack).toBeFalsy()
    }
    for (const item of [
      {}, { ...preferences, version: -1 }, { ...preferences, frequency: 'invalid' },
      { ...preferences, channels: { ...preferences.channels, slack: 'true' } },
      { ...preferences, quietHours: { ...preferences.quietHours, timeZone: 'invalid/zone' } },
    ]) {
      await expect(fixture(item).store.getPreferences(delivery)).rejects.toThrow('Invalid stored notification preferences')
    }
  })
  test('rechecks canonical rows strongly and supports Slack without Inbox', async () => {
    const f = fixture()
    const { deliveries: [delivery] } = await f.store.listDue(shard, now, 2)
    expect(delivery?.notification.eventId).toBe('event-1')
    const query = f.commands[0]
    const get = f.commands[1]
    expect(query?.input).toMatchObject({ IndexName: 'SlackDeliveryIndex', Limit: 2 })
    expect(get?.input).toMatchObject({ ConsistentRead: true })
  })
  test('skips removed or leased index candidates and rejects corrupt tenant identity', async () => {
    expect(await fixture({ ...row, slackQueueShard: undefined }).store.listDue(shard, now, 2)).toEqual({ deliveries: [], invalidCount: 0 })
    expect(await fixture({ ...row, slackNextAttemptAt: '2026-09-26T13:00:00.000Z' }).store.listDue(shard, now, 2)).toEqual({ deliveries: [], invalidCount: 0 })
    expect(await fixture({ ...row, workspaceId: 'other-workspace' }).store.listDue(shard, now, 2)).toEqual({ deliveries: [], invalidCount: 1 })
    expect(await fixture({ ...row, slackAttempts: -1 }).store.listDue(shard, now, 2)).toEqual({ deliveries: [], invalidCount: 1 })
    expect(await fixture({ ...row, slackDeliveryStatus: 'failed' }).store.listDue(shard, now, 2)).toEqual({ deliveries: [], invalidCount: 1 })
    expect(await fixture({ ...row, slackDeliveryStatus: 'failed', slackQueueShard: shard.replace('slack#', 'slack-failed#') }).store.listDue(shard, now, 2)).toEqual({ deliveries: [], invalidCount: 0 })
  })
  test('fences claim, renewal and acknowledgement while preserving concurrent Inbox fields', async () => {
    const f = fixture()
    const { deliveries: [delivery] } = await f.store.listDue(shard, now, 2)
    if (!delivery) throw new Error('Expected delivery')
    await f.store.claim(delivery, 'token-1', new Date(now.getTime() + 60_000))
    await f.store.renew(delivery, 'token-1', now)
    await f.store.finish(delivery, 'token-1', 'sent')
    const updates = f.commands.filter((command): command is UpdateCommand => command instanceof UpdateCommand)
    expect(updates[0]?.input.ConditionExpression).toContain('#version = :version')
    expect(updates[1]?.input.ConditionExpression).toContain('slackNextAttemptAt > :now')
    expect(updates[1]?.input.ConditionExpression).toContain('#version = :claimedVersion')
    expect(updates[1]?.input.ExpressionAttributeValues?.[':claimedVersion']).toBe(delivery.version + 1)
    expect(updates[2]?.input.ConditionExpression).toBe('slackLeaseToken = :token')
    expect(updates[2]?.input.UpdateExpression).toContain('slackQueueShard, slackNextAttemptAt')
    for (const update of updates) {
      expect(update.input.UpdateExpression).not.toContain('inboxState')
      expect(update.input.UpdateExpression).toContain('#version :one')
    }
  })
  test('lost claims return false and quiet-hour deferrals do not consume send attempts', async () => {
    const f = fixture()
    const { deliveries: [delivery] } = await f.store.listDue(shard, now, 2)
    if (!delivery) throw new Error('Expected delivery')
    const competing = new DynamoDbSlackDeliveryStore({ async send() {
      const error = new Error('Conflict'); error.name = 'ConditionalCheckFailedException'; throw error
    } }, 'notifications')
    expect(await competing.claim(delivery, 'token', now)).toBe(false)
    expect(await competing.renew(delivery, 'token', now)).toBe(false)
    await competing.release(delivery, 'token', now)
    await f.store.finish(delivery, 'token', 'pending', new Date(now.getTime() + 60_000))
    expect(f.commands.at(-1)?.input).toMatchObject({ ExpressionAttributeValues: { ':minusOne': -1 } })
  })
  test('pages past a corrupt canonical row and reports it without discarding valid deliveries', async () => {
    const cursor = { recipientKey, notificationKey: 'corrupt' }
    let queries = 0
    const store = new DynamoDbSlackDeliveryStore({ async send(command) {
      if (command instanceof QueryCommand) {
        queries += 1
        if (queries === 1) return { Items: [cursor], LastEvaluatedKey: cursor }
        expect(command.input.ExclusiveStartKey).toEqual(cursor)
        return { Items: [row] }
      }
      if (command instanceof GetCommand) return {
        Item: command.input.Key?.notificationKey === 'corrupt' ? { ...row, workspaceId: 'wrong' } : row,
      }
      return {}
    } }, 'notifications')
    const batch = await store.listDue(shard, now, 2)
    expect(queries).toBe(2)
    expect(batch.invalidCount).toBe(1)
    expect(batch.deliveries.map((item) => item.notification.eventId)).toEqual(['event-1'])
  })
  test('failed deliveries remain queryable using safe failure coordinates', async () => {
    const f = fixture()
    const { deliveries: [delivery] } = await f.store.listDue(shard, now, 2)
    if (!delivery) throw new Error('Expected delivery')
    await f.store.finish(delivery, 'random-reference', 'failed', undefined, 'SlackDeliveryRejected')
    expect(f.commands.at(-1)?.input).toMatchObject({
      ExpressionAttributeValues: { ':failedShard': shard.replace('slack#', 'slack-failed#'), ':next': row.slackNextAttemptAt },
    })
    const update = f.commands.at(-1)
    if (!(update instanceof UpdateCommand)) throw new Error('Expected update')
    expect(update.input.UpdateExpression).toContain('slackFailureReference = :token')
  })
})
