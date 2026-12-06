import { describe, expect, test } from 'bun:test'
import type { Context } from 'hono'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NotificationError,
  type NotificationItem,
  type NotificationClient,
} from '../../notifications'
import { createNotificationRouter } from './notification-router'

describe('createNotificationRouter', () => {
  test('saves Slack only for the authenticated recipient and rejects malformed opt-ins', async () => {
    const dependencies = createDependencies(1)
    const notifications: NotificationClient = {
      ...dependencies.getNotifications(),
      async savePreferences(input) {
        expect(input.workspaceId).toBe('workspace-token')
        expect(input.memberKey).toBe('member-token')
        expect(input.preferences.channels.slack).toBe(true)
        expect(Reflect.has(input.preferences, 'slackEnabledAt')).toBe(false)
        return { ...input.preferences, version: 1, slackEnabledAt: '2026-09-26T10:00:00.000Z' }
      },
    }
    const router = createNotificationRouter({ ...dependencies, getNotifications: () => notifications })
    for (const slack of [true, 'true', 1]) {
      const response = await router.request('/api/notification-preferences', {
        method: 'PUT', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...DEFAULT_NOTIFICATION_PREFERENCES, workspaceId: 'other-workspace', slackEnabledAt: '2000-01-01T00:00:00Z',
          channels: { ...DEFAULT_NOTIFICATION_PREFERENCES.channels, slack } }),
      })
      expect(response.status).toBe(slack === true ? 200 : 400)
      expect(await response.json()).not.toHaveProperty('slackEnabledAt')
    }
  })
  test('applies a bulk action to each notification of the recipient and reports the ones that failed', async () => {
    const dependencies = createDependencies(1)
    const updated: string[] = []
    const notifications: NotificationClient = {
      ...dependencies.getNotifications(),
      async update(input) {
        expect(input.workspaceId).toBe('workspace-token')
        expect(input.memberKey).toBe('member-token')
        expect(input.action).toBe('archive')
        expect(input.isVisible).toBeDefined()
        if (input.notificationId === 'gone') throw new NotificationError(404, 'NotificationNotFound', 'Notification was not found.')
        updated.push(input.notificationId)
        return {
          id: input.notificationId, eventId: `event-${input.notificationId}`, eventType: 'comment.created', reasons: [],
          occurredAt: '2026-11-22T00:00:00.000Z', state: 'archived', planningTargetRecordKey: 'internal',
          workloadMemberKey: 'member@example.com',
        } satisfies NotificationItem
      },
    }
    const router = createNotificationRouter({ ...dependencies, getNotifications: () => notifications })
    const response = await router.request('/api/notifications/bulk', {
      method: 'POST', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'archive', notificationIds: ['a', 'gone', 'b', 'a'] }),
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(updated.sort()).toEqual(['a', 'b'])
    expect(body.notifications.map((notification: { id: string }) => notification.id)).toEqual(['a', 'b'])
    expect(body.notifications[0]).not.toHaveProperty('planningTargetRecordKey')
    expect(body.notifications[0]).not.toHaveProperty('workloadMemberKey')
    expect(body.failures).toEqual([{ id: 'gone', status: 404, code: 'NotificationNotFound' }])
    expect(body.unreadCount).toBe(1)

    for (const invalid of [
      { action: 'snooze', notificationIds: ['a'] },
      { action: 'archive', notificationIds: [] },
      { action: 'archive', notificationIds: Array.from({ length: 51 }, (_, index) => `n-${index}`) },
      { action: 'archive', notificationIds: [1] },
    ]) {
      const rejected = await router.request('/api/notifications/bulk', {
        method: 'POST', headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify(invalid),
      })
      expect(rejected.status).toBe(400)
    }
    expect((await router.request('/api/notifications/bulk', { method: 'POST' })).status).toBe(401)
  })
  test('omits internal activation metadata from preference reads and reports deliverable transports', async () => {
    const dependencies = createDependencies(1)
    const router = createNotificationRouter({ ...dependencies, getNotifications: () => ({
      ...dependencies.getNotifications(),
      getPreferences: async () => ({
        ...DEFAULT_NOTIFICATION_PREFERENCES, slackEnabledAt: '2026-09-26T10:00:00.000Z',
        emailEnabledAt: '2026-09-26T10:00:00.000Z', pushEnabledAt: '2026-09-26T10:00:00.000Z',
      }),
    }) })
    const response = await router.request('/api/notification-preferences', { headers: { Authorization: 'Bearer token' } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ...DEFAULT_NOTIFICATION_PREFERENCES, transports: { email: false, push: false } })
    const configured = createNotificationRouter({ ...dependencies, getTransports: () => ({ email: true, push: false }) })
    const configuredResponse = await configured.request('/api/notification-preferences', { headers: { Authorization: 'Bearer token' } })
    expect(await configuredResponse.json()).toMatchObject({ transports: { email: true, push: false } })
  })
  test('keeps notification clients isolated between app instances', async () => {
    const first = createNotificationRouter(createDependencies(1))
    const second = createNotificationRouter(createDependencies(2))

    const [firstResponse, secondResponse] = await Promise.all([
      first.request('/api/notifications', {
        headers: { Authorization: 'Bearer first-token' },
      }),
      second.request('/api/notifications', {
        headers: { Authorization: 'Bearer second-token' },
      }),
    ])

    expect(firstResponse.status).toBe(200)
    expect(secondResponse.status).toBe(200)
    expect(await firstResponse.json()).toEqual({
      notifications: [],
      nextCursor: 'client-1',
      unreadCount: 1,
    })
    expect(await secondResponse.json()).toEqual({
      notifications: [],
      nextCursor: 'client-2',
      unreadCount: 2,
    })
  })

  test('preserves bearer authentication and action validation responses', async () => {
    const router = createNotificationRouter(createDependencies(1))
    const unauthorized = await router.request('/api/notifications')
    expect(unauthorized.status).toBe(401)
    expect(await unauthorized.json()).toEqual({
      message: 'Bearer token is required.',
    })

    const invalid = await router.request('/api/notifications/notification-1', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'invalid' }),
    })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({
      code: 'InvalidNotificationAction',
      message: 'Notification action is invalid.',
    })
  })

  test('does not expose Planning table keys in list or mutation responses', async () => {
    const notification: NotificationItem = {
      id: 'notification-1',
      eventId: 'event-1',
      eventType: 'planning-update.overdue',
      reasons: ['overdue'],
      planningTargetType: 'project',
      planningTargetId: 'project-1',
      planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#team-1#project-1',
      planningNextDueAt: '2026-08-12T00:00:00.000Z',
      planningNotificationKind: 'overdue',
      occurredAt: '2026-08-12T00:00:00.000Z',
      state: 'unread',
    }
    const dependencies = createDependencies(1)
    const notifications = {
      ...dependencies.getNotifications(),
      async list() {
        return { notifications: [notification] }
      },
      async update() {
        return notification
      },
    } satisfies NotificationClient
    const router = createNotificationRouter({
      ...dependencies,
      getNotifications: () => notifications,
    })

    const listResponse = await router.request('/api/notifications', {
      headers: { Authorization: 'Bearer token' },
    })
    expect(JSON.stringify(await listResponse.json())).not.toContain(
      'planningTargetRecordKey',
    )

    const updateResponse = await router.request('/api/notifications/notification-1', {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'mark-read' }),
    })
    expect(JSON.stringify(await updateResponse.json())).not.toContain(
      'planningTargetRecordKey',
    )
  })
})

function createDependencies(marker: number) {
  const notifications = {
    async list() {
      return {
        notifications: [],
        nextCursor: `client-${marker}`,
      }
    },
    async countUnread() {
      return marker
    },
    async update() {
      throw new Error('Unexpected update call.')
    },
    async markAllRead() {
      return marker
    },
    async getPreferences() {
      return DEFAULT_NOTIFICATION_PREFERENCES
    },
    async savePreferences() {
      return DEFAULT_NOTIFICATION_PREFERENCES
    },
  } satisfies NotificationClient

  return {
    getNotifications: () => notifications,
    async authenticate(accessToken: string) {
      return {
        directoryId: `workspace-${accessToken}`,
        userKey: `member-${accessToken}`,
      }
    },
    async createVisibilityFilter() {
      return async () => true
    },
    mapError(context: Context, error: unknown) {
      if (error instanceof NotificationError) {
        return context.json(
          { code: error.code, message: error.message },
          error.status === 400 ? 400 : 502,
        )
      }
      return context.json({ message: 'Notification data is unavailable.' }, 502)
    },
    async readJson(request: { json: () => Promise<unknown> }) {
      try {
        return await request.json()
      } catch {
        return undefined
      }
    },
  }
}
