import {
  createApiTestHarness,
} from './test-support/api-test-harness'
const {
  app,
  configureFakeProjectClients,
  createCollaborationStub,
  createCyclePlanningInput,
  createNotificationItem,
  createNotificationVisibilityProbe,
  getTestAppDependencies,
  resetTestApp,
  setTestAppDependencies,
} = createApiTestHarness()
import {
  TRIAGE_ENTRY_SCHEMA_VERSION,
  type EnterpriseRoleAssignment,
  type TriageEntry,
} from '@mukuroji/contracts'
import type { TriageCompositionClient } from '../app/composition/app-dependencies'
import type {
  NotificationClient,
  NotificationItem,
} from '../modules/notifications'
import { InMemoryEnterpriseIdentityClient } from '../modules/enterprise-identity/enterprise-identity'
import { ANALYTICS_REPORT_DELIVERED_EVENT_TYPE } from '../modules/analytics'
import { RequestIntakeError, type RequestIntakeClient } from '../modules/request-intake'
import type { RequestSubmission } from '@mukuroji/contracts'
import { InMemoryAnalyticsRepository } from '../modules/analytics/analytics'
import { createTriageCapabilities } from '../modules/triage'
import {
  afterEach,
  expect,
  test,
} from 'bun:test'

afterEach(() => {
  resetTestApp()
})

/** Stable instant used by Triage notification visibility fixtures. */
const TRIAGE_NOW = '2026-08-09T00:00:00.000Z'

/**
 * Creates a canonical Triage Entry for current-scope notification checks.
 *
 * @param id - Stable entry identifier.
 * @param overrides - Fields changed for the focused visibility scenario.
 * @returns A complete canonical Triage Entry.
 */
function createNotificationTriageEntry(
  id: string,
  overrides: Partial<TriageEntry> = {},
): TriageEntry {
  const permission = overrides.permission ?? {
    visibility: 'full',
    canReply: true,
    guestVisible: false,
    checkedAt: TRIAGE_NOW,
  }
  const state = overrides.state ?? 'pending'
  return {
    schemaVersion: TRIAGE_ENTRY_SCHEMA_VERSION,
    id,
    workspaceId: 'user#demo@example.com',
    source: {
      kind: 'chat',
      sourceId: `source-${id}`,
      provider: 'slack',
      containerId: 'channel-1',
      messageId: `message-${id}`,
    },
    sourcePreview: {
      title: `Triage ${id}`,
      body: 'Sensitive source body.',
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
    requester: { displayName: 'Requester', guest: true },
    receivedAt: TRIAGE_NOW,
    lastActivityAt: TRIAGE_NOW,
    state,
    routing: { reason: 'Matched a Team rule.', candidates: [] },
    teamId: 'core-team',
    projectId: 'project-a',
    ownerUserId: 'demo@example.com',
    permission,
    retention: { expiresAt: '2027-08-09T00:00:00.000Z' },
    capabilities: createTriageCapabilities({ state, permission }),
    events: [],
    revision: 1,
    createdAt: TRIAGE_NOW,
    updatedAt: TRIAGE_NOW,
    ...overrides,
  }
}

/**
 * Creates a read-focused Triage composition client for notification checks.
 *
 * @param entries - Canonical entries addressable by ID.
 * @returns A complete client whose unrelated operations fail fast.
 */
function createNotificationTriageClient(
  entries: ReadonlyMap<string, TriageEntry>,
): TriageCompositionClient {
  const unsupported = async () => {
    throw new Error('Unexpected Triage client call in notification visibility test.')
  }
  const getEntry = async (_workspaceId: string, _teamId: string, entryId: string) => {
    const entry = entries.get(entryId)
    if (!entry) {
      throw new Error(`Missing Triage notification fixture: ${entryId}`)
    }
    return entry
  }
  return {
    listEntries: unsupported,
    getEntry,
    getEntryForMutation: getEntry,
    applyAction: unsupported,
    getActionReceipt: unsupported,
    applyBulkAction: unsupported,
    getConfiguration: unsupported,
    getConfigurationUpdateReceipt: unsupported,
    updateConfiguration: unsupported,
    createManualHandoff: unsupported,
    createWebhookEntry: unsupported,
    listWorkItemSources: unsupported,
  }
}

test('serves permission-filtered notification timeline, state, and preference contracts', async () => {
  const projectCalls = configureFakeProjectClients(true, {
    detailAssigneeUserId: 'demo@example.com',
  })
  const notification = {
    id: 'opaque-notification-id',
    eventId: 'evt-1',
    eventType: 'work-item.updated',
    reasons: ['status-change'],
    title: 'Notification API',
    deepLink: '/teams/core-team/issues?issueId=notification-api',
    teamId: 'core-team',
    projectId: 'refero',
    issueId: 'notification-api',
    occurredAt: '2026-07-12T12:00:00.000Z',
    state: 'unread' as const,
  }
  const calls: {
    filter?: string
    action?: string
    savedPreferenceVersion?: number
  } = {}
  const notificationClient: NotificationClient = {
    async list(input) {
      calls.filter = input.filter
      expect(input.workspaceId).toBe('user#demo@example.com')
      expect(input.memberKey).toBe('demo@example.com')
      expect(await input.isVisible?.(notification)).toBe(true)
      expect(await input.isVisible?.({ ...notification, issueId: undefined, projectId: 'hidden-project' })).toBe(false)
      return { notifications: [notification], nextCursor: 'next-page' }
    },
    async countUnread() {
      return calls.action === 'mark-read' ? 0 : 1
    },
    async update(input) {
      calls.action = input.action
      return { ...notification, state: 'read', readAt: '2026-07-12T13:00:00.000Z' }
    },
    async markAllRead() {
      return 1
    },
    async getPreferences() {
      return {
        version: 0,
        channels: { inApp: true, email: false, push: false },
        frequency: 'instant',
        quietHours: { enabled: false, start: '22:00', end: '07:00', timeZone: 'UTC' },
      }
    },
    async savePreferences(input) {
      calls.savedPreferenceVersion = input.preferences.version
      return {
        ...input.preferences,
        version: input.preferences.version + 1,
        updatedAt: '2026-07-12T13:00:00.000Z',
      }
    },
  }
  setTestAppDependencies({ notifications: notificationClient })
  const headers = {
    Authorization: 'Bearer test-token',
    'Content-Type': 'application/json',
  }

  const listResponse = await app.request('/api/notifications?filter=unread&limit=20', { headers })
  expect(listResponse.status).toBe(200)
  expect(await listResponse.json()).toMatchObject({
    notifications: [{ id: 'opaque-notification-id', state: 'unread' }],
    nextCursor: 'next-page',
    unreadCount: 1,
  })
  expect(calls.filter).toBe('unread')
  expect(projectCalls.directoryReads).toContainEqual({
    directoryId: 'user#demo@example.com',
    locale: 'ja',
    consistentRead: true,
  })

  const updateResponse = await app.request('/api/notifications/opaque-notification-id', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ action: 'mark-read' }),
  })
  expect(updateResponse.status).toBe(200)
  expect(await updateResponse.json()).toMatchObject({ state: 'read' })
  expect(calls.action).toBe('mark-read')

  const preferenceResponse = await app.request('/api/notification-preferences', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      version: 0,
      channels: { inApp: true, email: true, push: false },
      frequency: 'daily',
      quietHours: { enabled: true, start: '22:00', end: '07:00', timeZone: 'Asia/Tokyo' },
    }),
  })
  expect(preferenceResponse.status).toBe(200)
  expect(await preferenceResponse.json()).toMatchObject({ version: 1, frequency: 'daily' })
  expect(calls.savedPreferenceVersion).toBe(0)
})

test('hides a notification after its Work Item moves to an inaccessible project', async () => {
  configureFakeProjectClients(true, {
    detailAssignedProjectId: 'private-project',
    detailAssigneeUserId: 'demo@example.com',
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
    teamProjects: [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'private-project', name: 'Private', tone: 'purple' },
    ],
  })
  const notification = {
    id: 'opaque-notification-id',
    eventId: 'evt-1',
    eventType: 'work-item.updated',
    reasons: ['status-change'],
    teamId: 'core-team',
    projectId: 'refero',
    issueId: 'moved-item',
    occurredAt: '2026-07-12T12:00:00.000Z',
    state: 'unread' as const,
  }
  let currentlyVisible = true
  const notificationClient = {
    async list(input) {
      currentlyVisible = await input.isVisible?.(notification) ?? true
      return { notifications: currentlyVisible ? [notification] : [] }
    },
    async countUnread(input) {
      return await input.isVisible?.(notification) ? 1 : 0
    },
    async update() {
      return notification
    },
    async markAllRead() {
      return 0
    },
    async getPreferences() {
      return {
        version: 0,
        channels: { inApp: true, email: false, push: false },
        frequency: 'instant' as const,
        quietHours: { enabled: false, start: '22:00', end: '07:00', timeZone: 'UTC' },
      }
    },
    async savePreferences(input) {
      return input.preferences
    },
  } as NotificationClient
  setTestAppDependencies({ notifications: notificationClient })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(currentlyVisible).toBe(false)
  expect(notification.projectId).toBe('private-project')
  expect(await response.json()).toMatchObject({ notifications: [], unreadCount: 0 })
})

test('rechecks Triage Project scope and redacts denied or retained source content', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ projectId: 'project-a', role: 'viewer' }],
    teamProjects: [
      { id: 'project-a', name: 'Project A', tone: 'blue' },
      { id: 'project-b', name: 'Project B', tone: 'purple' },
    ],
  })
  const moved = createNotificationTriageEntry('triage-moved', {
    projectId: 'project-b',
    sourcePreview: {
      title: 'CURRENT_PRIVATE_TRIAGE_TITLE',
      body: 'CURRENT_PRIVATE_TRIAGE_BODY',
      attachmentCount: 0,
      commentCount: 0,
      watcherCount: 0,
      sanitized: true,
      truncated: false,
    },
  })
  const deniedPermission = {
    visibility: 'denied',
    canReply: false,
    guestVisible: false,
    checkedAt: TRIAGE_NOW,
  } satisfies TriageEntry['permission']
  const denied = createNotificationTriageEntry('triage-denied', {
    permission: deniedPermission,
    sourcePreview: {
      title: 'CURRENT_DENIED_TRIAGE_TITLE',
      body: 'CURRENT_DENIED_TRIAGE_BODY',
      attachmentCount: 1,
      commentCount: 1,
      watcherCount: 1,
      sanitized: true,
      truncated: false,
    },
    capabilities: createTriageCapabilities({
      state: 'pending',
      permission: deniedPermission,
    }),
  })
  const retained = createNotificationTriageEntry('triage-retained', {
    ownerUserId: 'DEMO@EXAMPLE.COM',
    sourcePreview: {
      title: 'CURRENT_RETAINED_TRIAGE_TITLE',
      body: 'CURRENT_RETAINED_TRIAGE_BODY',
      attachmentCount: 1,
      commentCount: 1,
      watcherCount: 1,
      sanitized: true,
      truncated: false,
    },
    retention: {
      expiresAt: '2026-08-08T00:00:00.000Z',
      redactedAt: TRIAGE_NOW,
    },
  })
  const staleOwner = createNotificationTriageEntry('triage-stale-owner', {
    ownerUserId: 'new-owner@example.com',
  })
  const escalatedToAnotherMember = createNotificationTriageEntry(
    'triage-escalation-recipient',
    { ownerUserId: 'queue-owner@example.com' },
  )
  const movedNotification = createNotificationItem({
    id: 'triage-moved-notification',
    issueId: undefined,
    triageEntryId: moved.id,
    projectId: 'project-a',
    reasons: ['triage-sla'],
    title: 'HISTORICAL_MOVED_TRIAGE_TITLE',
    summary: 'HISTORICAL_MOVED_TRIAGE_SUMMARY',
  })
  const deniedNotification = createNotificationItem({
    id: 'triage-denied-notification',
    issueId: undefined,
    triageEntryId: denied.id,
    projectId: 'project-a',
    reasons: ['triage-sla'],
    title: 'HISTORICAL_DENIED_TRIAGE_TITLE',
    summary: 'HISTORICAL_DENIED_TRIAGE_SUMMARY',
  })
  const retainedNotification = createNotificationItem({
    id: 'triage-retained-notification',
    issueId: undefined,
    triageEntryId: retained.id,
    projectId: 'project-a',
    reasons: ['triage-sla'],
    title: 'HISTORICAL_RETAINED_TRIAGE_TITLE',
    summary: 'HISTORICAL_RETAINED_TRIAGE_SUMMARY',
  })
  const staleOwnerNotification = createNotificationItem({
    id: 'triage-stale-owner-notification',
    issueId: undefined,
    triageEntryId: staleOwner.id,
    projectId: 'project-a',
    reasons: ['triage-assignment'],
  })
  const escalationRecipientNotification = createNotificationItem({
    id: 'triage-escalation-recipient-notification',
    issueId: undefined,
    triageEntryId: escalatedToAnotherMember.id,
    projectId: 'project-a',
    reasons: ['triage-escalation'],
  })
  const probe = createNotificationVisibilityProbe([
    movedNotification,
    deniedNotification,
    retainedNotification,
    staleOwnerNotification,
    escalationRecipientNotification,
  ])
  setTestAppDependencies({
    notifications: probe.client,
    triage: createNotificationTriageClient(new Map([
      [moved.id, moved],
      [denied.id, denied],
      [retained.id, retained],
      [staleOwner.id, staleOwner],
      [escalatedToAnotherMember.id, escalatedToAnotherMember],
    ])),
  })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })
  const body: unknown = await response.json()
  const serializedBody = JSON.stringify(body)

  expect(response.status).toBe(200)
  expect(probe.visibility.get(movedNotification.id)).toBe(false)
  expect(probe.visibility.get(deniedNotification.id)).toBe(true)
  expect(probe.visibility.get(retainedNotification.id)).toBe(true)
  expect(probe.visibility.get(staleOwnerNotification.id)).toBe(false)
  expect(probe.visibility.get(escalationRecipientNotification.id)).toBe(true)
  expect(body).toMatchObject({
    notifications: [
      { id: deniedNotification.id, title: 'Restricted source' },
      { id: retainedNotification.id, title: 'Restricted source' },
      { id: escalationRecipientNotification.id },
    ],
    unreadCount: 3,
  })
  for (const secretMarker of [
    'CURRENT_PRIVATE_TRIAGE',
    'HISTORICAL_MOVED_TRIAGE',
    'CURRENT_DENIED_TRIAGE',
    'HISTORICAL_DENIED_TRIAGE',
    'CURRENT_RETAINED_TRIAGE',
    'HISTORICAL_RETAINED_TRIAGE',
  ]) {
    expect(serializedBody).not.toContain(secretMarker)
  }
})

test('keeps a shared-project notification visible under every active owner Team', async () => {
  configureFakeProjectClients(true, {
    detailAssignedProjectId: 'shared-launch',
    detailAssigneeUserId: 'demo@example.com',
    projectAccesses: [{ projectId: 'shared-launch', role: 'viewer' }],
    teamProjects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    additionalTeams: [{
      id: 'design-team',
      name: 'Design Team',
      projects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    }],
  })
  const coreNotification = createNotificationItem({
    id: 'shared-project-core-notification',
    issueId: 'shared-project-core-item',
    projectId: 'shared-launch',
    reasons: ['watcher'],
  })
  const designNotification = createNotificationItem({
    id: 'shared-project-design-notification',
    issueId: 'shared-project-design-item',
    projectId: 'shared-launch',
    reasons: ['watcher'],
    teamId: 'design-team',
  })
  const probe = createNotificationVisibilityProbe([coreNotification, designNotification])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility.get(coreNotification.id)).toBe(true)
  expect(probe.visibility.get(designNotification.id)).toBe(true)
  expect(await response.json()).toMatchObject({
    notifications: [{ id: coreNotification.id }, { id: designNotification.id }],
    unreadCount: 2,
  })
})

test('hides stale assignee-only notifications after Work Item reassignment', async () => {
  configureFakeProjectClients(true, {
    detailAssigneeUserId: 'sato@example.com',
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
  })
  const staleAssignment = createNotificationItem({
    id: 'stale-assignment',
    reasons: ['assignment'],
  })
  const staleDue = createNotificationItem({
    id: 'stale-due',
    reasons: ['due'],
  })
  const retainedMention = createNotificationItem({
    id: 'retained-mention',
    reasons: ['assignment', 'mention'],
  })
  const probe = createNotificationVisibilityProbe([staleAssignment, staleDue, retainedMention])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility.get(staleAssignment.id)).toBe(false)
  expect(probe.visibility.get(staleDue.id)).toBe(false)
  expect(probe.visibility.get(retainedMention.id)).toBe(true)
  expect(await response.json()).toMatchObject({
    notifications: [{ id: retainedMention.id }],
    unreadCount: 1,
  })
})

test('revalidates current Planning cadence, recipient, occurrence, kind, and Project ACL', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [
      { projectId: 'refero', role: 'member' },
      { projectId: 'handoff', role: 'member' },
    ],
    teamProjects: [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'handoff', name: 'Handoff', tone: 'green' },
      { id: 'private-project', name: 'Private', tone: 'purple' },
    ],
  })
  const planning = getTestAppDependencies().workItems.planning
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  await planning.configureUpdateCadence('user#demo@example.com', {
    target: { type: 'project', teamId: 'core-team', projectId: 'refero' },
    cadence: {
      updateOwnerMemberKey: 'demo@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'Asia/Tokyo',
      nextDueAt,
      reminderHoursBefore: 24,
      escalationHoursAfter: 12,
      escalationMemberKey: 'sato@example.com',
    },
    expectedRevision: 0,
  }, { workItems: [] })
  await planning.configureUpdateCadence('user#demo@example.com', {
    target: { type: 'project', teamId: 'core-team', projectId: 'private-project' },
    cadence: {
      updateOwnerMemberKey: 'demo@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 1,
  }, { workItems: [] })
  await planning.configureUpdateCadence('user#demo@example.com', {
    target: { type: 'project', teamId: 'core-team', projectId: 'handoff' },
    cadence: {
      updateOwnerMemberKey: 'sato@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 2,
  }, { workItems: [] })

  const current = createNotificationItem({
    id: 'planning-current',
    eventType: 'planning-update.overdue',
    reasons: ['overdue'],
    issueId: undefined,
    planningTargetType: 'project',
    planningTargetId: 'refero',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#refero',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'overdue',
  })
  const staleOccurrence = createNotificationItem({
    ...current,
    id: 'planning-stale-occurrence',
    planningNextDueAt: '2026-08-17T00:00:00.000Z',
  })
  const mismatchedKind = createNotificationItem({
    ...current,
    id: 'planning-mismatched-kind',
    eventType: 'planning-update.reminder',
  })
  const wrongEscalationRecipient = createNotificationItem({
    ...current,
    id: 'planning-wrong-escalation-recipient',
    eventType: 'planning-update.escalation',
    reasons: ['escalation'],
    planningNotificationKind: 'escalation',
  })
  const staleOwner = createNotificationItem({
    ...current,
    id: 'planning-stale-owner',
    projectId: 'handoff',
    planningTargetId: 'handoff',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#handoff',
  })
  const inaccessibleProject = createNotificationItem({
    ...current,
    id: 'planning-inaccessible-project',
    projectId: 'private-project',
    planningTargetId: 'private-project',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#private-project',
  })
  const probe = createNotificationVisibilityProbe([
    current,
    staleOccurrence,
    mismatchedKind,
    wrongEscalationRecipient,
    staleOwner,
    inaccessibleProject,
  ])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [current.id, true],
    [staleOccurrence.id, false],
    [mismatchedKind.id, false],
    [wrongEscalationRecipient.id, false],
    [staleOwner.id, false],
    [inaccessibleProject.id, false],
  ]))
  expect(await response.json()).toMatchObject({
    notifications: [{ id: current.id }],
    unreadCount: 1,
  })
})

test('hides stored Planning reminders and overdue notifications after a viewer downgrade', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ teamId: 'core-team', projectId: 'refero', role: 'viewer' }],
  })
  const planning = getTestAppDependencies().workItems.planning
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  await planning.configureUpdateCadence('user#demo@example.com', {
    target: { type: 'project', teamId: 'core-team', projectId: 'refero' },
    cadence: {
      updateOwnerMemberKey: 'demo@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 0,
  }, { workItems: [] })
  const reminder = createNotificationItem({
    id: 'planning-downgraded-reminder',
    eventType: 'planning-update.reminder',
    reasons: ['reminder'],
    issueId: undefined,
    planningTargetType: 'project',
    planningTargetId: 'refero',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#refero',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'reminder',
  })
  const overdue = createNotificationItem({
    ...reminder,
    id: 'planning-downgraded-overdue',
    eventType: 'planning-update.overdue',
    reasons: ['overdue'],
    planningNotificationKind: 'overdue',
  })
  const probe = createNotificationVisibilityProbe([reminder, overdue])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [reminder.id, false],
    [overdue.id, false],
  ]))
  expect(await response.json()).toMatchObject({ notifications: [], unreadCount: 0 })
})

test('shows Planning cadence notifications for an Enterprise-managed Project member', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [],
    teamProjects: [{ id: 'refero', name: 'Refero', tone: 'blue' }],
  })
  const identity = new InMemoryEnterpriseIdentityClient()
  const assignment: EnterpriseRoleAssignment = {
    workspaceId: 'user#demo@example.com',
    assignmentId: 'notification-project-member',
    principalKind: 'member',
    principalId: 'demo@example.com',
    roleId: 'project:member',
    scope: {
      workspaceId: 'user#demo@example.com',
      kind: 'project',
      targetId: 'refero',
    },
    source: 'direct',
  }
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (workspaceId) => {
    const snapshot = await readSnapshot(workspaceId)
    return {
      ...snapshot,
      roleAssignments: [assignment],
    }
  }
  const planning = getTestAppDependencies().workItems.planning
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  await planning.configureUpdateCadence('user#demo@example.com', {
    target: { type: 'project', teamId: 'core-team', projectId: 'refero' },
    cadence: {
      updateOwnerMemberKey: 'demo@example.com',
      escalationHoursAfter: 4,
      escalationMemberKey: 'demo@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 0,
  }, { workItems: [] })
  const reminder = createNotificationItem({
    id: 'enterprise-planning-reminder',
    eventType: 'planning-update.reminder',
    reasons: ['reminder'],
    issueId: undefined,
    planningTargetType: 'project',
    planningTargetId: 'refero',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#refero',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'reminder',
  })
  const escalation = createNotificationItem({
    ...reminder,
    id: 'enterprise-planning-escalation',
    eventType: 'planning-update.escalation',
    reasons: ['escalation'],
    planningNotificationKind: 'escalation',
  })
  const probe = createNotificationVisibilityProbe([reminder, escalation])
  setTestAppDependencies({
    enterpriseIdentity: identity,
    notifications: probe.client,
  })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [reminder.id, true],
    [escalation.id, true],
  ]))
  expect(await response.json()).toMatchObject({
    notifications: [{ id: reminder.id }, { id: escalation.id }],
    unreadCount: 2,
  })
})

test('does not reuse an unrelated Enterprise Project permission for notifications', async () => {
  configureFakeProjectClients(true, {
    detailAssignedProjectId: 'refero',
    detailAssigneeUserId: 'demo@example.com',
    projectAccesses: [],
    teamProjects: [{ id: 'refero', name: 'Refero', tone: 'blue' }],
  })
  const identity = new InMemoryEnterpriseIdentityClient()
  const workspaceId = 'user#demo@example.com'
  await identity.putCustomRole({
    workspaceId,
    roleId: 'custom:files-only',
    name: 'Files only',
    permissions: ['files.read'],
    guestAssignable: false,
    revision: 1,
    createdAt: '2026-08-09T00:00:00.000Z',
    updatedAt: '2026-08-09T00:00:00.000Z',
  })
  const assignment: EnterpriseRoleAssignment = {
    workspaceId,
    assignmentId: 'notification-files-only',
    principalKind: 'member',
    principalId: 'demo@example.com',
    roleId: 'custom:files-only',
    scope: {
      workspaceId,
      kind: 'project',
      targetId: 'refero',
      parentTeamId: 'core-team',
    },
    source: 'direct',
  }
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (currentWorkspaceId) => {
    const snapshot = await readSnapshot(currentWorkspaceId)
    return {
      ...snapshot,
      roleAssignments: [assignment],
    }
  }
  const planning = getTestAppDependencies().workItems.planning
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  await planning.configureUpdateCadence(workspaceId, {
    target: { type: 'project', teamId: 'core-team', projectId: 'refero' },
    cadence: {
      updateOwnerMemberKey: 'demo@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 0,
  }, { workItems: [] })
  const planningNotification = createNotificationItem({
    id: 'files-only-planning-notification',
    eventType: 'planning-update.escalation',
    reasons: ['escalation'],
    issueId: undefined,
    planningTargetType: 'project',
    planningTargetId: 'refero',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#refero',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'escalation',
  })
  const workItemNotification = createNotificationItem({
    id: 'files-only-work-item-notification',
    eventType: 'work-item.updated',
    reasons: ['status-change'],
    issueId: 'notification-files-only',
    projectId: 'refero',
  })
  const probe = createNotificationVisibilityProbe([
    planningNotification,
    workItemNotification,
  ])
  setTestAppDependencies({
    enterpriseIdentity: identity,
    notifications: probe.client,
  })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [planningNotification.id, false],
    [workItemNotification.id, false],
  ]))
  expect(await response.json()).toMatchObject({
    notifications: [],
    unreadCount: 0,
  })
})

test('does not use a Project-only notification permission without an unambiguous owner Team', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [],
    teamProjects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    additionalTeams: [{
      id: 'design-team',
      name: 'Design Team',
      projects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    }],
  })
  const identity = new InMemoryEnterpriseIdentityClient()
  const workspaceId = 'user#demo@example.com'
  const assignment: EnterpriseRoleAssignment = {
    workspaceId,
    assignmentId: 'notification-shared-project-reader',
    principalKind: 'member',
    principalId: 'demo@example.com',
    roleId: 'project:member',
    scope: {
      workspaceId,
      kind: 'project',
      targetId: 'shared-launch',
      parentTeamId: 'core-team',
    },
    source: 'direct',
  }
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (currentWorkspaceId) => {
    const snapshot = await readSnapshot(currentWorkspaceId)
    return {
      ...snapshot,
      roleAssignments: [assignment],
    }
  }
  const notification = createNotificationItem({
    id: 'ambiguous-project-notification',
    teamId: undefined,
    projectId: 'shared-launch',
    issueId: undefined,
  })
  const probe = createNotificationVisibilityProbe([notification])
  setTestAppDependencies({
    enterpriseIdentity: identity,
    notifications: probe.client,
  })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility.get(notification.id)).toBe(false)
  expect(await response.json()).toMatchObject({
    notifications: [],
    unreadCount: 0,
  })
})

test('denies a Team-qualified Planning Project notification for an inaccessible duplicate ID', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{
      teamId: 'core-team',
      projectId: 'shared-launch',
      role: 'member',
    }],
    teamProjects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    additionalTeams: [{
      id: 'design-team',
      name: 'Design Team',
      projects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    }],
  })
  const planning = getTestAppDependencies().workItems.planning
  const workspaceId = 'user#demo@example.com'
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  for (const [revision, teamId] of ['core-team', 'design-team'].entries()) {
    await planning.configureUpdateCadence(workspaceId, {
      target: { type: 'project', teamId, projectId: 'shared-launch' },
      cadence: {
        updateOwnerMemberKey: 'demo@example.com',
        cadence: { unit: 'week', count: 1 },
        timeZone: 'UTC',
        nextDueAt,
        reminderHoursBefore: 24,
      },
      expectedRevision: revision,
    }, { workItems: [] })
  }
  const coreNotification = createNotificationItem({
    id: 'planning-shared-core',
    eventType: 'planning-update.overdue',
    reasons: ['overdue'],
    issueId: undefined,
    projectId: 'shared-launch',
    planningTargetType: 'project',
    planningTargetId: 'shared-launch',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#shared-launch',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'overdue',
  })
  const designNotification = createNotificationItem({
    ...coreNotification,
    id: 'planning-shared-design',
    teamId: 'design-team',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#design-team#shared-launch',
  })
  const probe = createNotificationVisibilityProbe([coreNotification, designNotification])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility.get(coreNotification.id)).toBe(true)
  expect(probe.visibility.get(designNotification.id)).toBe(false)
  expect(await response.json()).toMatchObject({
    notifications: [{ id: coreNotification.id }],
    unreadCount: 1,
  })
})

test('denies a Team-scoped Initiative notification through a duplicate Project ID', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{
      teamId: 'core-team',
      projectId: 'shared-launch',
      role: 'member',
    }],
    teamProjects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    additionalTeams: [{
      id: 'design-team',
      name: 'Design Team',
      projects: [{ id: 'shared-launch', name: 'Shared launch', tone: 'green' }],
    }],
  })
  const planning = getTestAppDependencies().workItems.planning
  const workspaceId = 'user#demo@example.com'
  let revision = 0
  for (const teamId of ['core-team', 'design-team']) {
    await planning.create(workspaceId, {
      ...createCyclePlanningInput(`${teamId}-portfolio`, revision),
      type: 'portfolio',
      teamId,
      projectId: undefined,
      cadence: undefined,
      capacity: undefined,
      carryOverPolicy: undefined,
    }, { workItems: [] })
    revision += 1
    await planning.create(workspaceId, {
      ...createCyclePlanningInput(`${teamId}-roadmap`, revision),
      type: 'roadmap',
      parentId: `${teamId}-portfolio`,
      teamId,
      projectId: undefined,
      cadence: undefined,
      capacity: undefined,
      carryOverPolicy: undefined,
    }, { workItems: [] })
    revision += 1
    await planning.create(workspaceId, {
      ...createCyclePlanningInput(`${teamId}-initiative`, revision),
      type: 'initiative',
      parentId: `${teamId}-roadmap`,
      teamId,
      projectId: undefined,
      cadence: undefined,
      capacity: undefined,
      carryOverPolicy: undefined,
    }, { workItems: [] })
    revision += 1
  }
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  for (const teamId of ['core-team', 'design-team']) {
    await planning.configureUpdateCadence(workspaceId, {
      target: { type: 'initiative', entityId: `${teamId}-initiative` },
      cadence: {
        updateOwnerMemberKey: 'demo@example.com',
        cadence: { unit: 'week', count: 1 },
        timeZone: 'UTC',
        nextDueAt,
        reminderHoursBefore: 24,
      },
      expectedRevision: revision,
    }, { workItems: [] })
    revision += 1
  }
  const coreNotification = createNotificationItem({
    id: 'planning-team-initiative-core',
    eventType: 'planning-update.overdue',
    reasons: ['overdue'],
    issueId: undefined,
    projectId: undefined,
    planningTargetType: 'initiative',
    planningTargetId: 'core-team-initiative',
    planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#core-team-initiative',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'overdue',
  })
  const designNotification = createNotificationItem({
    ...coreNotification,
    id: 'planning-team-initiative-design',
    teamId: 'design-team',
    planningTargetId: 'design-team-initiative',
    planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#design-team-initiative',
  })
  const probe = createNotificationVisibilityProbe([coreNotification, designNotification])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility.get(coreNotification.id)).toBe(true)
  expect(probe.visibility.get(designNotification.id)).toBe(false)
  expect(await response.json()).toMatchObject({
    notifications: [{ id: coreNotification.id }],
    unreadCount: 1,
  })
})

test('shows Planning notifications only for the current qualified target watcher', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ teamId: 'core-team', projectId: 'refero', role: 'viewer' }],
  })
  const planning = getTestAppDependencies().workItems.planning
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  await planning.configureUpdateCadence('user#demo@example.com', {
    target: { type: 'project', teamId: 'core-team', projectId: 'refero' },
    cadence: {
      updateOwnerMemberKey: 'sato@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 0,
  }, { workItems: [] })
  const targetWatcher = createNotificationItem({
    id: 'planning-target-watcher',
    eventType: 'planning-update.overdue',
    reasons: ['watcher'],
    issueId: undefined,
    planningTargetType: 'project',
    planningTargetId: 'refero',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#refero',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'overdue',
  })
  const projectWatcher = createNotificationItem({
    ...targetWatcher,
    id: 'planning-project-watcher',
    reasons: ['project-watcher'],
  })
  const probe = createNotificationVisibilityProbe([targetWatcher, projectWatcher])
  const watcherReads: string[] = []
  let subscribed = true
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getWatcherState(input) {
        watcherReads.push(input.entityKey)
        return {
          subscribed,
          explicit: subscribed,
          automatic: false,
          reasons: subscribed ? ['manual'] : [],
          watcherCount: subscribed ? 1 : 0,
        }
      },
    }),
    notifications: probe.client,
  })

  const subscribedResponse = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(subscribedResponse.status).toBe(200)
  expect(await subscribedResponse.json()).toMatchObject({
    notifications: [{ id: targetWatcher.id }],
    unreadCount: 1,
  })
  expect(probe.visibility.get(projectWatcher.id)).toBe(false)

  subscribed = false
  const unsubscribedResponse = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })
  expect(unsubscribedResponse.status).toBe(200)
  expect(await unsubscribedResponse.json()).toMatchObject({ notifications: [], unreadCount: 0 })
  expect(watcherReads).toEqual([
    'user#demo@example.com#planning-update#project/core-team/refero',
    'user#demo@example.com#planning-update#project/core-team/refero',
  ])
})

test('hides an existing Planning notification after its Initiative is archived', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
  })
  const planning = getTestAppDependencies().workItems.planning
  const workspaceId = 'user#demo@example.com'
  await planning.create(workspaceId, {
    ...createCyclePlanningInput('initiative-parent-portfolio', 0),
    type: 'portfolio',
    teamId: undefined,
    projectId: undefined,
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, { workItems: [] })
  await planning.create(workspaceId, {
    ...createCyclePlanningInput('initiative-parent-roadmap', 1),
    type: 'roadmap',
    parentId: 'initiative-parent-portfolio',
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, { workItems: [] })
  await planning.create(workspaceId, {
    ...createCyclePlanningInput('archived-initiative', 2),
    type: 'initiative',
    parentId: 'initiative-parent-roadmap',
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, { workItems: [] })
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  await planning.configureUpdateCadence(workspaceId, {
    target: { type: 'initiative', entityId: 'archived-initiative' },
    cadence: {
      updateOwnerMemberKey: 'demo@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 3,
  }, { workItems: [] })
  await planning.archive(
    workspaceId,
    'archived-initiative',
    { expectedRevision: 4 },
    { workItems: [] },
  )
  const archived = createNotificationItem({
    id: 'planning-archived-initiative',
    eventType: 'planning-update.overdue',
    reasons: ['overdue'],
    issueId: undefined,
    planningTargetType: 'initiative',
    planningTargetId: 'archived-initiative',
    planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#archived-initiative',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'overdue',
  })
  const probe = createNotificationVisibilityProbe([archived])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility.get(archived.id)).toBe(false)
  expect(await response.json()).toMatchObject({ notifications: [], unreadCount: 0 })
})

test('shows Planning update publish and comment notifications only for readable current targets', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
    teamProjects: [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'private-project', name: 'Private', tone: 'purple' },
    ],
  })
  const planning = getTestAppDependencies().workItems.planning
  const workspaceId = 'user#demo@example.com'
  let revision = 0
  for (const projectId of ['refero', 'private-project']) {
    await planning.configureUpdateCadence(workspaceId, {
      target: { type: 'project', teamId: 'core-team', projectId },
      cadence: {
        updateOwnerMemberKey: 'sato@example.com',
        cadence: { unit: 'week', count: 1 },
        timeZone: 'UTC',
        nextDueAt: '2026-08-10T00:00:00.000Z',
        reminderHoursBefore: 24,
      },
      expectedRevision: revision,
    }, { workItems: [] })
    revision += 1
  }
  const published = createNotificationItem({
    id: 'planning-published-member',
    eventType: 'planning-update.published',
    reasons: ['project-member'],
    issueId: undefined,
    planningTargetType: 'project',
    planningTargetId: 'refero',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#refero',
  })
  const mentioned = createNotificationItem({
    ...published,
    id: 'planning-comment-mention',
    eventType: 'planning-update.commented',
    reasons: ['mention'],
  })
  const unsubscribedWatcher = createNotificationItem({
    ...mentioned,
    id: 'planning-comment-unsubscribed-watcher',
    reasons: ['watcher'],
  })
  const inaccessible = createNotificationItem({
    ...published,
    id: 'planning-degraded-inaccessible',
    eventType: 'planning-update.health-degraded',
    reasons: ['update-owner'],
    projectId: 'private-project',
    planningTargetId: 'private-project',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#private-project',
  })
  const missingTarget = createNotificationItem({
    ...published,
    id: 'planning-published-missing-target',
    projectId: 'handoff',
    planningTargetId: 'handoff',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#handoff',
  })
  const forgedRecordKey = createNotificationItem({
    ...published,
    id: 'planning-published-forged-record-key',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#private-project',
  })
  const probe = createNotificationVisibilityProbe([
    published,
    mentioned,
    unsubscribedWatcher,
    inaccessible,
    missingTarget,
    forgedRecordKey,
  ])
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getWatcherState() {
        return { subscribed: false, explicit: false, automatic: false, reasons: [], watcherCount: 0 }
      },
    }),
    notifications: probe.client,
  })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [published.id, true],
    [mentioned.id, true],
    [unsubscribedWatcher.id, false],
    [inaccessible.id, false],
    [missingTarget.id, false],
    [forgedRecordKey.id, false],
  ]))
  expect(await response.json()).toMatchObject({
    notifications: [{ id: published.id }, { id: mentioned.id }],
    unreadCount: 2,
  })
})

test('shows a Milestone notification only to a current watcher who can read the current Milestone', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
    teamProjects: [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'private-project', name: 'Private', tone: 'purple' },
    ],
  })
  const planning = getTestAppDependencies().workItems.planning
  const workspaceId = 'user#demo@example.com'
  let revision = 0
  for (const [id, type, parentId, projectId] of [
    ['milestone-portfolio', 'portfolio', undefined, undefined],
    ['milestone-roadmap', 'roadmap', 'milestone-portfolio', undefined],
    ['refero-phase', 'phase', 'milestone-roadmap', 'refero'],
    ['private-phase', 'phase', 'milestone-roadmap', 'private-project'],
  ] as const) {
    await planning.create(workspaceId, {
      ...createCyclePlanningInput(id, revision),
      type,
      ...(parentId ? { parentId } : {}),
      ...(projectId ? { projectId } : { teamId: undefined, projectId: undefined }),
      cadence: undefined,
      capacity: undefined,
      carryOverPolicy: undefined,
    }, { workItems: [] })
    revision += 1
  }
  for (const [id, projectId, archived] of [
    ['refero-milestone', 'refero', false],
    // Visible and current, so only the missing watch hides its notification.
    ['other-milestone', 'refero', false],
    ['private-milestone', 'private-project', false],
    ['archived-milestone', 'refero', true],
  ] as const) {
    await planning.create(workspaceId, {
      ...createCyclePlanningInput(id, revision),
      type: 'milestone',
      parentId: projectId === 'refero' ? 'refero-phase' : 'private-phase',
      projectId,
      cadence: undefined,
      capacity: undefined,
      carryOverPolicy: undefined,
      baseline: { startDate: '2026-08-14', endDate: '2026-08-14' },
      forecast: { startDate: '2026-08-14', endDate: '2026-08-14' },
    }, { workItems: [] })
    revision += 1
    if (archived) {
      await planning.archive(workspaceId, id, { expectedRevision: revision }, { workItems: [] })
      revision += 1
    }
  }
  const completed = createNotificationItem({
    id: 'milestone-completed',
    eventType: 'planning-entity.milestone-completed',
    reasons: ['watcher'],
    issueId: undefined,
    entityId: 'refero-milestone',
    teamId: 'core-team',
    projectId: 'refero',
  })
  const notWatching = createNotificationItem({
    ...completed,
    id: 'milestone-not-watching',
    eventType: 'planning-entity.milestone-rescheduled',
    entityId: 'other-milestone',
  })
  const inaccessible = createNotificationItem({
    ...completed,
    id: 'milestone-inaccessible',
    entityId: 'private-milestone',
    projectId: 'private-project',
  })
  const moved = createNotificationItem({
    ...completed,
    id: 'milestone-moved',
    projectId: 'private-project',
  })
  const archived = createNotificationItem({
    ...completed,
    id: 'milestone-archived',
    entityId: 'archived-milestone',
  })
  const probe = createNotificationVisibilityProbe([completed, notWatching, inaccessible, moved, archived])
  setTestAppDependencies({
    collaboration: createCollaborationStub({
      async getWatcherState(input) {
        const subscribed = input.entityKey !== `${workspaceId}#planning-entity#other-milestone`
        return { subscribed, explicit: subscribed, automatic: false, reasons: subscribed ? ['manual'] : [], watcherCount: 1 }
      },
    }),
    notifications: probe.client,
  })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [completed.id, true],
    [notWatching.id, false],
    [inaccessible.id, false],
    [moved.id, false],
    [archived.id, false],
  ]))
})

test('requires both the captured and current Initiative scope for Planning update comments', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [
      { projectId: 'refero', role: 'viewer' },
      { projectId: 'handoff', role: 'viewer' },
    ],
    teamProjects: [
      { id: 'refero', name: 'Refero', tone: 'blue' },
      { id: 'handoff', name: 'Handoff', tone: 'green' },
      { id: 'private-project', name: 'Private', tone: 'purple' },
    ],
  })
  const planning = getTestAppDependencies().workItems.planning
  const workspaceId = 'user#demo@example.com'
  await planning.create(workspaceId, {
    ...createCyclePlanningInput('comment-scope-portfolio', 0),
    type: 'portfolio',
    teamId: undefined,
    projectId: undefined,
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, { workItems: [] })
  await planning.create(workspaceId, {
    ...createCyclePlanningInput('comment-scope-roadmap', 1),
    type: 'roadmap',
    parentId: 'comment-scope-portfolio',
    teamId: undefined,
    projectId: undefined,
    cadence: undefined,
    capacity: undefined,
    carryOverPolicy: undefined,
  }, { workItems: [] })
  let revision = 2
  for (const projectId of ['refero', 'handoff', 'private-project']) {
    await planning.create(workspaceId, {
      ...createCyclePlanningInput(`${projectId}-initiative`, revision),
      type: 'initiative',
      parentId: 'comment-scope-roadmap',
      projectId,
      cadence: undefined,
      capacity: undefined,
      carryOverPolicy: undefined,
    }, { workItems: [] })
    revision += 1
    await planning.configureUpdateCadence(workspaceId, {
      target: { type: 'initiative', entityId: `${projectId}-initiative` },
      cadence: {
        updateOwnerMemberKey: 'sato@example.com',
        cadence: { unit: 'week', count: 1 },
        timeZone: 'UTC',
        nextDueAt: '2026-08-10T00:00:00.000Z',
        reminderHoursBefore: 24,
      },
      expectedRevision: revision,
    }, { workItems: [] })
    revision += 1
  }
  const currentReadable = createNotificationItem({
    id: 'planning-comment-current-readable',
    eventType: 'planning-update.commented',
    reasons: ['update-author'],
    issueId: undefined,
    planningTargetType: 'initiative',
    planningTargetId: 'refero-initiative',
    planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#refero-initiative',
  })
  const capturedInaccessible = createNotificationItem({
    ...currentReadable,
    id: 'planning-comment-captured-inaccessible',
    projectId: 'private-project',
  })
  const movedToInaccessible = createNotificationItem({
    ...currentReadable,
    id: 'planning-comment-moved-to-inaccessible',
    planningTargetId: 'private-project-initiative',
    planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#private-project-initiative',
  })
  const movedToReadable = createNotificationItem({
    ...currentReadable,
    id: 'planning-comment-moved-to-readable',
    planningTargetId: 'handoff-initiative',
    planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#handoff-initiative',
  })
  const probe = createNotificationVisibilityProbe([
    currentReadable,
    capturedInaccessible,
    movedToInaccessible,
    movedToReadable,
  ])
  setTestAppDependencies({ notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [currentReadable.id, true],
    [capturedInaccessible.id, false],
    [movedToInaccessible.id, false],
    [movedToReadable.id, true],
  ]))
  // The filter keeps the captured scope, because Inbox actions save the filtered row.
  expect(await response.json()).toMatchObject({
    notifications: [
      { id: currentReadable.id, teamId: 'core-team', projectId: 'refero' },
      { id: movedToReadable.id, teamId: 'core-team', projectId: 'refero' },
    ],
    unreadCount: 2,
  })
})

test('shows Planning update activity to an Enterprise member with only Planning read access', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [],
    teamProjects: [{ id: 'refero', name: 'Refero', tone: 'blue' }],
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (requestedWorkspaceId) => ({
    ...await readSnapshot(requestedWorkspaceId),
    customRoles: [{
      workspaceId,
      roleId: 'custom:planning-reader',
      name: 'Planning reader',
      permissions: ['planning.read'],
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    }],
    roleAssignments: [{
      workspaceId,
      assignmentId: 'notification-planning-reader',
      principalKind: 'member',
      principalId: 'demo@example.com',
      roleId: 'custom:planning-reader',
      scope: { workspaceId, kind: 'project', targetId: 'refero' },
      source: 'direct',
    }],
  })
  await getTestAppDependencies().workItems.planning.configureUpdateCadence(workspaceId, {
    target: { type: 'project', teamId: 'core-team', projectId: 'refero' },
    cadence: {
      updateOwnerMemberKey: 'sato@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt: '2026-08-10T00:00:00.000Z',
      reminderHoursBefore: 24,
    },
    expectedRevision: 0,
  }, { workItems: [] })
  const comment = createNotificationItem({
    id: 'enterprise-planning-comment',
    eventType: 'planning-update.commented',
    reasons: ['mention'],
    issueId: undefined,
    planningTargetType: 'project',
    planningTargetId: 'refero',
    planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core-team#refero',
  })
  const probe = createNotificationVisibilityProbe([comment])
  setTestAppDependencies({ enterpriseIdentity: identity, notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility.get(comment.id)).toBe(true)
})

test('shows a Team update reminder to an Enterprise owner with only Team Planning access', async () => {
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    projectAccesses: [],
    teamProjects: [{ id: 'refero', name: 'Refero', tone: 'blue' }],
  })
  const workspaceId = 'user#demo@example.com'
  const identity = new InMemoryEnterpriseIdentityClient()
  const readSnapshot = identity.getSnapshot.bind(identity)
  identity.getSnapshot = async (requestedWorkspaceId) => ({
    ...await readSnapshot(requestedWorkspaceId),
    customRoles: [{
      workspaceId,
      roleId: 'custom:team-planner',
      name: 'Team planner',
      permissions: ['planning.read', 'planning.write'],
      guestAssignable: false,
      revision: 1,
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    }],
    roleAssignments: [{
      workspaceId,
      assignmentId: 'notification-team-planner',
      principalKind: 'member',
      principalId: 'demo@example.com',
      roleId: 'custom:team-planner',
      scope: { workspaceId, kind: 'team', targetId: 'core-team' },
      source: 'direct',
    }],
  })
  const nextDueAt = '2026-08-10T00:00:00.000Z'
  await getTestAppDependencies().workItems.planning.configureUpdateCadence(workspaceId, {
    target: { type: 'team', teamId: 'core-team' },
    cadence: {
      updateOwnerMemberKey: 'demo@example.com',
      cadence: { unit: 'week', count: 1 },
      timeZone: 'UTC',
      nextDueAt,
      reminderHoursBefore: 24,
    },
    expectedRevision: 0,
  }, { workItems: [] })
  const reminder = createNotificationItem({
    id: 'enterprise-team-planning-reminder',
    eventType: 'planning-update.reminder',
    reasons: ['reminder'],
    issueId: undefined,
    teamId: 'core-team',
    planningTargetType: 'team',
    planningTargetId: 'core-team',
    planningTargetRecordKey: 'UPDATE_TARGET#TEAM#core-team',
    planningNextDueAt: nextDueAt,
    planningNotificationKind: 'reminder',
  })
  const probe = createNotificationVisibilityProbe([reminder])
  setTestAppDependencies({ enterpriseIdentity: identity, notifications: probe.client })

  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  // The Team target has no Work Item to read, so Work Item read access is not required.
  expect(probe.visibility.get(reminder.id)).toBe(true)
})

test('shows an overload notification only through a readable Project that has the named member', async () => {
  /**
   * Builds one stored Team workload overload notification for the demo recipient.
   *
   * @param id - Notification ID.
   * @param overrides - Member and scope fields for the scenario.
   * @returns The notification row as the projection stores it.
   */
  const overload = (id: string, overrides: Partial<NotificationItem>) => createNotificationItem({
    id,
    eventType: 'workload.overloaded',
    reasons: ['workload-overload'],
    teamId: 'core-team',
    projectId: undefined,
    issueId: undefined,
    ...overrides,
  })
  // The fake directory lists only demo@example.com as a writer of each Project.
  const named = overload('overload-named', { workloadMemberKey: 'Demo@example.com' })
  const otherMember = overload('overload-other-member', { workloadMemberKey: 'someone@example.com' })
  const missingMember = overload('overload-missing-member', {})
  const otherProject = overload('overload-other-project', { workloadMemberKey: 'demo@example.com', projectId: 'other' })
  const teamProjects = [
    { id: 'refero', name: 'Refero', tone: 'blue' as const },
    { id: 'other', name: 'Other', tone: 'green' as const },
  ]

  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects,
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
  })
  const readable = createNotificationVisibilityProbe([named, otherMember, missingMember, otherProject])
  setTestAppDependencies({ notifications: readable.client })
  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(readable.visibility).toEqual(new Map([
    [named.id, true],
    [otherMember.id, false],
    [missingMember.id, false],
    // Reading another Project of the Team does not admit a notification scoped to this one.
    [otherProject.id, false],
  ]))
  // The member key is persistence-only and never reaches the response.
  expect(JSON.stringify(await response.json())).not.toContain('workloadMemberKey')

  // Without a readable Project of the Team, the member's overload is hidden.
  configureFakeProjectClients(true, { workspaceRole: 'member', teamProjects, projectAccesses: [] })
  const afterLoss = createNotificationVisibilityProbe([named])
  setTestAppDependencies({ notifications: afterLoss.client })
  expect((await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })).status).toBe(200)
  expect(afterLoss.visibility).toEqual(new Map([[named.id, false]]))

  // Member rows carry no Team, so another Team reusing the Project ID hides the member there
  // while a uniquely owned Project of the same Team still admits the notification.
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects,
    additionalTeams: [{ id: 'other-team', name: 'Other Team', projects: [{ id: 'refero', name: 'Refero', tone: 'blue' }] }],
    projectAccesses: [{ projectId: 'refero', role: 'viewer', teamId: 'core-team' }],
  })
  const ambiguous = createNotificationVisibilityProbe([named])
  setTestAppDependencies({ notifications: ambiguous.client })
  expect((await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })).status).toBe(200)
  expect(ambiguous.visibility).toEqual(new Map([[named.id, false]]))
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects,
    additionalTeams: [{ id: 'other-team', name: 'Other Team', projects: [{ id: 'refero', name: 'Refero', tone: 'blue' }] }],
    projectAccesses: [
      { projectId: 'refero', role: 'viewer', teamId: 'core-team' },
      { projectId: 'other', role: 'viewer', teamId: 'core-team' },
    ],
  })
  const unique = createNotificationVisibilityProbe([named])
  setTestAppDependencies({ notifications: unique.client })
  expect((await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })).status).toBe(200)
  expect(unique.visibility).toEqual(new Map([[named.id, true]]))
  // An archived Project of another Team with the same ID still leaves the membership ambiguous.
  configureFakeProjectClients(true, {
    workspaceRole: 'member',
    teamProjects: [{ id: 'refero', name: 'Refero', tone: 'blue' }],
    archivedProjectOwnerTeamIds: { refero: ['other-team'] },
    projectAccesses: [{ projectId: 'refero', role: 'viewer', teamId: 'core-team' }],
  })
  const archivedOwner = createNotificationVisibilityProbe([named])
  setTestAppDependencies({ notifications: archivedOwner.client })
  expect((await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })).status).toBe(200)
  expect(archivedOwner.visibility).toEqual(new Map([[named.id, false]]))

  // A Workspace guest cannot open workload planning, so a readable Project does not admit it.
  configureFakeProjectClients(true, {
    workspaceRole: 'guest',
    teamProjects,
    projectAccesses: [{ projectId: 'refero', role: 'viewer' }],
  })
  const asGuest = createNotificationVisibilityProbe([named])
  setTestAppDependencies({ notifications: asGuest.client })
  expect((await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })).status).toBe(200)
  expect(asGuest.visibility).toEqual(new Map([[named.id, false]]))
})

test('shows a scheduled report delivery only while its recipient can still read the report', async () => {
  const repository = new InMemoryAnalyticsRepository()
  const filter = {
    period: { from: '2026-07-01T00:00:00.000Z', to: '2026-07-31T23:59:59.999Z' },
  }
  const widgets = [{ id: 'wip', type: 'metric' as const, title: 'WIP', metric: 'wip' as const }]
  for (const report of [
    { id: 'shared-report', name: 'Weekly portfolio', visibility: 'shared' as const },
    { id: 'team-report', name: 'Core Team status', visibility: 'team' as const, teamId: 'core-team' },
    { id: 'personal-report', name: 'Private notes', visibility: 'personal' as const },
  ]) {
    await repository.createReport(
      'user#demo@example.com',
      report.id === 'personal-report' ? 'someone-else@example.com' : 'demo@example.com',
      { ...report, timeZone: 'UTC', filter, widgets },
    )
  }
  /**
   * Builds one stored report delivery notification for the demo recipient.
   *
   * @param id - Notification ID.
   * @param reportId - Delivered report.
   * @returns The notification row as the projection stores it.
   */
  const delivery = (id: string, reportId: string) => createNotificationItem({
    id,
    eventType: ANALYTICS_REPORT_DELIVERED_EVENT_TYPE,
    entityId: reportId,
    reasons: ['report-recipient'],
    title: 'Name at delivery time',
    deepLink: `/reports?v=1&report=${reportId}&snapshot=snapshot-1`,
    teamId: undefined,
    projectId: undefined,
    issueId: undefined,
  })
  const shared = delivery('analytics-shared', 'shared-report')
  const team = { ...delivery('analytics-team', 'team-report'), teamId: 'core-team' }
  const personal = delivery('analytics-personal', 'personal-report')
  const deleted = delivery('analytics-deleted', 'deleted-report')
  const missingReport = { ...delivery('analytics-missing-entity', 'shared-report'), entityId: undefined }

  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  const readable = createNotificationVisibilityProbe([shared, team, personal, deleted, missingReport])
  setTestAppDependencies({ analytics: repository, notifications: readable.client })
  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(readable.visibility).toEqual(new Map([
    [shared.id, true],
    [team.id, true],
    [personal.id, false],
    [deleted.id, false],
    [missingReport.id, false],
  ]))
  // The Inbox shows the current report name instead of the name captured at delivery.
  expect(shared.title).toBe('Weekly portfolio')
  expect(team.title).toBe('Core Team status')

  // Losing the Team removes the Team report delivery but keeps the shared one.
  configureFakeProjectClients(false, { workspaceRole: 'member' })
  const afterTeamLoss = createNotificationVisibilityProbe([shared, team])
  setTestAppDependencies({ analytics: repository, notifications: afterTeamLoss.client })
  const afterResponse = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(afterResponse.status).toBe(200)
  expect(afterTeamLoss.visibility).toEqual(new Map([
    [shared.id, true],
    [team.id, false],
  ]))
})

test('shows a requester notification only to the member who still owns the request', async () => {
  const unsupported = async (): Promise<never> => {
    throw new Error('Unexpected Request Intake call in notification visibility test.')
  }
  const ownSubmission: RequestSubmission = {
    schemaVersion: 1,
    id: 'req-own',
    receiptId: 'rcpt-own',
    formId: 'form-1',
    formVersion: 1,
    formSnapshot: {
      schemaVersion: 1,
      formId: 'form-1',
      version: 1,
      createdBy: 'admin@example.com',
      createdAt: TRIAGE_NOW,
      snapshot: {
        definition: {
          defaultLocale: 'en',
          supportedLocales: ['en'],
          title: { en: 'IT request' },
          sections: [],
          confirmation: { message: { en: 'Received.' } },
        },
        routing: {
          defaultTarget: { teamId: 'core-team', assigneeUserId: 'triager@example.com', priority: 'medium', dueDateOffsetDays: 0 },
          rules: [],
          mapping: { titleFieldId: 'title' },
        },
      },
    },
    status: 'rejected',
    source: 'web',
    revision: 2,
    locale: 'en',
    answers: {},
    attachments: [],
    routingTarget: { teamId: 'core-team', assigneeUserId: 'triager@example.com', priority: 'medium', dueDateOffsetDays: 0 },
    workItemMapping: { titleFieldId: 'title' },
    duplicateCandidateIds: [],
    requesterUserId: 'demo@example.com',
    messages: [],
    events: [],
    createdAt: TRIAGE_NOW,
    updatedAt: TRIAGE_NOW,
    capabilities: { canAssign: false, canRequestMoreInfo: false, canReject: false, canMarkDuplicate: false, canConvert: false },
  }
  const reads: string[] = []
  const requestIntake: RequestIntakeClient = {
    listForms: unsupported,
    listCurrentPublishedFormVersions: unsupported,
    getForm: unsupported,
    createForm: unsupported,
    updateForm: unsupported,
    publishForm: unsupported,
    resolveLink: unsupported,
    getPublicForm: unsupported,
    createAttachmentUpload: unsupported,
    submit: unsupported,
    listSubmissions: unsupported,
    getSubmission: unsupported,
    applyAction: unsupported,
    completeConversion: unsupported,
    getRequesterThread: unsupported,
    replyToThread: unsupported,
    listRequesterSubmissions: unsupported,
    getRequesterSubmission: async (_workspaceId, userKey, submissionId) => {
      reads.push(`${userKey}:${submissionId}`)
      if (userKey === 'demo@example.com' && submissionId === ownSubmission.id) return ownSubmission
      throw new RequestIntakeError(404, 'RequestSubmissionNotFound', 'Request submission was not found.')
    },
    replyAsRequester: unsupported,
    ingestEmail: unsupported,
    createAttachmentAccess: unsupported,
  }
  /**
   * Builds one stored requester notification for the demo member.
   *
   * @param id - Notification ID.
   * @param submissionId - Request the notification is about.
   * @param reasons - Why the member was notified.
   * @returns The notification row as the projection stores it.
   */
  const requesterNotification = (id: string, submissionId: string | undefined, reasons = ['requester']) => createNotificationItem({
    id,
    eventType: 'request.requester.rejected',
    entityId: submissionId,
    reasons,
    title: 'IT request',
    deepLink: `/my-requests?requestId=${submissionId ?? ''}`,
    teamId: undefined,
    projectId: undefined,
    issueId: undefined,
  })
  const own = requesterNotification('requester-own', 'req-own')
  const other = requesterNotification('requester-other', 'req-other')
  const wrongReason = requesterNotification('requester-wrong-reason', 'req-own', ['automation'])
  const missingEntity = requesterNotification('requester-missing-entity', undefined)

  configureFakeProjectClients(true, { role: 'viewer', workspaceRole: 'member' })
  const probe = createNotificationVisibilityProbe([own, other, wrongReason, missingEntity])
  setTestAppDependencies({ requestIntake, notifications: probe.client })
  const response = await app.request('/api/notifications', {
    headers: { Authorization: 'Bearer test-token' },
  })

  expect(response.status).toBe(200)
  expect(probe.visibility).toEqual(new Map([
    [own.id, true],
    [other.id, false],
    [wrongReason.id, false],
    [missingEntity.id, false],
  ]))
  expect(reads).toEqual(['demo@example.com:req-own', 'demo@example.com:req-other'])
})
