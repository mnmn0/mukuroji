import { createECDH } from 'node:crypto'
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb'
import { AdminListGroupsForUserCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider'
import { DocumentError, type GetDocumentRequest } from '../../../documents'
import type { ApprovalNotificationSource } from '../../../files'
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../../../notifications/notifications'
import { createAnalyticsDeliveryAuditNotifier } from '../../../analytics'
import { TIMESHEET_REMINDER_EVENT_TYPE } from '../../../notifications'
import { S3Client } from '@aws-sdk/client-s3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDbGitHubNotificationReader } from '../../../github-integration'
import {
  WORK_ITEM_SCHEMA_VERSION,
  createDefaultDueDateWorkItemSchedule,
  type EnterpriseIdentitySnapshot,
  type EnterprisePermissionId,
  type EnterpriseRoleAssignment,
  type EnterpriseSecurityPolicy,
  type OrgStructure,
} from '@mukuroji/contracts'
import {
  cleanupDeletedFileProjection,
  authorizeNotificationDelivery,
  isCurrentPlanningMilestoneNotification,
  type PlanningMilestoneNotificationRevalidator,
  createNotificationDeliveryAuthorizationCache,
  createCuratedContextSearchParentCondition,
  createDynamoBatchItemFailure,
  createNotificationProjectionDeliveryState,
  createNotificationProjectionItem,
  createNotificationProjectionKeys,
  createSubscribedWatcherScopes,
  groupNotificationCandidates,
  hasActiveNotificationScope,
  isActiveWorkspaceNotificationMember,
  hasCurrentSystemAdminMembership,
  hasEligibleEnterpriseNotificationAccess,
  listWorkloadMemberProjects,
  hasEligibleProjectAccess,
  isCurrentEscalationManager,
  mergeDeletedObjectTags,
  notifiesWorkItemChangeWatchers,
  overlayCurrentWorkItemNotificationScope,
  parseAuditProjectionEvent,
  projectCuratedContextSearchEvent,
  projectCuratedContextSearchEventWithParentFence,
  processCollaborationProjectionBatch,
  projectsSubscribedWatchers,
  readMemberAccessExpiryNoticeFence,
  readGitHubPullRequestNotificationFence,
  type GitHubPullRequestNotificationRevalidator,
  isCurrentBudgetThresholdRecipient,
  isCurrentMemberAccessExpiryRecipient,
  publishRealtimeInvalidation,
  refreshPlanningScheduledNotificationEvent,
  refreshScheduledNotificationEvent,
  resolveEnterpriseNotificationAuthorization,
  supportsCollaborationWatcherNotifications,
  tagDeletedFileObjectVersion,
  toSubscribedWatcherCandidates,
  type AuditProjectionEvent,
  type CurrentPlanningUpdateNotificationScope,
  type CuratedContextSearchProjectionInput,
  type DeletedFileCleanupDependencies,
  type DeletedFileMetadataKey,
  type DeletedFileObjectVersion,
  type ProjectDirectoryItem,
} from './collaboration-projection'
import {
  capRealtimeSessionExpiry,
  createCachedRealtimeCognitoProviderBindingReader,
  evaluateRealtimeEnterpriseAccess,
  hasActiveRealtimeResourceScope,
  hasCurrentRealtimeEnterpriseSsoAssurance,
  hasCurrentRealtimeSystemAdminMembership,
  hasCurrentRealtimeWorkItemScope,
  hasRealtimeDirectoryAccess,
  hasRealtimeLegacyDirectoryAccess,
  hasRealtimeDirectoryWriteAccess,
  hasValidRealtimeCognitoProviderBindings,
  isRealtimeTypingAllowed,
  isRealtimeEnterpriseSessionFresh,
  type RealtimeAuthorizationDirectoryItem,
  type EvaluateRealtimeEnterpriseAccessInput,
  type RealtimeSessionItem,
  type RealtimeWorkItemRecord,
} from '../../../realtime/adapter-in/events/realtime'
import { createEnterpriseSsoAuthenticationMethod } from '../../../enterprise-identity/enterprise-sso'

/**
 * Pure projection helper tests で使う最小 audit event を作成します。
 */
function createProjectionEvent(
  overrides: Partial<AuditProjectionEvent> = {},
): AuditProjectionEvent {
  return {
    eventId: 'evt-1',
    eventType: 'comment.created',
    workspaceId: 'workspace-1',
    actorUserId: 'cognito-sub-1',
    actorMemberKey: 'author@example.com',
    scopeKey: 'workspace-1#work-item#team/core/issue/example',
    entityId: 'team/core/issue/example',
    occurredAt: '2026-07-12T12:00:00.000Z',
    notificationCandidates: [],
    outboxStatus: 'pending',
    ...overrides,
  }
}

/** Realtime scope validation で使う canonical Work Item row を作成します。 */
function createRealtimeWorkItem(
  overrides: Partial<RealtimeWorkItemRecord> = {},
): RealtimeWorkItemRecord {
  return {
    schemaVersion: WORK_ITEM_SCHEMA_VERSION,
    revision: 1,
    workflowSchemaVersion: 1,
    directoryId: 'workspace-1',
    directoryTeamId: 'workspace-1#team#core',
    directoryProjectId: 'workspace-1#project#platform',
    teamId: 'core',
    assignedProjectId: 'platform',
    issueId: 'example',
    sortOrder: 10,
    title: 'Example',
    assigneeUserId: 'member@example.com',
    creatorMemberKey: 'creator@example.com',
    workflowStatusId: 'in-progress',
    statusCategory: 'started',
    customFieldValues: {},
    relationIds: [],
    dueDate: '2026-07-31',
    schedule: createDefaultDueDateWorkItemSchedule('2026-07-31'),
    priority: 'medium',
    createdAt: '2026-07-01T09:00:00.000Z',
    updatedAt: '2026-07-12T09:00:00.000Z',
    ...overrides,
  }
}

/**
 * Realtime enterprise authorization test 用の空 snapshot を作成します。
 */
function createRealtimeEnterpriseSnapshot(
  overrides: Partial<EnterpriseIdentitySnapshot> = {},
): EnterpriseIdentitySnapshot {
  return {
    workspaceId: 'workspace-1',
    identityProviders: [],
    domains: [],
    customRoles: [],
    groupMappings: [],
    roleAssignments: [],
    scimUsers: [],
    scimGroups: [],
    scimCredentials: [],
    serviceAccounts: [],
    breakGlassAccounts: [],
    provisioningRuns: [],
    provisioningLogs: [],
    ...overrides,
  }
}


/** Routing subject that no category or mute setting in these tests affects. */
const unscopedRoutingSubject = { eventType: 'comment.created', reasons: ['mention'] }

describe('collaboration projection pure helpers', () => {
  test('sends an access expiry notice only to a current manager of its Project', () => {
    const event = {
      eventType: 'workspace-member.access-expiring', projectId: 'platform', accessExpiryMemberKey: 'guest@example.com',
    }
    const guest: ProjectDirectoryItem = {
      entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'guest@example.com', role: 'viewer',
    }
    const directory: ProjectDirectoryItem[] = [
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'lead@example.com', role: 'manager' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'former@example.com', role: 'member' },
      { entryType: 'project-member', teamId: 'core', projectId: 'other', memberKey: 'elsewhere@example.com', role: 'manager' },
      guest,
    ]

    expect(isCurrentMemberAccessExpiryRecipient(event, 'Lead@example.com', directory)).toBe(true)
    expect(isCurrentMemberAccessExpiryRecipient(event, 'former@example.com', directory)).toBe(false)
    expect(isCurrentMemberAccessExpiryRecipient(event, 'elsewhere@example.com', directory)).toBe(false)
    expect(isCurrentMemberAccessExpiryRecipient({ eventType: 'comment.created' }, 'former@example.com', directory)).toBe(true)
    // The expiring member left the Project, or their membership was archived, after the scan.
    const withoutGuest = directory.filter((item) => item !== guest)
    expect(isCurrentMemberAccessExpiryRecipient(event, 'lead@example.com', withoutGuest)).toBe(false)
    expect(isCurrentMemberAccessExpiryRecipient(event, 'lead@example.com', [
      ...withoutGuest, { ...guest, archivedAt: '2026-11-24T00:00:00.000Z' },
    ])).toBe(false)
    // Membership in another Project does not authorize this Project's notice.
    expect(isCurrentMemberAccessExpiryRecipient(event, 'lead@example.com', [
      ...withoutGuest, { ...guest, projectId: 'other' },
    ])).toBe(false)
    // An event that does not name the expiring member is never sent.
    expect(isCurrentMemberAccessExpiryRecipient({ ...event, accessExpiryMemberKey: undefined }, 'lead@example.com', directory))
      .toBe(false)
  })

  test('sends a budget threshold alert only to a current manager of its Project', () => {
    const event = { eventType: 'project-budget.threshold-reached', projectId: 'platform', teamId: 'core' }
    const directory: ProjectDirectoryItem[] = [
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'lead@example.com', role: 'manager' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'dev@example.com', role: 'member' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'former@example.com', role: 'manager', archivedAt: '2026-11-01T00:00:00.000Z' },
      { entryType: 'project-member', teamId: 'core', projectId: 'other', memberKey: 'elsewhere@example.com', role: 'manager' },
    ]

    expect(isCurrentBudgetThresholdRecipient(event, 'Lead@example.com', directory)).toBe(true)
    expect(isCurrentBudgetThresholdRecipient(event, 'dev@example.com', directory)).toBe(false)
    expect(isCurrentBudgetThresholdRecipient(event, 'former@example.com', directory)).toBe(false)
    expect(isCurrentBudgetThresholdRecipient(event, 'elsewhere@example.com', directory)).toBe(false)
    // A manager row of the Project does not count when the event names another Team.
    expect(isCurrentBudgetThresholdRecipient({ ...event, teamId: 'other' }, 'lead@example.com', directory)).toBe(false)
    // When another Team has a Project with the same ID, the manager row could be of either one.
    const shared: ProjectDirectoryItem[] = [...directory, { entryType: 'project', teamId: 'other', projectId: 'platform' }]
    expect(isCurrentBudgetThresholdRecipient(event, 'lead@example.com', shared)).toBe(false)
    expect(isCurrentBudgetThresholdRecipient(event, 'lead@example.com', shared, ['lead@example.com'])).toBe(true)
    expect(isCurrentBudgetThresholdRecipient({ eventType: 'project-budget.threshold-reached' }, 'lead@example.com', directory)).toBe(false)
    expect(isCurrentBudgetThresholdRecipient({ eventType: 'comment.created' }, 'dev@example.com', directory)).toBe(true)
  })

  test('sends a budget threshold alert to an Enterprise manager of its active Project', () => {
    const event = { eventType: 'project-budget.threshold-reached', teamId: 'core', projectId: 'platform' }
    const project: ProjectDirectoryItem = { entryType: 'project', teamId: 'core', projectId: 'platform' }

    expect(isCurrentBudgetThresholdRecipient(event, 'boss@example.com', [project], ['Boss@example.com'])).toBe(true)
    expect(isCurrentBudgetThresholdRecipient(event, 'dev@example.com', [project], ['boss@example.com'])).toBe(false)
    // A Project that was archived or moved to another Team no longer has Enterprise managers.
    expect(isCurrentBudgetThresholdRecipient(event, 'boss@example.com', [{ ...project, archivedAt: '2026-11-01T00:00:00.000Z' }], ['boss@example.com'])).toBe(false)
    expect(isCurrentBudgetThresholdRecipient(event, 'boss@example.com', [{ ...project, teamId: 'other' }], ['boss@example.com'])).toBe(false)
  })

  test('fans Work Item and Planning update events out to current recipients but not the actor', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const watcherQueries: string[] = []
    const directory = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project', teamId: 'core', projectId: 'secret' },
      ...['owner', 'creator', 'watcher', 'actor', 'lead', 'former'].map((name) => ({
        entryType: 'project-member', projectId: 'platform', memberKey: `${name}@example.com`,
        role: name === 'lead' ? 'manager' : 'member',
      })),
      { entryType: 'project-member', projectId: 'secret', memberKey: 'creator@example.com', role: 'member' },
    ]
    const planningRows: Record<string, Record<string, unknown>> = {
      'UPDATE_TARGET#PROJECT#core#platform': {
        workspaceId: 'workspace-1', recordKey: 'UPDATE_TARGET#PROJECT#core#platform', entryType: 'planning-update-target',
        target: { type: 'project', teamId: 'core', projectId: 'platform' }, latestVersion: 1, updatedAt: '2026-07-12T12:00:00.000Z',
      },
      'UPDATE_TARGET#INITIATIVE#launch': {
        workspaceId: 'workspace-1', recordKey: 'UPDATE_TARGET#INITIATIVE#launch', entryType: 'planning-update-target',
        target: { type: 'initiative', entityId: 'launch' }, latestVersion: 1, updatedAt: '2026-07-12T12:00:00.000Z',
      },
      'ENTITY#launch': {
        workspaceId: 'workspace-1', recordKey: 'ENTITY#launch', entryType: 'planning-entity', type: 'initiative',
        id: 'launch', teamId: 'core', projectId: 'secret',
      },
    }
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send')
      .mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        const table = command.input.TableName
        if (table === 'WORK_ITEMS_TABLE_NAME') {
          return { Item: createRealtimeWorkItem({
            assigneeUserId: 'owner@example.com',
            key: 'CORE-7',
            dueDate: '2026-07-05',
            schedule: createDefaultDueDateWorkItemSchedule('2026-07-05'),
          }), $metadata: {} }
        }
        if (table === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        if (table === 'PLANNING_TABLE_NAME') {
          expect(command.input.ConsistentRead).toBe(true)
          const row = planningRows[String(command.input.Key?.recordKey)]
          return row ? { Item: row, $metadata: {} } : { $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') {
          const entityKey = String(command.input.ExpressionAttributeValues?.[':entityKey'])
          watcherQueries.push(entityKey)
          return { Items: ['watcher', 'actor', 'owner'].map((name) => ({
            entityKey, recordKey: `WATCHER#${name}@example.com`, entryType: 'watcher', state: 'subscribed', memberKey: `${name}@example.com`,
          })), $metadata: {} }
        }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') return { Items: directory, $metadata: {} }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    const record = (eventId: string, eventType: string, metadata: Record<string, unknown>) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: eventType }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'work-item' }, entityId: { S: 'team/core/issue/example' },
        occurredAt: { S: '2026-07-12T12:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, Array.isArray(value)
          ? { L: value.map((candidate: Record<string, string>) => ({ M: { memberKey: { S: candidate.memberKey }, reason: { S: candidate.reason } } })) }
          : { S: String(value) }])) },
      } },
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
    }
    try {
      expect(await processCollaborationProjectionBatch({ Records: [
        record('completed', 'work-item.updated', {
          actorMemberKey: 'actor@example.com', teamId: 'core', issueId: 'example', projectId: 'platform',
          notificationCandidates: [
            { memberKey: 'owner@example.com', reason: 'status-change' },
            { memberKey: 'creator@example.com', reason: 'creator' },
          ],
        }),
        record('title-only', 'work-item.updated', {
          actorMemberKey: 'actor@example.com', teamId: 'core', issueId: 'example', projectId: 'platform',
        }),
        record('blocker-cleared', 'work-item.blocker-removed', {
          actorMemberKey: 'actor@example.com', teamId: 'core', issueId: 'example', projectId: 'platform',
          notificationTitle: 'Example', notificationCandidates: [{ memberKey: 'owner@example.com', reason: 'assignee' }],
        }),
        record('blocking-cleared', 'work-item.blocking-removed', {
          actorMemberKey: 'actor@example.com', teamId: 'core', issueId: 'example', projectId: 'platform',
        }),
        record('published', 'planning-update.health-degraded', {
          actorMemberKey: 'actor@example.com', teamId: 'core', projectId: 'platform',
          planningTargetType: 'project', planningTargetId: 'platform',
          planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core#platform',
          notificationCandidates: [{ memberKey: 'lead@example.com', reason: 'escalation' }],
        }),
        record('commented', 'planning-update.commented', {
          actorMemberKey: 'actor@example.com', teamId: 'core', projectId: 'platform',
          planningTargetType: 'project', planningTargetId: 'platform',
          planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core#platform',
          notificationCandidates: [
            { memberKey: 'owner@example.com', reason: 'update-author' },
            { memberKey: 'creator@example.com', reason: 'mention' },
          ],
        }),
        record('moved-initiative-comment', 'planning-update.commented', {
          actorMemberKey: 'actor@example.com', teamId: 'core', projectId: 'platform',
          planningTargetType: 'initiative', planningTargetId: 'launch',
          planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#launch',
          notificationCandidates: [
            { memberKey: 'owner@example.com', reason: 'update-author' },
            { memberKey: 'creator@example.com', reason: 'mention' },
          ],
        }),
        record('missing-target-comment', 'planning-update.commented', {
          actorMemberKey: 'actor@example.com', teamId: 'core', projectId: 'platform',
          planningTargetType: 'initiative', planningTargetId: 'removed',
          planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#removed',
          notificationCandidates: [{ memberKey: 'owner@example.com', reason: 'update-author' }],
        }),
        record('escalation', 'work-item.overdue-escalation', {
          actorMemberKey: 'system', teamId: 'core', issueId: 'example', projectId: 'platform', dueDate: '2026-07-05',
          notificationCandidates: [
            { memberKey: 'lead@example.com', reason: 'escalation' },
            { memberKey: 'former@example.com', reason: 'escalation' },
          ],
        }),
      ] }, dependencies)).toEqual({ batchItemFailures: [] })

      expect(watcherQueries.sort()).toEqual([
        'workspace-1#planning-update#project/core/platform',
        'workspace-1#work-item#team/core/issue/example',
        'workspace-1#work-item#team/core/issue/example',
      ])
      expect(notifications.filter((item) => item.eventId === 'published').map((item) => [item.recipientMemberKey, item.reasons]).sort())
        .toEqual([
          ['creator@example.com', ['project-member']],
          ['former@example.com', ['project-member']],
          ['lead@example.com', ['escalation', 'project-member']],
          ['owner@example.com', ['project-member', 'watcher']],
          ['watcher@example.com', ['project-member', 'watcher']],
        ])
      expect(notifications.filter((item) => item.eventId === 'commented').map((item) => [item.recipientMemberKey, item.reasons]).sort())
        .toEqual([
          ['creator@example.com', ['mention']],
          ['owner@example.com', ['update-author']],
        ])
      // The Initiative moved from platform to secret: only a member of both scopes is notified.
      expect(notifications.filter((item) => item.eventId === 'moved-initiative-comment')
        .map((item) => [item.recipientMemberKey, item.teamId, item.projectId]))
        .toEqual([['creator@example.com', 'core', 'platform']])
      expect(notifications.some((item) => item.eventId === 'missing-target-comment')).toBe(false)
      // The key comes from the current Work Item row; Planning targets have none.
      expect(new Set(notifications.filter((item) => item.eventId === 'completed').map((item) => item.workItemKey)))
        .toEqual(new Set(['CORE-7']))
      expect(notifications.filter((item) => item.eventId === 'published').every((item) => item.workItemKey === undefined))
        .toBe(true)
      expect(notifications.filter((item) => item.eventId === 'completed').map((item) => [item.recipientMemberKey, item.reasons]).sort())
        .toEqual([
          ['creator@example.com', ['creator']],
          ['owner@example.com', ['status-change', 'watcher']],
          ['watcher@example.com', ['watcher']],
        ])
      expect(notifications.some((item) => item.eventId === 'title-only')).toBe(false)
      // A cleared blocker reaches the blocked item's assignee and watchers, never the actor.
      expect(notifications.filter((item) => item.eventId === 'blocker-cleared')
        .map((item) => [item.recipientMemberKey, item.reasons, item.title]).sort())
        .toEqual([
          ['owner@example.com', ['assignee', 'watcher'], 'Example'],
          ['watcher@example.com', ['watcher'], 'Example'],
        ])
      expect(notifications.some((item) => item.eventId === 'blocking-cleared')).toBe(false)
      expect(notifications.filter((item) => item.eventId === 'escalation').map((item) => item.recipientMemberKey))
        .toEqual(['lead@example.com'])
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('limits Work Item change watcher fan-out to notifiable changes on the item scope', () => {
    const event = createProjectionEvent({
      eventType: 'work-item.updated',
      projectId: 'platform',
      notificationCandidates: [{ memberKey: 'owner@example.com', reason: 'status-change' }],
    })

    expect(notifiesWorkItemChangeWatchers(event)).toBe(true)
    expect(notifiesWorkItemChangeWatchers({ ...event, notificationCandidates: [] })).toBe(false)
    expect(notifiesWorkItemChangeWatchers({ ...event, eventType: 'work-item.created' })).toBe(false)
    expect(createSubscribedWatcherScopes(event)).toEqual([
      { entityKey: 'workspace-1#work-item#team/core/issue/example', reason: 'watcher' },
    ])
  })

  test('notifies the item watchers of a cleared blocker even without an assignee', () => {
    const event = createProjectionEvent({
      eventType: 'work-item.blocker-removed',
      projectId: 'platform',
      notificationCandidates: [{ memberKey: 'owner@example.com', reason: 'assignee' }],
    })

    expect(notifiesWorkItemChangeWatchers(event)).toBe(true)
    expect(notifiesWorkItemChangeWatchers({ ...event, notificationCandidates: [] })).toBe(true)
    // Adding a blocker or the blocker's own side of the removal notifies nobody.
    expect(notifiesWorkItemChangeWatchers({ ...event, eventType: 'work-item.blocker-added' })).toBe(false)
    expect(notifiesWorkItemChangeWatchers({ ...event, eventType: 'work-item.blocking-removed' })).toBe(false)
    // Project watchers follow comments, not each Work Item's relation changes.
    expect(createSubscribedWatcherScopes(event)).toEqual([
      { entityKey: 'workspace-1#work-item#team/core/issue/example', reason: 'watcher' },
    ])
  })

  test('revalidates due-soon, repeated overdue, stale, and escalation stages against the current row', () => {
    const scope = {
      checked: true,
      exists: true,
      projectId: 'platform',
      assigneeMemberKey: 'owner@example.com',
      dueDate: '2026-07-15',
      statusCategory: 'started',
      updatedAt: '2026-07-01T09:00:00.000Z',
    }
    const dueSoon = createProjectionEvent({
      eventType: 'work-item.due-soon',
      dueDate: '2026-07-15',
      notificationCandidates: [{ memberKey: 'Owner@Example.com', reason: 'due-soon' }],
    })
    const reminder = createProjectionEvent({
      eventType: 'work-item.overdue-reminder',
      dueDate: '2026-07-15',
      notificationCandidates: [{ memberKey: 'owner@example.com', reason: 'overdue' }],
    })
    const stale = createProjectionEvent({
      eventType: 'work-item.stale',
      workItemUpdatedAt: '2026-07-01T09:00:00.000Z',
      notificationCandidates: [{ memberKey: 'owner@example.com', reason: 'stale' }],
    })
    const escalation = createProjectionEvent({
      eventType: 'work-item.overdue-escalation',
      dueDate: '2026-07-15',
      projectId: 'platform',
      notificationCandidates: [
        { memberKey: 'lead@example.com', reason: 'escalation' },
        { memberKey: 'owner@example.com', reason: 'escalation' },
      ],
    })

    expect(refreshScheduledNotificationEvent(dueSoon, scope)?.notificationCandidates)
      .toEqual([{ memberKey: 'owner@example.com', reason: 'due-soon' }])
    expect(refreshScheduledNotificationEvent(dueSoon, { ...scope, dueDate: '2026-07-16' })).toBeUndefined()
    expect(refreshScheduledNotificationEvent(dueSoon, { ...scope, localDate: '2026-07-14' })
      ?.notificationCandidates).toEqual([{ memberKey: 'owner@example.com', reason: 'due-soon' }])
    // Delivered once the due date arrived: the due / overdue stages cover it instead.
    expect(refreshScheduledNotificationEvent(dueSoon, { ...scope, localDate: '2026-07-15' })).toBeUndefined()
    // Scanned 3 days out: still valid closer to the date, not when today is further out than that.
    const scannedDueSoon = { ...dueSoon, daysUntilDue: 3 }
    expect(refreshScheduledNotificationEvent(scannedDueSoon, { ...scope, localDate: '2026-07-13' })
      ?.notificationCandidates).toEqual([{ memberKey: 'owner@example.com', reason: 'due-soon' }])
    expect(refreshScheduledNotificationEvent(scannedDueSoon, { ...scope, localDate: '2026-07-11' }))
      .toBeUndefined()
    expect(refreshScheduledNotificationEvent(reminder, scope)?.notificationCandidates)
      .toEqual([{ memberKey: 'owner@example.com', reason: 'overdue' }])
    expect(refreshScheduledNotificationEvent(reminder, { ...scope, assigneeMemberKey: 'new@example.com' }))
      .toBeUndefined()
    expect(refreshScheduledNotificationEvent(reminder, { ...scope, localDate: '2026-07-16' })
      ?.notificationCandidates).toEqual([{ memberKey: 'owner@example.com', reason: 'overdue' }])
    // A calendar change moved today back to the due date: the item is not overdue any more.
    expect(refreshScheduledNotificationEvent(reminder, { ...scope, localDate: '2026-07-15' }))
      .toBeUndefined()
    const due = createProjectionEvent({
      eventType: 'work-item.due',
      dueDate: '2026-07-15',
      notificationCandidates: [{ memberKey: 'owner@example.com', reason: 'due' }],
    })
    expect(refreshScheduledNotificationEvent(due, { ...scope, localDate: '2026-07-15' })
      ?.notificationCandidates).toEqual([{ memberKey: 'owner@example.com', reason: 'due' }])
    // Held past the due date (for example by quiet hours) or delivered before it: wrong stage.
    expect(refreshScheduledNotificationEvent(due, { ...scope, localDate: '2026-07-16' })).toBeUndefined()
    expect(refreshScheduledNotificationEvent(due, { ...scope, localDate: '2026-07-14' })).toBeUndefined()
    expect(refreshScheduledNotificationEvent(stale, scope)?.notificationCandidates)
      .toEqual([{ memberKey: 'owner@example.com', reason: 'stale' }])
    expect(refreshScheduledNotificationEvent(stale, { ...scope, updatedAt: '2026-07-01T18:00:00+09:00' })
      ?.notificationCandidates).toEqual([{ memberKey: 'owner@example.com', reason: 'stale' }])
    expect(refreshScheduledNotificationEvent(stale, { ...scope, updatedAt: '2026-07-10T00:00:00.000Z' }))
      .toBeUndefined()
    expect(refreshScheduledNotificationEvent(stale, { ...scope, statusCategory: 'unstarted' }))
      .toBeUndefined()
    expect(refreshScheduledNotificationEvent(stale, { ...scope, localDate: '2026-07-15' })
      ?.notificationCandidates).toEqual([{ memberKey: 'owner@example.com', reason: 'stale' }])
    // Delivered after the due date passed: the overdue reminder covers it instead.
    expect(refreshScheduledNotificationEvent(stale, { ...scope, localDate: '2026-07-16' }))
      .toBeUndefined()
    expect(refreshScheduledNotificationEvent(escalation, scope)?.notificationCandidates)
      .toEqual([{ memberKey: 'lead@example.com', reason: 'escalation' }])
    expect(refreshScheduledNotificationEvent(escalation, { ...scope, statusCategory: 'completed' }))
      .toBeUndefined()
    expect(refreshScheduledNotificationEvent(escalation, { ...scope, projectId: undefined }))
      .toBeUndefined()
    // Scanned 7 days overdue: valid while at least that overdue in the item's calendar.
    const scannedEscalation = { ...escalation, daysUntilDue: -7 }
    expect(refreshScheduledNotificationEvent(scannedEscalation, { ...scope, localDate: '2026-07-22' })
      ?.notificationCandidates).toEqual([{ memberKey: 'lead@example.com', reason: 'escalation' }])
    expect(refreshScheduledNotificationEvent(scannedEscalation, { ...scope, localDate: '2026-07-21' }))
      .toBeUndefined()
    // Reopened since the scan: the next scan keys a fresh escalation, so the old one is dropped.
    expect(refreshScheduledNotificationEvent(escalation, { ...scope, reopenedAt: '2026-07-18T09:00:00.000Z' }))
      .toBeUndefined()
    const reopenedEscalation = { ...escalation, workItemReopenedAt: '2026-07-18T09:00:00.000Z' }
    expect(refreshScheduledNotificationEvent(reopenedEscalation, {
      ...scope,
      reopenedAt: '2026-07-18T18:00:00+09:00',
    })?.notificationCandidates).toEqual([{ memberKey: 'lead@example.com', reason: 'escalation' }])
    expect(refreshScheduledNotificationEvent(reopenedEscalation, {
      ...scope,
      reopenedAt: '2026-07-19T09:00:00.000Z',
    })).toBeUndefined()
    expect(refreshScheduledNotificationEvent(reopenedEscalation, scope)).toBeUndefined()
    // Moved to another Project: a fresh escalation is keyed for it, so the old one is dropped.
    expect(refreshScheduledNotificationEvent(
      { ...escalation, projectId: 'other' },
      { ...scope, projectId: 'other' },
      'platform',
    )).toBeUndefined()
    for (const scheduled of [dueSoon, reminder, stale, escalation]) {
      expect(refreshScheduledNotificationEvent(scheduled, { ...scope, archived: true })).toBeUndefined()
    }

    const directory: ProjectDirectoryItem[] = [
      { entryType: 'project-member', projectId: 'platform', memberKey: 'Lead@Example.com', role: 'manager' },
      { entryType: 'project-member', projectId: 'platform', memberKey: 'viewer@example.com', role: 'viewer' },
      {
        entryType: 'project-member',
        projectId: 'platform',
        memberKey: 'former@example.com',
        role: 'manager',
        archivedAt: '2026-07-01T00:00:00.000Z',
      },
    ]
    expect(isCurrentEscalationManager(escalation, 'lead@example.com', directory)).toBe(true)
    expect(isCurrentEscalationManager(escalation, 'former@example.com', directory)).toBe(false)
    expect(isCurrentEscalationManager(escalation, 'viewer@example.com', directory)).toBe(false)
    expect(isCurrentEscalationManager({ ...escalation, projectId: 'other' }, 'lead@example.com', directory))
      .toBe(false)
    expect(isCurrentEscalationManager(dueSoon, 'viewer@example.com', [])).toBe(true)
  })

  test('retries corrupt projection preferences without receipts and recovers after repair', async () => {
    const keys = ['PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const valid = { ...DEFAULT_NOTIFICATION_PREFERENCES, itemType: 'preferences', version: 1,
      channels: { inApp: true, email: false, push: false, slack: true }, slackEnabledAt: '2026-09-26T10:00:00.000Z' }
    let broken: Record<string, unknown> = valid
    const notifications: Array<Record<string, unknown>> = []
    const receipts = new Map<string, Record<string, unknown>>()
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        expect(command.input.ConsistentRead).toBe(true)
        if (command.input.TableName === 'PROCESSED_AUDIT_EVENTS_TABLE_NAME') {
          return { Item: receipts.get(JSON.stringify(command.input.Key)), $metadata: {} }
        }
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = command.input.Key?.recordKey
          if (typeof recordKey !== 'string') throw new Error('Missing membership key')
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        if (command.input.TableName === 'NOTIFICATIONS_TABLE_NAME') {
          const recipient = command.input.Key?.recipientKey
          return { Item: recipient === 'workspace-1#broken@example.test' ? broken
            : recipient === 'workspace-1#healthy@example.test' ? valid : undefined, $metadata: {} }
        }
      }
      const puts = command instanceof TransactWriteCommand ? command.input.TransactItems?.flatMap((item) => item.Put ? [item.Put] : [])
        : command instanceof PutCommand ? [command.input] : undefined
      if (!puts) throw new Error('Unexpected projection command')
      for (const put of puts) {
        if (!put.Item) throw new Error('Missing projection item')
        if (put.TableName === 'NOTIFICATIONS_TABLE_NAME') notifications.push(put.Item)
        else receipts.set(JSON.stringify({ consumerName: put.Item.consumerName, eventId: put.Item.eventId }), put.Item)
      }
      return { $metadata: {} }
    })
    const batch = { Records: ['broken', 'healthy', 'legacy'].map((recipient) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: recipient, NewImage: {
        eventId: { S: recipient }, eventType: { S: 'automation.notification.requested' }, workspaceId: { S: 'workspace-1' },
        occurredAt: { S: '2026-09-26T11:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: { notificationCandidates: { L: [{ M: { memberKey: { S: `${recipient}@example.test` }, reason: { S: 'automation' } } }] } } },
      } },
    })) }
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
    }
    try {
      for (const corrupt of [
        { ...valid, frequency: 'invalid' }, { ...valid, quietHours: { ...valid.quietHours, timeZone: 'invalid' } },
        { ...valid, channels: { ...valid.channels, slack: 'true' } }, { ...valid, version: '1' },
      ]) {
        broken = corrupt
        notifications.length = 0
        receipts.clear()
        expect(await processCollaborationProjectionBatch(batch, dependencies)).toEqual({ batchItemFailures: [{ itemIdentifier: 'broken' }] })
        expect(notifications).toHaveLength(2)
        expect([...receipts.values()].some((receipt) => receipt.eventId === 'broken')).toBe(false)
        expect(notifications.find((item) => item.eventId === 'healthy')?.slackQueueShard).toBeDefined()
        expect(notifications.find((item) => item.eventId === 'legacy')?.slackQueueShard).toBeUndefined()
        broken = valid
        expect(await processCollaborationProjectionBatch(batch, dependencies)).toEqual({ batchItemFailures: [] })
        expect(notifications).toHaveLength(3)
        expect(notifications.find((item) => item.eventId === 'broken')?.slackQueueShard).toBeDefined()
        expect(await processCollaborationProjectionBatch(batch, dependencies)).toEqual({ batchItemFailures: [] })
        expect(notifications).toHaveLength(3)
      }
      expect(errors).toHaveBeenCalledTimes(4)
      expect(errors.mock.calls.every(([, error]) => error instanceof Error && error.message === 'Invalid stored notification preferences.')).toBe(true)
    } finally {
      send.mockRestore()
      errors.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('projects a scheduled Analytics delivery to its recipient and re-checks Team access for external delivery', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    /** Writes one delivery through the public notifier and parses the captured outbox row. */
    const delivery = async (visibility: 'shared' | 'team') => {
      const items: Record<string, unknown>[] = []
      const notify = createAnalyticsDeliveryAuditNotifier({
        auditEventsTableName: 'audit-events',
        auditRetentionDays: 30,
        documentClient: {
          async send(command) {
            if (command.input.Item) items.push(command.input.Item)
            return {}
          },
        },
      })
      await notify({
        report: {
          schemaVersion: 1, id: 'weekly-report', workspaceId: 'workspace-1', name: 'Weekly portfolio', visibility,
          ...(visibility === 'team' ? { teamId: 'core' } : {}), ownerMemberKey: 'owner@example.com', timeZone: 'UTC',
          revision: 1, filter: { period: { from: '2026-07-01T00:00:00.000Z', to: '2026-07-31T23:59:59.999Z' } },
          widgets: [], createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z',
        },
        snapshotId: 'snapshot-1',
        receipt: { workspaceId: 'workspace-1', reportId: 'weekly-report', occurrenceKey: 'occurrence', reportRevision: 1,
          format: 'csv', snapshotId: 'snapshot-1', recipientMemberKeys: [memberKey], createdAt: '2026-07-12T12:00:00.000Z' },
        recipientMemberKey: memberKey,
        deliveredAt: '2026-07-12T12:00:00.000Z',
      })
      const [item] = items
      return item ? parseAuditProjectionEvent(item) : undefined
    }
    const shared = await delivery('shared')
    const team = await delivery('team')
    if (!shared || !team) throw new Error('Analytics delivery events must parse.')
    // The system actor never removes the recipient, and the row keeps the report link and title.
    const [candidate] = groupNotificationCandidates(shared)
    expect(candidate).toEqual({ memberKey, reasons: ['report-recipient'] })
    if (!candidate) throw new Error('Analytics delivery must have one candidate.')
    expect(createNotificationProjectionItem(shared, candidate, createNotificationProjectionDeliveryState(
      `${shared.workspaceId}#${memberKey}`, shared.occurredAt, DEFAULT_NOTIFICATION_PREFERENCES, unscopedRoutingSubject,
    ))).toMatchObject({
      eventType: 'analytics.report.delivered',
      entityId: 'weekly-report',
      title: 'Weekly portfolio',
      deepLink: '/reports?v=1&report=weekly-report&snapshot=snapshot-1',
    })
    expect(team.teamId).toBe('core')

    let role = 'member'
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({
      Item: { entryType: 'workspace-member', memberKey, role, status: 'active' }, $metadata: {},
    }))
    const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
    const cache = createNotificationDeliveryAuthorizationCache()
    cache.expiresAt = Date.now() + 60_000
    cache.directories.set('workspace-1', Promise.resolve([{ entryType: 'team', teamId: 'core' }]))
    try {
      expect(await authorizeNotificationDelivery(shared, memberKey, identity, cache)).toBe(true)
      // A Team report goes out only while the recipient can still read that Team.
      expect(await authorizeNotificationDelivery(team, memberKey, identity, cache)).toBe(false)
      cache.directories.set('workspace-1', Promise.resolve([
        { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
        { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
      ]))
      expect(await authorizeNotificationDelivery(team, memberKey, identity, cache)).toBe(true)
      // One readable Project is enough, as for the report itself; the generic Team rule needs all.
      cache.directories.set('workspace-1', Promise.resolve([
        { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
        { entryType: 'project', teamId: 'core', projectId: 'private' },
        { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
      ]))
      expect(await authorizeNotificationDelivery(team, memberKey, identity, cache)).toBe(true)
      expect(await authorizeNotificationDelivery({ ...team, eventType: 'work-item.updated' }, memberKey, identity, cache)).toBe(false)
      // A Team workload event follows the workload API, which shows the Team through any visible Project.
      const workload = { ...team, eventType: 'workload.time-off.approved', entityType: 'team-workload', entityId: 'core' }
      expect(await authorizeNotificationDelivery(workload, memberKey, identity, cache)).toBe(true)
      // A workload event for one Project still needs that Project.
      expect(await authorizeNotificationDelivery({ ...workload, projectId: 'private' }, memberKey, identity, cache)).toBe(false)
      // An overload event names a member, so only that member's Projects count, for a legacy
      // membership and for an Enterprise grant alike.
      const overloaded = { ...workload, eventType: 'workload.overloaded', workloadMemberKey: 'loaded@example.com' }
      cache.directories.set('workspace-1', Promise.resolve([
        { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
        { entryType: 'project', teamId: 'core', projectId: 'private' },
        { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
        { entryType: 'project-member', teamId: 'core', projectId: 'private', memberKey: 'loaded@example.com', role: 'member' },
      ]))
      expect(await authorizeNotificationDelivery(overloaded, memberKey, identity, cache)).toBe(false)
      /**
       * Builds an Enterprise snapshot that grants the recipient Work Item read on one Project.
       *
       * @param projectId - Project the custom reader role is scoped to.
       * @returns Snapshot with that single direct Project-scoped assignment.
       */
      const grant = (projectId: string) => createRealtimeEnterpriseSnapshot({
        roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'assignment-w', principalKind: 'member', principalId: memberKey,
          roleId: 'custom:reader', source: 'direct', scope: { workspaceId: 'workspace-1', kind: 'project', targetId: projectId } }],
        customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:reader', name: 'Reader', permissions: ['work-items.read'],
          guestAssignable: true, revision: 1, createdAt: shared.occurredAt, updatedAt: shared.occurredAt }],
      })
      // An Enterprise grant on another Project of the Team does not reveal the member.
      cache.enterpriseSnapshots.clear()
      expect(await authorizeNotificationDelivery(overloaded, memberKey, { getSnapshot: async () => grant('platform') }, cache)).toBe(false)
      cache.enterpriseSnapshots.clear()
      expect(await authorizeNotificationDelivery(overloaded, memberKey, { getSnapshot: async () => grant('private') }, cache)).toBe(true)
      cache.enterpriseSnapshots.clear()
      // A retained legacy membership in the member's Project and an Enterprise grant on another
      // Project do not combine: the authoritative Enterprise check decides.
      cache.directories.set('workspace-1', Promise.resolve([
        { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
        { entryType: 'project', teamId: 'core', projectId: 'private' },
        { entryType: 'project-member', teamId: 'core', projectId: 'private', memberKey, role: 'manager' },
        { entryType: 'project-member', teamId: 'core', projectId: 'private', memberKey: 'loaded@example.com', role: 'member' },
      ]))
      expect(await authorizeNotificationDelivery(overloaded, memberKey, { getSnapshot: async () => grant('platform') }, cache)).toBe(false)
      cache.enterpriseSnapshots.clear()
      // A legacy membership in the member's Project is enough without Enterprise roles.
      cache.directories.set('workspace-1', Promise.resolve([
        { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'private' },
        { entryType: 'project-member', teamId: 'core', projectId: 'private', memberKey, role: 'manager' },
        { entryType: 'project-member', teamId: 'core', projectId: 'private', memberKey: 'loaded@example.com', role: 'member' },
      ]))
      expect(await authorizeNotificationDelivery(overloaded, memberKey, identity, cache)).toBe(true)
      expect(await authorizeNotificationDelivery({ ...overloaded, workloadMemberKey: undefined }, memberKey, identity, cache)).toBe(false)
      // A recipient downgraded to Workspace guest loses it, as the workload API rejects guests.
      role = 'guest'
      expect(await authorizeNotificationDelivery(overloaded, memberKey, identity, cache)).toBe(false)
      role = 'member'
      cache.directories.set('workspace-1', Promise.resolve([
        { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
        { entryType: 'project', teamId: 'core', projectId: 'private' },
        { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
      ]))
      // An Enterprise recipient whose Work Item read covers one Project reads shared reports, as
      // the Analytics routes and Inbox allow; the generic rule needs a Workspace-wide grant.
      let scoped = createRealtimeEnterpriseSnapshot({
        roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'assignment-1', principalKind: 'member', principalId: memberKey,
          roleId: 'custom:reader', source: 'direct', scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform' } }],
        customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:reader', name: 'Reader', permissions: ['work-items.read'],
          guestAssignable: true, revision: 1, createdAt: shared.occurredAt, updatedAt: shared.occurredAt }],
      })
      const scopedIdentity = { getSnapshot: async () => scoped }
      cache.enterpriseSnapshots.clear()
      expect(await authorizeNotificationDelivery(shared, memberKey, scopedIdentity, cache)).toBe(true)
      expect(await authorizeNotificationDelivery(team, memberKey, scopedIdentity, cache)).toBe(true)
      expect(await authorizeNotificationDelivery({ ...shared, eventType: 'work-item.updated' }, memberKey, scopedIdentity, cache))
        .toBe(false)
      // The same grant on a Project outside the Team does not open the Team report.
      scoped = { ...scoped, roleAssignments: scoped.roleAssignments.map((assignment) =>
        ({ ...assignment, scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'elsewhere' } })) }
      cache.directories.set('workspace-1', Promise.resolve([
        { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
        { entryType: 'team', teamId: 'other' }, { entryType: 'project', teamId: 'other', projectId: 'elsewhere' },
      ]))
      cache.enterpriseSnapshots.clear()
      expect(await authorizeNotificationDelivery(shared, memberKey, scopedIdentity, cache)).toBe(true)
      expect(await authorizeNotificationDelivery(team, memberKey, scopedIdentity, cache)).toBe(false)
      // Without any Work Item read, the shared report stays in-app only.
      cache.enterpriseSnapshots.clear()
      const unscoped = createRealtimeEnterpriseSnapshot({ roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'assignment-2',
        principalKind: 'member', principalId: memberKey, roleId: 'custom:none', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'workspace' } }],
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:none', name: 'None', permissions: ['workspace.read'],
        guestAssignable: true, revision: 1, createdAt: shared.occurredAt, updatedAt: shared.occurredAt }] })
      expect(await authorizeNotificationDelivery(shared, memberKey, { getSnapshot: async () => unscoped }, cache)).toBe(false)
      cache.enterpriseSnapshots.clear()
      role = 'guest'
      expect(await authorizeNotificationDelivery(shared, memberKey, identity, cache)).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('keeps explicitly selected workspace Automation notifications visible to active guests', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    let active = true
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({
      Item: { entryType: 'workspace-member', memberKey, role: 'guest', status: active ? 'active' : 'removed' }, $metadata: {},
    }))
    const event = createProjectionEvent({ eventType: 'automation.notification.requested',
      notificationCandidates: [{ memberKey, reason: 'automation' }] })
    const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
    try {
      expect(await authorizeNotificationDelivery(event, memberKey, identity)).toBe(true)
      expect(await authorizeNotificationDelivery({ ...event, notificationCandidates: [] }, memberKey, identity)).toBe(false)
      expect(await authorizeNotificationDelivery({ ...event, eventType: 'comment.created' }, memberKey, identity)).toBe(false)
      for (const eventType of ['automation.execution.dead-lettered', 'automation.rule.rate-limited']) {
        expect(await authorizeNotificationDelivery({ ...event, eventType }, memberKey, identity)).toBe(true)
      }
      active = false
      expect(await authorizeNotificationDelivery(event, memberKey, identity)).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('delivers a scope-less requester notification only to its requester', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({
      Item: { entryType: 'workspace-member', memberKey, role: 'guest', status: 'active' }, $metadata: {},
    }))
    const event = createProjectionEvent({ eventType: 'request.requester.rejected',
      notificationCandidates: [{ memberKey, reason: 'requester' }] })
    const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
    try {
      expect(await authorizeNotificationDelivery(event, memberKey, identity)).toBe(true)
      expect(await authorizeNotificationDelivery(event, 'other@example.com', identity)).toBe(false)
      expect(await authorizeNotificationDelivery({ ...event,
        notificationCandidates: [{ memberKey, reason: 'automation' }] }, memberKey, identity)).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('keeps requester notifications in the Inbox even for a member opted in to every channel', () => {
    const previous = process.env.NOTIFICATION_EMAIL_SENDER
    process.env.NOTIFICATION_EMAIL_SENDER = 'notify@example.com'
    const preferences = { ...DEFAULT_NOTIFICATION_PREFERENCES,
      channels: { inApp: true, email: true, push: true, slack: true },
      emailEnabledAt: '2026-07-12T12:00:00.000Z', slackEnabledAt: '2026-07-12T12:00:00.000Z' }
    try {
      const state = createNotificationProjectionDeliveryState('workspace-1#member@example.com', '2026-07-12T12:00:00.000Z',
        preferences, { eventType: 'request.requester.completed', reasons: ['requester'] })
      expect(state.inboxState).toBe('unread')
      expect(state.deliveryChannels).toEqual(['inApp'])
      expect(state.emailQueued).toBeUndefined()
      const other = createNotificationProjectionDeliveryState('workspace-1#member@example.com', '2026-07-12T12:00:00.000Z',
        preferences, { eventType: 'comment.created', reasons: ['mention'] })
      expect(other.emailQueued).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.NOTIFICATION_EMAIL_SENDER
      else process.env.NOTIFICATION_EMAIL_SENDER = previous
    }
  })
  test('never queues delayed events from before the current Slack activation boundary', () => {
    const candidate = { memberKey: 'member@example.com', reasons: ['mention'] }
    const preferences = { ...DEFAULT_NOTIFICATION_PREFERENCES,
      channels: { inApp: true, email: false, push: false, slack: true }, slackEnabledAt: '2026-07-12T12:00:00.000Z' }
    for (const occurredAt of ['2026-07-12T11:59:59.999Z', '2026-07-12T12:00:00.000Z']) {
      const event = createProjectionEvent({ occurredAt })
      const state = createNotificationProjectionDeliveryState('workspace-1#member@example.com', occurredAt, preferences, unscopedRoutingSubject)
      const row = createNotificationProjectionItem(event, candidate, state)
      expect(row.slackQueueShard !== undefined).toBe(occurredAt === preferences.slackEnabledAt)
      expect(row.inAppVisible).toBe(true)
    }
    const state = createNotificationProjectionDeliveryState('workspace-1#member@example.com', '2026-07-12T12:00:00.000Z',
      { ...preferences, slackEnabledAt: undefined }, unscopedRoutingSubject)
    expect(state.deliveryChannels).toEqual(['inApp'])
  })
  test('keeps a weekly report reminder\'s author and week on the row for the Slack and Email recheck', () => {
    const candidate = { memberKey: 'member@example.com', reasons: ['weekly-report'] }
    const preferences = { ...DEFAULT_NOTIFICATION_PREFERENCES,
      channels: { inApp: true, email: false, push: false, slack: true }, slackEnabledAt: '2026-07-12T12:00:00.000Z' }
    const event = createProjectionEvent({
      occurredAt: '2026-07-12T12:00:00.000Z',
      weeklyReportAuthorMemberKey: 'member@example.com',
      weeklyReportWeekStart: '2026-07-06',
    })
    const state = createNotificationProjectionDeliveryState('workspace-1#member@example.com', event.occurredAt, preferences, unscopedRoutingSubject)
    expect(createNotificationProjectionItem(event, candidate, state)).toMatchObject({
      weeklyReportAuthorMemberKey: 'member@example.com',
      weeklyReportWeekStart: '2026-07-06',
    })
  })
  test('queues Web Push only when the deployment configured a VAPID key and the event is inside the opt-in period', () => {
    const previous = process.env.WEB_PUSH_VAPID_PUBLIC_KEY
    const candidate = { memberKey: 'member@example.com', reasons: ['mention'] }
    const preferences = { ...DEFAULT_NOTIFICATION_PREFERENCES,
      channels: { inApp: true, email: false, push: true }, pushEnabledAt: '2026-07-12T12:00:00.000Z' }
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    try {
      for (const key of ['', ecdh.getPublicKey().toString('base64url')]) {
        process.env.WEB_PUSH_VAPID_PUBLIC_KEY = key
        for (const occurredAt of ['2026-07-12T11:59:59.999Z', '2026-07-12T12:00:00.000Z']) {
          const state = createNotificationProjectionDeliveryState('workspace-1#member@example.com', occurredAt, preferences, unscopedRoutingSubject)
          const row = createNotificationProjectionItem(createProjectionEvent({ occurredAt }), candidate, state)
          const queued = Boolean(key) && occurredAt === preferences.pushEnabledAt
          expect(row.deliveryChannels).toContain('push')
          expect(row.pushQueueShard !== undefined).toBe(queued)
          expect(row.pushNextAttemptAt).toBe(queued ? state.deliveryAfter : undefined)
          expect(row.pushDeliveryStatus).toBe(queued ? 'pending' : undefined)
          expect(row.emailQueueShard).toBeUndefined()
        }
      }
    } finally {
      if (previous === undefined) delete process.env.WEB_PUSH_VAPID_PUBLIC_KEY
      else process.env.WEB_PUSH_VAPID_PUBLIC_KEY = previous
    }
  })
  test('queues Email only when the deployment configured a sender and the event is inside the opt-in period', () => {
    const previous = process.env.NOTIFICATION_EMAIL_SENDER
    const candidate = { memberKey: 'member@example.com', reasons: ['mention'] }
    const preferences = { ...DEFAULT_NOTIFICATION_PREFERENCES,
      channels: { inApp: true, email: true, push: false }, emailEnabledAt: '2026-07-12T12:00:00.000Z' }
    try {
      for (const sender of ['', 'notify@example.com']) {
        process.env.NOTIFICATION_EMAIL_SENDER = sender
        for (const occurredAt of ['2026-07-12T11:59:59.999Z', '2026-07-12T12:00:00.000Z']) {
          const state = createNotificationProjectionDeliveryState('workspace-1#member@example.com', occurredAt, preferences, unscopedRoutingSubject)
          const row = createNotificationProjectionItem(createProjectionEvent({ occurredAt }), candidate, state)
          const queued = Boolean(sender) && occurredAt === preferences.emailEnabledAt
          expect(row.deliveryChannels).toContain('email')
          expect(row.emailQueueShard !== undefined).toBe(queued)
          expect(row.emailNextAttemptAt).toBe(queued ? state.deliveryAfter : undefined)
          expect(row.emailDeliveryStatus).toBe(queued ? 'pending' : undefined)
          expect(row.slackQueueShard).toBeUndefined()
        }
      }
    } finally {
      if (previous === undefined) delete process.env.NOTIFICATION_EMAIL_SENDER
      else process.env.NOTIFICATION_EMAIL_SENDER = previous
    }
  })
  test('preserves approval source and requires current file visibility and Files permission', async () => {
    const keys = ['WORK_ITEMS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    const event = createProjectionEvent({ eventType: 'approval.requested', teamId: 'core', projectId: 'platform', issueId: 'example',
      targetId: 'approval-1', fileId: 'file-1', notificationCandidates: [{ memberKey, reason: 'approval-requested' }] })
    const candidate = { memberKey, reasons: ['approval-requested'] }
    const row = createNotificationProjectionItem(event, candidate, createNotificationProjectionDeliveryState(
      `${event.workspaceId}#${memberKey}`, event.occurredAt, DEFAULT_NOTIFICATION_PREFERENCES, unscopedRoutingSubject,
    ))
    expect(row).toMatchObject({ targetId: 'approval-1', fileId: 'file-1' })
    const cache = createNotificationDeliveryAuthorizationCache()
    cache.expiresAt = Date.now() + 60_000
    cache.directories.set(event.workspaceId, Promise.resolve([
      { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
    ]))
    const snapshot = createRealtimeEnterpriseSnapshot({
      roleAssignments: [{ workspaceId: event.workspaceId, assignmentId: 'assignment-1', principalKind: 'member', principalId: memberKey,
        roleId: 'custom:reader', source: 'direct', scope: { workspaceId: event.workspaceId, kind: 'workspace' } }],
      customRoles: [{ workspaceId: event.workspaceId, roleId: 'custom:reader', name: 'Reader', permissions: ['work-items.read'],
        guestAssignable: true, revision: 1, createdAt: event.occurredAt, updatedAt: event.occurredAt }],
    })
    const identity = { getSnapshot: async () => snapshot }
    const reads: ApprovalNotificationSource[] = []
    let visible = true
    /** Exercises one fresh source read on every delivery. */
    const readApproval = async (source: ApprovalNotificationSource) => { reads.push(source); return visible }
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected command')
      return { Item: command.input.TableName === 'WORK_ITEMS_TABLE_NAME' ? createRealtimeWorkItem()
        : { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {} }
    })
    try {
      /** Reuses the directory snapshot while checking current Files permissions and visibility. */
      const authorize = () => authorizeNotificationDelivery(event, memberKey, identity, cache, undefined, undefined, readApproval)
      expect(await authorize()).toBe(false)
      snapshot.customRoles[0]!.permissions = ['files.read']
      expect(await authorize()).toBe(true)
      visible = false
      expect(await authorize()).toBe(false)
      expect(reads).toHaveLength(3)
      expect(reads[0]).toEqual({ workspaceId: event.workspaceId, teamId: 'core', issueId: 'example',
        approvalId: 'approval-1', fileId: 'file-1', guest: false })
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('rechecks all assignee-only reasons while preserving independent mention delivery', async () => {
    const keys = ['WORK_ITEMS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    const current = createRealtimeWorkItem()
    const event = createProjectionEvent({ eventType: 'work-item.updated', teamId: 'core', projectId: 'platform', issueId: 'example' })
    const cache = createNotificationDeliveryAuthorizationCache()
    cache.expiresAt = Date.now() + 60_000
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    cache.directories.set(event.workspaceId, Promise.resolve([
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
    ]))
    const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected command')
      expect(command.input.ConsistentRead).toBe(true)
      return { Item: command.input.TableName === 'WORK_ITEMS_TABLE_NAME' ? current
        : { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {} }
    })
    try {
      for (const reason of ['assignee', 'assignment', 'due', 'due-date-change', 'overdue', 'schedule-change', 'status-change']) {
        event.notificationCandidates = [{ memberKey, reason }]
        current.assigneeUserId = memberKey
        expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(true)
        current.assigneeUserId = 'new-owner@example.com'
        expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(false)
      }
      event.notificationCandidates = [{ memberKey, reason: 'assignment' }, { memberKey, reason: 'mention' }]
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(true)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('re-evaluates scanned due-soon and escalation stages in the current schedule time zone at delivery', async () => {
    const keys = ['WORK_ITEMS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    const schedule = createDefaultDueDateWorkItemSchedule('2026-07-15')
    const current = createRealtimeWorkItem({ dueDate: '2026-07-15', schedule })
    const withTimeZone = (timeZone: string) => {
      current.schedule = { ...schedule, calendarPolicy: { ...schedule.calendarPolicy, timeZone } }
    }
    const cache = createNotificationDeliveryAuthorizationCache()
    cache.expiresAt = Date.now() + 60_000
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    cache.directories.set('workspace-1', Promise.resolve([
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
    ]))
    const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected command')
      return { Item: command.input.TableName === 'WORK_ITEMS_TABLE_NAME' ? current
        : { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {} }
    })
    // Shaped as the Slack worker rebuilds it from the queued notification row.
    const dueSoon = createProjectionEvent({
      eventType: 'work-item.due-soon', teamId: 'core', projectId: 'platform', issueId: 'example',
      dueDate: '2026-07-15', daysUntilDue: 3,
      notificationCandidates: [{ memberKey, reason: 'due-soon' }],
    })
    try {
      // 2026-07-12T03:00Z is 07-12 in Tokyo (3 days out) but still 07-11 in Los Angeles (4 days out).
      setSystemTime(new Date('2026-07-12T03:00:00.000Z'))
      withTimeZone('Asia/Tokyo')
      expect(await authorizeNotificationDelivery(dueSoon, memberKey, identity, cache)).toBe(true)
      withTimeZone('America/Los_Angeles')
      expect(await authorizeNotificationDelivery(dueSoon, memberKey, identity, cache)).toBe(false)
    } finally {
      setSystemTime()
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('authorizes a timesheet reminder against its entry Project, not every Team Project', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    const cache = createNotificationDeliveryAuthorizationCache()
    cache.expiresAt = Date.now() + 60_000
    cache.directories.set('workspace-1', Promise.resolve([
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project', teamId: 'core', projectId: 'secret' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'member' },
    ]))
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected command')
      return { Item: { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {} }
    })
    const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
    const reminder = createProjectionEvent({
      eventType: TIMESHEET_REMINDER_EVENT_TYPE, teamId: 'core', projectId: 'platform',
      scopeKey: 'workspace-1#team#core', entityId: 'team/core/timesheet',
      timeEntryIds: ['entry-1'], timesheetDueBefore: '2026-07-05T00:00:00.000Z',
      notificationCandidates: [{ memberKey, reason: 'timesheet' }],
    })
    try {
      expect(await authorizeNotificationDelivery(reminder, memberKey, identity, cache)).toBe(true)
      // The member cannot read the other Project, nor the Team as a whole.
      expect(await authorizeNotificationDelivery({ ...reminder, projectId: 'secret' }, memberKey, identity, cache)).toBe(false)
      expect(await authorizeNotificationDelivery({ ...reminder, projectId: undefined }, memberKey, identity, cache)).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('suppresses deleted Cognito recipients in both delivery paths but retries transient provider errors', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    let errorName: string | undefined
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => {
      if (errorName) throw Object.assign(new Error('Cognito unavailable'), { name: errorName })
      return { Groups: [], $metadata: {} }
    })
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({
      Item: { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {},
    }))
    try {
      for (const eventType of ['comment.created', 'document.comment.created']) {
        const event = createProjectionEvent({ eventType, entityId: 'source-1' })
        const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
        /** Starts an independent delivery check with a fresh current-user lookup. */
        const authorize = () => {
          const cache = createNotificationDeliveryAuthorizationCache()
          cache.expiresAt = Date.now() + 60_000
          cache.directories.set(event.workspaceId, Promise.resolve([]))
          return authorizeNotificationDelivery(event, memberKey, identity, cache, async () => {
            if (errorName) throw new Error('Deleted or unavailable recipient reached document access')
            return {}
          })
        }
        errorName = undefined
        expect(await authorize()).toBe(true)
        errorName = 'UserNotFoundException'
        expect(await authorize()).toBe(false)
        errorName = 'TooManyRequestsException'
        await expect(authorize()).rejects.toThrow('Cognito unavailable')
      }
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('normalizes administrator groups and rechecks revocation before every scoped and document delivery', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID', 'SYSTEM_ADMIN_GROUPS']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    process.env.SYSTEM_ADMIN_GROUPS = 'admins, operators , '
    const memberKey = 'member@example.com'
    let isAdmin = true
    let groupReads = 0
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => {
      groupReads += 1
      return { Groups: isAdmin ? [{ GroupName: 'operators' }] : [], $metadata: {} }
    })
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({
      Item: { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {},
    }))
    try {
      for (const eventType of ['comment.created', 'document.comment.created']) {
        const event = createProjectionEvent({ eventType, entityId: 'source-1', teamId: 'core', projectId: 'platform' })
        const cache = createNotificationDeliveryAuthorizationCache()
        cache.expiresAt = Date.now() + 60_000
        cache.directories.set(event.workspaceId, Promise.resolve([
          { entryType: 'team', teamId: 'core' }, { entryType: 'project', teamId: 'core', projectId: 'platform' },
        ]))
        /** Reuses the same directory cache while requiring a fresh Cognito group read. */
        const authorize = () => authorizeNotificationDelivery(event, memberKey,
          { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }, cache, async (request) => {
            if (!request.access?.isSystemAdmin) throw new DocumentError(403, 'DocumentViewDenied', 'Administrator access revoked')
            return {}
          })
        isAdmin = true
        expect(await authorize()).toBe(true)
        isAdmin = false
        expect(await authorize()).toBe(false)
      }
      expect(groupReads).toBe(4)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('evaluates workspace Planning access and preserves only currently subscribed watcher delivery', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'PLANNING_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    const nextDueAt = '2026-07-12T09:00:00.000Z'
    let subscribed = true
    let role = 'member'
    let ownerMemberKey = 'owner@example.com'
    const event = createProjectionEvent({ eventType: 'planning-update.reminder', entityId: 'initiative/launch',
      planningTargetType: 'initiative', planningTargetId: 'launch', planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#launch',
      planningNextDueAt: nextDueAt, planningNotificationKind: 'reminder',
      notificationCandidates: [{ memberKey, reason: 'watcher' }] })
    let groupReads = 0
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof AdminListGroupsForUserCommand)) throw new Error('Unexpected Cognito command')
      groupReads += 1
      expect(command.input.Username).toBe(memberKey)
      return command.input.NextToken
        ? { Groups: [{ GroupName: 'current-group' }], $metadata: {} }
        : { Groups: [{ GroupName: 'unrelated-group' }], NextToken: 'page-2', $metadata: {} }
    })
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected command')
      expect(command.input.ConsistentRead).toBe(true)
      const key = command.input.Key
      if (key?.recordKey === event.planningTargetRecordKey) return { Item: {
        workspaceId: event.workspaceId, recordKey: event.planningTargetRecordKey, entryType: 'planning-update-target',
        target: { type: 'initiative', entityId: 'launch' }, latestVersion: 0, updatedAt: event.occurredAt,
        cadence: { updateOwnerMemberKey: ownerMemberKey, cadence: { unit: 'week', count: 1 },
          nextDueAt, reminderHoursBefore: 24, timeZone: 'UTC' },
      }, $metadata: {} }
      if (key?.recordKey === 'ENTITY#launch') return { Item: { workspaceId: event.workspaceId, recordKey: 'ENTITY#launch',
        entryType: 'planning-entity', type: 'initiative', id: 'launch' }, $metadata: {} }
      if (key?.recordKey === `WATCHER#${memberKey}`) return { Item: { ...key, entryType: 'watcher', memberKey,
        state: subscribed ? 'subscribed' : 'unsubscribed' }, $metadata: {} }
      return { Item: { entryType: 'workspace-member', memberKey, role, status: 'active' }, $metadata: {} }
    })
    try {
      const snapshot = createRealtimeEnterpriseSnapshot({
        roleAssignments: [{ workspaceId: event.workspaceId, assignmentId: 'assignment-1', principalKind: 'directory-group',
          principalId: 'current-group', roleId: 'custom:planning-reader', source: 'direct',
          scope: { workspaceId: event.workspaceId, kind: 'workspace' } }],
        customRoles: [{ workspaceId: event.workspaceId, roleId: 'custom:planning-reader', name: 'Reader',
          permissions: ['planning.read'], guestAssignable: true, revision: 1, createdAt: event.occurredAt, updatedAt: event.occurredAt }],
      })
      const cache = createNotificationDeliveryAuthorizationCache()
      cache.expiresAt = Date.now() + 60_000
      const identity = { getSnapshot: async () => snapshot }
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(true)
      subscribed = false
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(false)
      subscribed = true
      snapshot.customRoles[0]!.permissions = ['documents.read']
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(false)
      snapshot.roleAssignments = []
      role = 'guest'
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(false)
      role = 'member'
      ownerMemberKey = memberKey
      event.notificationCandidates = [{ memberKey, reason: 'reminder' }]
      snapshot.roleAssignments = [{ workspaceId: event.workspaceId, assignmentId: 'assignment-2', principalKind: 'member',
        principalId: memberKey, roleId: 'custom:planning-reader', source: 'direct',
        scope: { workspaceId: event.workspaceId, kind: 'workspace' } }]
      snapshot.customRoles[0]!.permissions = ['work-items.read']
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(false)
      snapshot.customRoles[0]!.permissions = ['work-items.write']
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(true)
      snapshot.customRoles[0]!.permissions = ['planning.write']
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(true)
      expect(groupReads).toBe(12)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('requires the captured and current Initiative scope before delivering Planning comment text', async () => {
    const keys = [
      'WORKSPACE_ACCESS_TABLE_NAME', 'PLANNING_TABLE_NAME', 'COLLABORATION_TABLE_NAME',
      'PROJECT_DIRECTORY_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    let initiativeProjectId = 'platform'
    let secretMember = false
    let subscribed = false
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send')
      .mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof QueryCommand && command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
        return { Items: [
          { entryType: 'team', teamId: 'core' },
          { entryType: 'project', teamId: 'core', projectId: 'platform' },
          { entryType: 'project', teamId: 'core', projectId: 'secret' },
          { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
          ...(secretMember
            ? [{ entryType: 'project-member', teamId: 'core', projectId: 'secret', memberKey, role: 'viewer' }]
            : []),
        ], $metadata: {} }
      }
      if (!(command instanceof GetCommand)) throw new Error('Unexpected command')
      const key = command.input.Key
      if (command.input.TableName === 'PLANNING_TABLE_NAME') {
        expect(command.input.ConsistentRead).toBe(true)
        if (key?.recordKey === 'UPDATE_TARGET#INITIATIVE#launch') return { Item: {
          workspaceId: 'workspace-1', recordKey: key.recordKey, entryType: 'planning-update-target',
          target: { type: 'initiative', entityId: 'launch' }, latestVersion: 1, updatedAt: '2026-07-12T12:00:00.000Z',
        }, $metadata: {} }
        if (key?.recordKey === 'ENTITY#launch') return { Item: {
          workspaceId: 'workspace-1', recordKey: 'ENTITY#launch', entryType: 'planning-entity',
          type: 'initiative', id: 'launch', teamId: 'core', projectId: initiativeProjectId,
        }, $metadata: {} }
        return { $metadata: {} }
      }
      if (key?.recordKey === `WATCHER#${memberKey}`) return { Item: { ...key, entryType: 'watcher', memberKey,
        state: subscribed ? 'subscribed' : 'unsubscribed' }, $metadata: {} }
      return { Item: { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {} }
    })
    try {
      const event = createProjectionEvent({
        eventType: 'planning-update.commented', entityId: 'initiative/launch', teamId: 'core', projectId: 'platform',
        planningTargetType: 'initiative', planningTargetId: 'launch',
        planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#launch',
        notificationCandidates: [{ memberKey, reason: 'update-author' }],
      })
      const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
      const authorize = (candidate = event) => authorizeNotificationDelivery(
        candidate, memberKey, identity, createNotificationDeliveryAuthorizationCache(),
      )
      expect(await authorize()).toBe(true)
      // Moved to a Project the recipient cannot read.
      initiativeProjectId = 'secret'
      expect(await authorize()).toBe(false)
      secretMember = true
      expect(await authorize()).toBe(true)
      // The captured scope still has to be readable after the move.
      initiativeProjectId = 'platform'
      secretMember = false
      expect(await authorize({ ...event, projectId: 'secret' })).toBe(false)
      // A watcher-only delivery requires a current subscription.
      const watcherOnly = { ...event, notificationCandidates: [{ memberKey, reason: 'watcher' }] }
      expect(await authorize(watcherOnly)).toBe(false)
      subscribed = true
      expect(await authorize(watcherOnly)).toBe(true)
      expect(await authorize({ ...event, planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#other' })).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('uses current Triage restrictions, owner and Project before external delivery', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const memberKey = 'member@example.com'
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({
      Item: { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {},
    }))
    try {
      const event = createProjectionEvent({ eventType: 'triage.assigned', teamId: 'core', triageEntryId: 'entry-1',
        projectId: 'platform', notificationCandidates: [{ memberKey, reason: 'triage-assignment' }] })
      const cache = createNotificationDeliveryAuthorizationCache()
      cache.expiresAt = Date.now() + 60_000
      cache.directories.set(event.workspaceId, Promise.resolve([
        { entryType: 'team', teamId: 'core' },
        { entryType: 'project', teamId: 'core', projectId: 'platform' },
        { entryType: 'project', teamId: 'core', projectId: 'private' },
        { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey, role: 'viewer' },
      ]))
      const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
      const current = { permission: { visibility: 'full', canReply: false, guestVisible: false, checkedAt: event.occurredAt },
        retention: { expiresAt: '2099-01-01T00:00:00.000Z' }, projectId: 'platform', ownerUserId: memberKey,
      } satisfies NonNullable<Awaited<ReturnType<NonNullable<Parameters<typeof authorizeNotificationDelivery>[5]>>>>
      /** Authorizes the same queued event against the current mutable Triage source. */
      const authorize = () => authorizeNotificationDelivery(event, memberKey, identity, cache, undefined, async () => current)
      expect(await authorize()).toBe(true)
      current.projectId = 'private'
      expect(await authorize()).toBe(false)
      current.projectId = 'platform'
      current.ownerUserId = 'other@example.com'
      expect(await authorize()).toBe(false)
      current.ownerUserId = memberKey
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache, undefined, async () => ({
        ...current, permission: { ...current.permission, visibility: 'metadata-only' },
      }))).toBe(false)
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache, undefined, async () => ({
        ...current, retention: { ...current.retention, redactedAt: event.occurredAt },
      }))).toBe(false)
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache, undefined, async () => ({
        permission: current.permission, retention: current.retention, ownerUserId: memberKey,
      }))).toBe(false)
      const snapshot = createRealtimeEnterpriseSnapshot({
        roleAssignments: [{ workspaceId: event.workspaceId, assignmentId: 'assignment-1', principalKind: 'member',
          principalId: memberKey, roleId: 'custom:documents-only', source: 'direct',
          scope: { workspaceId: event.workspaceId, kind: 'workspace' } }],
        customRoles: [{ workspaceId: event.workspaceId, roleId: 'custom:documents-only', name: 'Documents only',
          permissions: ['documents.read'], guestAssignable: false, revision: 1,
          createdAt: event.occurredAt, updatedAt: event.occurredAt }],
      })
      cache.enterpriseSnapshots.set(event.workspaceId, Promise.resolve(snapshot))
      expect(await authorize()).toBe(false)
      snapshot.customRoles[0]!.permissions = ['work-items.read']
      expect(await authorize()).toBe(true)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('rechecks current document visibility for a queued mention even without Work Item scope', async () => {
    const keys = ['WORKSPACE_ACCESS_TABLE_NAME', 'COGNITO_USER_POOL_ID']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const reads: GetDocumentRequest[] = []
    const commands: unknown[] = []
    const memberKey = 'member@example.com'
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      commands.push(command)
      return { Item: { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {} }
    })
    try {
      const event = createProjectionEvent({ eventType: 'document.comment.created', entityId: 'private-document' })
      const cache = createNotificationDeliveryAuthorizationCache()
      cache.expiresAt = Date.now() + 60_000
      cache.directories.set(event.workspaceId, Promise.resolve([]))
      const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache, async (request) => {
        reads.push(request)
        throw new DocumentError(403, 'DocumentViewDenied', 'Denied')
      })).toBe(false)
      expect(reads).toEqual([{ workspaceId: event.workspaceId, documentId: 'private-document', access: {
        memberKey, workspaceRole: 'member', isSystemAdmin: false, projectRoles: {},
      } }])
      expect(commands[0]).toBeInstanceOf(GetCommand)
      if (commands[0] instanceof GetCommand) expect(commands[0].input.ConsistentRead).toBe(true)
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache, async () => ({}))).toBe(true)
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache, async () => {
        throw new DocumentError(403, 'DocumentViewDenied', 'Grant revoked')
      })).toBe(false)
      expect(await authorizeNotificationDelivery(event, memberKey, identity, cache)).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })
  test('queues only opted-in Slack notifications at the planned delivery time', () => {
    const event = createProjectionEvent()
    for (const slack of [true, false]) {
      const state = createNotificationProjectionDeliveryState('workspace-1#member@example.com', event.occurredAt, {
        version: 0, channels: { inApp: false, email: false, push: false, slack }, slackEnabledAt: event.occurredAt,
        frequency: 'hourly', quietHours: { enabled: false, start: '22:00', end: '07:00', timeZone: 'UTC' },
      }, unscopedRoutingSubject)
      const item = createNotificationProjectionItem(event, { memberKey: 'member@example.com', reasons: ['mention'] }, state)
      expect(item.slackNextAttemptAt).toBe(slack ? state.deliveryAfter : undefined)
      expect(item.slackDeliveryStatus).toBe(slack ? 'pending' : undefined)
      expect(item.slackQueueShard !== undefined).toBe(slack)
      expect(item.inAppVisible).toBe(false)
    }
  })
  test('deduplicates recipients and excludes actor by Workspace member key', () => {
    const grouped = groupNotificationCandidates(createProjectionEvent({
      notificationCandidates: [
        { memberKey: 'AUTHOR@example.com', reason: 'watcher' },
        { memberKey: 'member@example.com', reason: 'watcher' },
        { memberKey: 'MEMBER@example.com', reason: 'mention' },
        { memberKey: 'member@example.com', reason: 'watcher' },
      ],
    }))

    expect(grouped).toEqual([
      {
        memberKey: 'member@example.com',
        reasons: ['mention', 'watcher'],
      },
    ])
  })

  test('projects only currently subscribed watcher rows into notification candidates', () => {
    expect(toSubscribedWatcherCandidates([
      {
        entryType: 'watcher',
        state: 'subscribed',
        memberKey: 'watcher@example.com',
      },
      {
        entryType: 'watcher',
        state: 'unsubscribed',
        memberKey: 'departed@example.com',
      },
    ], 'watcher')).toEqual([
      { memberKey: 'watcher@example.com', reason: 'watcher' },
    ])
  })

  test('fans scheduled Planning update events out only to the qualified target watcher', () => {
    expect(projectsSubscribedWatchers('planning-update.reminder')).toBe(true)
    expect(projectsSubscribedWatchers('planning-update.overdue')).toBe(true)
    expect(projectsSubscribedWatchers('planning-update.escalation')).toBe(true)
    expect(projectsSubscribedWatchers('planning-update.published')).toBe(true)
    expect(projectsSubscribedWatchers('planning-update.commented')).toBe(false)
    expect(createSubscribedWatcherScopes(createProjectionEvent({
      eventType: 'planning-update.overdue',
      workspaceId: 'workspace/one',
      entityId: 'project/team%2Falpha%20space/project%2Fbeta%3F',
      projectId: 'project/beta?',
    }))).toEqual([
      {
        entityKey:
          'workspace/one#planning-update#project/team%2Falpha%20space/project%2Fbeta%3F',
        reason: 'watcher',
      },
    ])
  })

  test('resolves watchers for curated context and accepted-resolution audit events', () => {
    for (const eventType of [
      'planning-update.reminder',
      'planning-update.overdue',
      'planning-update.escalation',
      'context-item.created',
      'context-item.updated',
      'accepted-resolution.selected',
      'accepted-resolution.replaced',
      'accepted-resolution.edited',
    ]) {
      expect(supportsCollaborationWatcherNotifications(eventType)).toBeTrue()
    }
    expect(supportsCollaborationWatcherNotifications('context-item.superseded')).toBeFalse()
    expect(supportsCollaborationWatcherNotifications('context-item.read')).toBeFalse()
  })

  test('dispatches created and updated context items to upsert and superseded items to delete', async () => {
    const upserts: CuratedContextSearchProjectionInput[] = []
    const deletions: CuratedContextSearchProjectionInput[] = []
    const dependencies = {
      async upsertCurrent(input: CuratedContextSearchProjectionInput) {
        upserts.push(input)
      },
      async deleteCurrent(input: CuratedContextSearchProjectionInput) {
        deletions.push(input)
      },
    }
    const contextEventScope = {
      teamId: 'core',
      issueId: 'example',
      projectId: 'platform',
      contextItemId: 'context-1',
      targetId: 'team/core/issue/example/context-item/context-1',
    }

    await projectCuratedContextSearchEvent(
      createProjectionEvent({ ...contextEventScope, eventType: 'context-item.created' }),
      dependencies,
    )
    await projectCuratedContextSearchEvent(
      createProjectionEvent({ ...contextEventScope, eventType: 'context-item.updated' }),
      dependencies,
    )
    await projectCuratedContextSearchEvent(
      createProjectionEvent({ ...contextEventScope, eventType: 'context-item.superseded' }),
      dependencies,
    )

    expect(upserts).toEqual([
      {
        workspaceId: 'workspace-1',
        teamId: 'core',
        issueId: 'example',
        projectId: 'platform',
        contextItemId: 'context-1',
      },
      {
        workspaceId: 'workspace-1',
        teamId: 'core',
        issueId: 'example',
        projectId: 'platform',
        contextItemId: 'context-1',
      },
    ])
    expect(deletions).toEqual([{
      workspaceId: 'workspace-1',
      teamId: 'core',
      issueId: 'example',
      projectId: 'platform',
      contextItemId: 'context-1',
    }])
  })

  test('converges orphaned created and updated context projections by deleting them', async () => {
    const upserts: CuratedContextSearchProjectionInput[] = []
    const deletions: CuratedContextSearchProjectionInput[] = []
    const dependencies = {
      async upsertCurrent(input: CuratedContextSearchProjectionInput) {
        upserts.push(input)
      },
      async deleteCurrent(input: CuratedContextSearchProjectionInput) {
        deletions.push(input)
      },
    }
    const contextEventScope = {
      teamId: 'core',
      issueId: 'example',
      contextItemId: 'context-1',
      targetId: 'team/core/issue/example/context-item/context-1',
    }

    await projectCuratedContextSearchEvent(
      createProjectionEvent({ ...contextEventScope, eventType: 'context-item.created' }),
      dependencies,
      false,
    )
    await projectCuratedContextSearchEvent(
      createProjectionEvent({ ...contextEventScope, eventType: 'context-item.updated' }),
      dependencies,
      false,
    )

    expect(upserts).toEqual([])
    expect(deletions).toEqual([
      {
        workspaceId: 'workspace-1',
        teamId: 'core',
        issueId: 'example',
        contextItemId: 'context-1',
      },
      {
        workspaceId: 'workspace-1',
        teamId: 'core',
        issueId: 'example',
        contextItemId: 'context-1',
      },
    ])
  })

  test('isolates duplicate Project IDs in different Teams when resolving Planning watchers', () => {
    const coreScopes = createSubscribedWatcherScopes(createProjectionEvent({
      eventType: 'planning-update.overdue',
      workspaceId: 'workspace-1',
      entityId: 'project/core-team/shared-launch',
      projectId: 'shared-launch',
    }))
    const designScopes = createSubscribedWatcherScopes(createProjectionEvent({
      eventType: 'planning-update.overdue',
      workspaceId: 'workspace-1',
      entityId: 'project/design-team/shared-launch',
      projectId: 'shared-launch',
    }))

    expect(coreScopes).toEqual([{
      entityKey: 'workspace-1#planning-update#project/core-team/shared-launch',
      reason: 'watcher',
    }])
    expect(designScopes).toEqual([{
      entityKey: 'workspace-1#planning-update#project/design-team/shared-launch',
      reason: 'watcher',
    }])
    expect(coreScopes[0]?.entityKey).not.toBe(designScopes[0]?.entityKey)
  })

  test('propagates context search failures so the stream record remains retryable', async () => {
    const projectionFailure = new Error('Workspace search is unavailable.')
    const event = createProjectionEvent({
      eventType: 'context-item.created',
      teamId: 'core',
      issueId: 'example',
      contextItemId: 'context-1',
      targetId: 'team/core/issue/example/context-item/context-1',
    })

    await expect(projectCuratedContextSearchEvent(event, {
      async upsertCurrent() {
        throw projectionFailure
      },
      async deleteCurrent() {},
    })).rejects.toBe(projectionFailure)

    await expect(projectCuratedContextSearchEvent(
      { ...event, eventType: 'context-item.superseded' },
      {
        async upsertCurrent() {},
        async deleteCurrent() {
          throw projectionFailure
        },
      },
    )).rejects.toBe(projectionFailure)
  })

  test('does not acknowledge a context search projection when the parent assignment changes', async () => {
    const upserts: CuratedContextSearchProjectionInput[] = []
    const deletions: CuratedContextSearchProjectionInput[] = []
    const scopes = [
      { checked: true, exists: true, projectId: 'platform' },
      { checked: true, exists: true, projectId: 'product' },
    ]
    let readCount = 0
    const event = createProjectionEvent({
      eventType: 'context-item.created',
      teamId: 'core',
      issueId: 'example',
      projectId: 'platform',
      contextItemId: 'context-1',
      targetId: 'team/core/issue/example/context-item/context-1',
    })

    await expect(projectCuratedContextSearchEventWithParentFence(event, {
      async upsertCurrent(input) {
        upserts.push(input)
      },
      async deleteCurrent(input) {
        deletions.push(input)
      },
    }, async () => scopes[readCount++] ?? scopes.at(-1)!)).rejects.toThrow(
      'parent scope changed during projection',
    )

    expect(upserts).toEqual([{
      workspaceId: 'workspace-1',
      teamId: 'core',
      issueId: 'example',
      projectId: 'platform',
      contextItemId: 'context-1',
    }])
    expect(deletions).toEqual([{
      workspaceId: 'workspace-1',
      teamId: 'core',
      issueId: 'example',
      projectId: 'platform',
      contextItemId: 'context-1',
    }])
  })

  test('fences the Search receipt to the parent Work Item scope', () => {
    const event = createProjectionEvent({
      teamId: 'core',
      issueId: 'example',
    })

    expect(createCuratedContextSearchParentCondition('team-issues', event, {
      checked: true,
      exists: true,
      projectId: 'platform',
    })).toEqual({
      ConditionCheck: {
        TableName: 'team-issues',
        Key: {
          directoryTeamId: 'workspace-1#team#core',
          issueId: 'example',
        },
        ConditionExpression:
          'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND #assignedProjectId = :assignedProjectId',
        ExpressionAttributeNames: { '#assignedProjectId': 'assignedProjectId' },
        ExpressionAttributeValues: { ':assignedProjectId': 'platform' },
      },
    })

    expect(createCuratedContextSearchParentCondition('team-issues', event, {
      checked: true,
      exists: false,
    })).toEqual({
      ConditionCheck: {
        TableName: 'team-issues',
        Key: {
          directoryTeamId: 'workspace-1#team#core',
          issueId: 'example',
        },
        ConditionExpression: 'attribute_not_exists(directoryTeamId) AND attribute_not_exists(issueId)',
      },
    })
  })

  test('pins scheduled Work Item notification writes to the revision they were revalidated against', () => {
    const scheduled = createProjectionEvent({
      eventType: 'work-item.overdue-reminder',
      teamId: 'core',
      issueId: 'example',
    })
    const scope = { checked: true, exists: true, revision: 7 }

    expect(createCuratedContextSearchParentCondition('team-issues', scheduled, scope)).toEqual({
      ConditionCheck: {
        TableName: 'team-issues',
        Key: {
          directoryTeamId: 'workspace-1#team#core',
          issueId: 'example',
        },
        ConditionExpression:
          'attribute_exists(directoryTeamId) AND attribute_exists(issueId) AND attribute_not_exists(#assignedProjectId) AND #revision = :revision',
        ExpressionAttributeNames: { '#assignedProjectId': 'assignedProjectId', '#revision': 'revision' },
        ExpressionAttributeValues: { ':revision': 7 },
      },
    })
    // Other events keep the scope-only fence.
    expect(createCuratedContextSearchParentCondition(
      'team-issues',
      { ...scheduled, eventType: 'work-item.updated' },
      scope,
    )?.ConditionCheck.ConditionExpression).not.toContain('#revision')
  })

  test('projects context Search once before the projection receipt completes the event', async () => {
    const keys = ['PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORK_ITEMS_TABLE_NAME']
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const searchReceipt = 'collaboration-context-search-v2\0evt-context-search'
    const projectionReceipt = 'collaboration-projection-v1\0evt-context-search'
    const receipts = new Map<string, Record<string, unknown>>()
    const receiptTransactions: unknown[] = []
    const deletions: CuratedContextSearchProjectionInput[] = []
    let workItemReads = 0
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'PROCESSED_AUDIT_EVENTS_TABLE_NAME') {
          const key = `${command.input.Key?.consumerName}\0${command.input.Key?.eventId}`
          return { Item: receipts.get(key), $metadata: {} }
        }
        if (command.input.TableName === 'WORK_ITEMS_TABLE_NAME') {
          workItemReads += 1
          return { $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        receiptTransactions.push(command.input.TransactItems)
      }
      const puts = command instanceof TransactWriteCommand ? command.input.TransactItems?.flatMap((item) => item.Put ? [item.Put] : [])
        : command instanceof PutCommand ? [command.input] : undefined
      if (!puts) throw new Error('Unexpected projection command')
      for (const put of puts) {
        if (put.TableName !== 'PROCESSED_AUDIT_EVENTS_TABLE_NAME' || !put.Item) throw new Error('Unexpected projection write')
        receipts.set(`${put.Item.consumerName}\0${put.Item.eventId}`, put.Item)
      }
      return { $metadata: {} }
    })
    const batch = { Records: [{ eventName: 'INSERT', dynamodb: { SequenceNumber: 'context-search', NewImage: {
      eventId: { S: 'evt-context-search' }, eventType: { S: 'context-item.created' }, workspaceId: { S: 'workspace-1' },
      occurredAt: { S: '2026-07-12T12:00:00.000Z' }, entityType: { S: 'work-item' }, entityId: { S: 'team/core/issue/example' },
      targetId: { S: 'team/core/issue/example/context-item/context-1' }, outboxStatus: { S: 'pending' },
      metadata: { M: { teamId: { S: 'core' }, issueId: { S: 'example' }, contextItemId: { S: 'context-1' } } },
    } } }] }
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: {
        async upsertCurrent() { throw new Error('A deleted parent must not upsert its context Search document.') },
        async deleteCurrent(input: CuratedContextSearchProjectionInput) { deletions.push(input) },
      },
      realtime: { publish: async () => {} },
    }
    try {
      expect(await processCollaborationProjectionBatch(batch, dependencies)).toEqual({ batchItemFailures: [] })
      expect(deletions).toEqual([{ workspaceId: 'workspace-1', teamId: 'core', issueId: 'example', contextItemId: 'context-1' }])
      expect([...receipts.keys()]).toEqual([searchReceipt, projectionReceipt])
      expect(receiptTransactions).toEqual([[
        { ConditionCheck: expect.objectContaining({ TableName: 'WORK_ITEMS_TABLE_NAME',
          Key: { directoryTeamId: 'workspace-1#team#core', issueId: 'example' } }) },
        { Put: expect.objectContaining({ Item: expect.objectContaining({ consumerName: 'collaboration-context-search-v2' }) }) },
      ]])

      receipts.delete(projectionReceipt)
      expect(await processCollaborationProjectionBatch(batch, dependencies)).toEqual({ batchItemFailures: [] })
      expect(deletions).toHaveLength(1)
      expect(receipts.has(projectionReceipt)).toBe(true)

      receipts.delete(searchReceipt)
      workItemReads = 0
      expect(await processCollaborationProjectionBatch(batch, dependencies)).toEqual({ batchItemFailures: [] })
      expect(deletions).toHaveLength(1)
      expect(workItemReads).toBe(0)
      expect(receipts.has(searchReceipt)).toBe(false)
    } finally {
      send.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('fails closed when curated context audit scope metadata is incomplete', async () => {
    await expect(projectCuratedContextSearchEvent(createProjectionEvent({
      eventType: 'context-item.updated',
      teamId: 'core',
      issueId: 'example',
      targetId: 'team/core/issue/example/context-item/context-1',
    }), {
      async upsertCurrent() {},
      async deleteCurrent() {},
    })).rejects.toThrow('context item ID is missing')
  })

  test('parses curated context item identity from audit metadata', () => {
    expect(parseAuditProjectionEvent({
      eventId: 'evt-context-1',
      eventType: 'context-item.created',
      workspaceId: 'workspace-1',
      occurredAt: '2026-07-12T12:00:00.000Z',
      entityType: 'work-item',
      entityId: 'team/core/issue/example',
      target: {
        type: 'context-item',
        id: 'team/core/issue/example/context-item/context-1',
      },
      metadata: {
        teamId: 'core',
        issueId: 'example',
        contextItemId: 'context-1',
        sourceRevision: 4,
      },
    })).toMatchObject({ contextItemId: 'context-1', sourceRevision: 4 })
  })

  test('keeps an Agent Run notification for the assignee whose credential the agent used', () => {
    const event = parseAuditProjectionEvent({
      eventId: 'evt-agent-blocker',
      eventType: 'agent-run.reported',
      workspaceId: 'workspace-1',
      occurredAt: '2026-11-25T12:00:00.000Z',
      actorUserId: 'member@example.com',
      entityType: 'agent-run',
      entityId: 'team/core/agent-run/run-1',
      metadata: {
        actorMemberKey: 'member@example.com',
        teamId: 'core',
        issueId: 'example',
        notificationCandidates: [
          { memberKey: 'member@example.com', reason: 'agent-run-blocker' },
          { memberKey: 'member@example.com', reason: 'watcher' },
        ],
      },
    })
    if (!event) throw new Error('The event must parse.')
    // Only the Agent Run reason survives the actor exclusion.
    expect(groupNotificationCandidates(event)).toEqual([{ memberKey: 'member@example.com', reasons: ['agent-run-blocker'] }])
  })

  test('parses actor member metadata and preserves suppressed outbox events', () => {
    const event = parseAuditProjectionEvent({
      eventId: 'evt-suppressed',
      eventType: 'comment.created',
      workspaceId: 'workspace-1',
      occurredAt: '2026-07-12T12:00:00.000Z',
      actorUserId: 'cognito-sub-1',
      actor: { displayName: 'Author Example' },
      entityKey: 'workspace-1#work-item#team/core/issue/example',
      entityId: 'team/core/issue/example',
      summary: 'A reply mentioned you.',
      outboxStatus: 'suppressed',
      metadata: {
        actorMemberKey: 'author@example.com',
        issueId: 'example',
        fileId: 'file-1',
        commentId: 'reply-1',
        rootCommentId: 'root-1',
        notificationTitle: 'Inbox foundations',
        notificationMessage: { code: 'work-item.overdue', params: { title: 'Inbox foundations' } },
        notificationCandidates: [
          { memberKey: 'member@example.com', reason: 'mention' },
          { memberKey: 42, reason: 'invalid' },
        ],
      },
    })

    expect(event).toMatchObject({
      actorMemberKey: 'author@example.com',
      actorLabel: 'Author Example',
      issueId: 'example',
      fileId: 'file-1',
      commentId: 'reply-1',
      rootCommentId: 'root-1',
      notificationTitle: 'Inbox foundations',
      notificationMessage: { code: 'work-item.overdue', params: { title: 'Inbox foundations' } },
      summary: 'A reply mentioned you.',
      outboxStatus: 'suppressed',
      notificationCandidates: [
        { memberKey: 'member@example.com', reason: 'mention' },
      ],
    })
  })

  test('durably quarantines immutable versions and expires related file metadata', async () => {
    const taggedVersions: DeletedFileObjectVersion[] = []
    const expiredKeys: DeletedFileMetadataKey[] = []
    const queriedPrefixes: string[] = []
    const dependencies: DeletedFileCleanupDependencies = {
      async readFile(scopeKey, fileId) {
        return {
          scopeKey,
          recordKey: `FILE#${fileId}`,
          entryType: 'file',
          fileId,
          deletedAt: '2026-07-13T00:00:00.000Z',
          retentionUntil: '2026-08-12T00:00:00.000Z',
          expiresAt: 1_786_492_800,
          versions: [
            {
              objectKey: 'workspaces/workspace-1/files/file-1/version-1/proof.png',
              objectVersionId: 's3-version-1',
            },
            {
              objectKey: 'workspaces/workspace-1/files/file-1/version-pending/proof.png',
            },
          ],
        }
      },
      async queryRows(_scopeKey, recordPrefix) {
        queriedPrefixes.push(recordPrefix)
        if (recordPrefix.startsWith('ANNOTATION#')) {
          return [{
            scopeKey: 'WORKSPACE#workspace-1#TEAM#core#WORKITEM#example',
            recordKey: 'ANNOTATION#file-1#version-1#annotation-1',
            entryType: 'annotation',
          }]
        }
        return [
          {
            scopeKey: 'WORKSPACE#workspace-1#TEAM#core#WORKITEM#example',
            recordKey: 'FILE_APPROVAL#file-1#approval-1',
            entryType: 'file-approval-index',
            approvalId: 'approval-1',
            fileId: 'file-1',
            dueAt: '2026-07-20T00:00:00.000Z',
            reviewerMemberKeys: ['Reviewer@Example.com'],
          },
        ]
      },
      async tagDeletedObjectVersion(target) {
        taggedVersions.push(target)
      },
      async expireMetadata(keys, expiresAt, retentionUntil) {
        expiredKeys.push(...keys)
        expect(expiresAt).toBe(1_786_492_800)
        expect(retentionUntil).toBe('2026-08-12T00:00:00.000Z')
      },
    }

    await cleanupDeletedFileProjection(createProjectionEvent({
      eventType: 'file.deleted',
      workspaceId: 'workspace-1',
      teamId: 'core',
      issueId: 'example',
      fileId: 'file-1',
      targetId: 'file-1',
    }), dependencies)

    expect(taggedVersions).toEqual([{
      objectKey: 'workspaces/workspace-1/files/file-1/version-1/proof.png',
      objectVersionId: 's3-version-1',
    }])
    expect(queriedPrefixes).toEqual([
      'ANNOTATION#file-1#',
      'FILE_APPROVAL#file-1#',
    ])
    expect(expiredKeys).toEqual([
      {
        scopeKey: 'WORKSPACE#workspace-1#TEAM#core#WORKITEM#example',
        recordKey: 'ANNOTATION#file-1#version-1#annotation-1',
      },
      {
        scopeKey: 'WORKSPACE#workspace-1#TEAM#core#WORKITEM#example',
        recordKey: 'FILE_APPROVAL#file-1#approval-1',
      },
      {
        scopeKey: 'WORKSPACE#workspace-1#TEAM#core#WORKITEM#example',
        recordKey: 'APPROVAL#approval-1',
      },
      {
        scopeKey: 'WORKSPACE#workspace-1#REVIEWER#reviewer@example.com',
        recordKey: 'APPROVAL#2026-07-20T00:00:00.000Z#approval-1',
      },
    ])
  })

  test('preserves scan and completion tags while applying deleted quarantine', () => {
    expect(mergeDeletedObjectTags([
      { Key: 'GuardDutyMalwareScanStatus', Value: 'NO_THREATS_FOUND' },
      { Key: 'mukuroji-upload', Value: 'completed' },
      { Key: 'mukuroji-deleted', Value: 'false' },
    ])).toEqual([
      { Key: 'GuardDutyMalwareScanStatus', Value: 'NO_THREATS_FOUND' },
      { Key: 'mukuroji-upload', Value: 'completed' },
      { Key: 'mukuroji-deleted', Value: 'true' },
    ])
  })

  test('treats only missing immutable versions as completed deleted-file tagging', async () => {
    const target: DeletedFileObjectVersion = {
      objectKey: 'workspaces/workspace-1/files/file-1/version-1/proof.png',
      objectVersionId: 's3-version-1',
    }
    const s3Client = new S3Client({
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      region: 'us-east-1',
    })
    let failure = Object.assign(new Error('Object key is gone.'), { name: 'NoSuchKey' })
    let sendCount = 0
    ;(s3Client as unknown as { send(command: unknown): Promise<Record<string, unknown>> }).send =
      async () => {
        sendCount += 1
        if (failure.name === 'NoSuchVersion' && sendCount === 1) {
          return { TagSet: [] }
        }
        throw failure
      }

    await expect(tagDeletedFileObjectVersion(s3Client, 'files', target)).resolves.toBeUndefined()

    failure = Object.assign(new Error('Object version is gone.'), { name: 'NoSuchVersion' })
    sendCount = 0
    await expect(tagDeletedFileObjectVersion(s3Client, 'files', target)).resolves.toBeUndefined()

    failure = Object.assign(new Error('S3 is unavailable.'), { name: 'ServiceUnavailable' })
    sendCount = 0
    await expect(tagDeletedFileObjectVersion(s3Client, 'files', target)).rejects.toMatchObject({
      message: 'S3 is unavailable.',
      name: 'ServiceUnavailable',
    })
  })

  test('returns a partial batch failure when durable file cleanup fails', async () => {
    const failure = new Error('S3 tagging unavailable')
    const dependencies: DeletedFileCleanupDependencies = {
      async readFile() {
        throw failure
      },
      async queryRows() {
        return []
      },
      async tagDeletedObjectVersion() {},
      async expireMetadata() {},
    }
    const response = await processCollaborationProjectionBatch({
      Records: [{
        eventID: 'event-1',
        eventName: 'INSERT',
        dynamodb: {
          SequenceNumber: 'stream-sequence-1',
          NewImage: {
            eventId: { S: 'evt-file-delete' },
            eventType: { S: 'file.deleted' },
            workspaceId: { S: 'workspace-1' },
            occurredAt: { S: '2026-07-13T00:00:00.000Z' },
            targetId: { S: 'file-1' },
            outboxStatus: { S: 'suppressed' },
            metadata: {
              M: {
                teamId: { S: 'core' },
                issueId: { S: 'example' },
                fileId: { S: 'file-1' },
              },
            },
          },
        },
      }],
    }, {
      deletedFileCleanup: dependencies,
      curatedContextSearch: {
        async upsertCurrent() {},
        async deleteCurrent() {},
      },
      realtime: { async publish() {} },
    })

    expect(response).toEqual({
      batchItemFailures: [{ itemIdentifier: 'stream-sequence-1' }],
    })
  })

  test('publishes the stable collaboration invalidation payload to its exact scope', async () => {
    const publications: Array<{
      scopeKey: string
      payload: Readonly<Record<string, unknown>>
    }> = []
    const event = createProjectionEvent({
      eventId: 'evt-realtime-1',
      eventType: 'comment.updated',
      entityId: 'team/core/issue/example',
      targetId: 'comment-1',
      occurredAt: '2026-07-12T12:30:00.000Z',
    })

    await publishRealtimeInvalidation(event, {
      async publish(scopeKey, payload) {
        publications.push({ scopeKey, payload })
      },
    })

    expect(publications).toEqual([{
      scopeKey: 'workspace-1#work-item#team/core/issue/example',
      payload: {
        type: 'collaboration.invalidated',
        eventId: 'evt-realtime-1',
        eventType: 'comment.updated',
        scopeKey: 'workspace-1#work-item#team/core/issue/example',
        entityId: 'team/core/issue/example',
        targetId: 'comment-1',
        occurredAt: '2026-07-12T12:30:00.000Z',
      },
    }])
  })

  test('propagates realtime publisher rejection for partial batch retry handling', async () => {
    const failure = new Error('Realtime delivery unavailable')

    await expect(publishRealtimeInvalidation(createProjectionEvent(), {
      async publish() {
        throw failure
      },
    })).rejects.toBe(failure)
  })

  test('builds deterministic recipient notification and receipt keys', () => {
    const event = createProjectionEvent()
    const first = createNotificationProjectionKeys(event, 'Member@Example.com')
    const retry = createNotificationProjectionKeys(event, 'member@example.com')

    expect(first).toEqual(retry)
    expect(first).toEqual({
      recipientKey: 'workspace-1#member@example.com',
      notificationKey: '2026-07-12T12:00:00.000Z#evt-1',
      consumerName: 'collaboration-notification#member@example.com',
    })
  })

  test('applies in-app channel, digest frequency, and quiet hours to projection state', () => {
    const state = createNotificationProjectionDeliveryState(
      'workspace-1#member@example.com',
      '2026-07-12T23:00:00.000Z',
      {
        version: 1,
        channels: { inApp: false, email: true, push: false },
        frequency: 'instant',
        quietHours: {
          enabled: true,
          start: '22:00',
          end: '07:00',
          timeZone: 'UTC',
        },
      }, unscopedRoutingSubject,
    )

    expect(state).toEqual({
      inAppVisible: false,
      inboxState: 'archived',
      recipientStatusKey: 'workspace-1#member@example.com#archived',
      archivedAt: '2026-07-12T23:00:00.000Z',
      deliveryChannels: ['email'],
      deliveryAfter: '2026-07-13T07:00:00.000Z',
      deliveryFrequency: 'instant',
    })
  })

  test('keeps a category turned off or a muted Project out of that channel and out of the unread Inbox', () => {
    const preferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      channels: { inApp: true, email: false, push: true },
      categoryChannels: { info: { push: false as const } },
      mutes: { projectKeys: ['dev#noisy'], teamIds: [], keepAction: true, keepDirect: true },
    }
    const occurredAt = '2026-07-12T12:00:00.000Z'
    const status = createNotificationProjectionDeliveryState('workspace-1#member@example.com', occurredAt, preferences, {
      eventType: 'work-item.updated', reasons: ['status-change'], projectId: 'quiet',
    })
    expect(status).toMatchObject({ inAppVisible: true, inboxState: 'unread', deliveryChannels: ['inApp'] })
    const muted = createNotificationProjectionDeliveryState('workspace-1#member@example.com', occurredAt, preferences, {
      eventType: 'work-item.updated', reasons: ['watcher'], projectId: 'noisy', teamId: 'dev',
    })
    expect(muted).toMatchObject({ inAppVisible: true, inboxState: 'archived', archivedAt: occurredAt, deliveryChannels: [] })
    const mention = createNotificationProjectionDeliveryState('workspace-1#member@example.com', occurredAt, preferences, {
      eventType: 'comment.created', reasons: ['mention'], projectId: 'noisy', teamId: 'dev',
    })
    expect(mention).toMatchObject({ inAppVisible: true, inboxState: 'unread', deliveryChannels: ['inApp', 'push'] })
  })

  test('persists the Work Item identity required by current-permission reads', () => {
    const event = createProjectionEvent({
      issueId: 'notification-api',
      projectId: 'refero',
      teamId: 'core-team',
    })
    const deliveryState = createNotificationProjectionDeliveryState(
      'workspace-1#member@example.com',
      event.occurredAt,
      {
        version: 0,
        channels: { inApp: true, email: false, push: false },
        frequency: 'instant',
        quietHours: {
          enabled: false,
          start: '22:00',
          end: '07:00',
          timeZone: 'UTC',
        },
      }, unscopedRoutingSubject,
    )

    expect(createNotificationProjectionItem(
      event,
      { memberKey: 'member@example.com', reasons: ['status-change'] },
      deliveryState,
      1_800_000_000,
    )).toMatchObject({
      issueId: 'notification-api',
      projectId: 'refero',
      recipientKey: 'workspace-1#member@example.com',
      recipientStatusKey: 'workspace-1#member@example.com#unread',
      teamId: 'core-team',
    })
  })

  test('preserves a structured Triage target from audit metadata into notification rows', () => {
    const event = parseAuditProjectionEvent({
      eventId: 'triage-sla-breached-1',
      eventType: 'triage.sla-breached',
      workspaceId: 'workspace-1',
      occurredAt: '2026-08-09T12:00:00.000Z',
      actorUserId: 'system:triage-schedule',
      entityType: 'triage-entry',
      entityId: 'triage_20260809_sla',
      summary: 'Triage response SLA was breached.',
      metadata: {
        actorMemberKey: 'system:triage-schedule',
        deepLink: '/teams/core-team/triage?entryId=triage_20260809_sla',
        notificationCandidates: [{
          memberKey: 'triager@example.com',
          reason: 'triage-sla',
        }],
        notificationTitle: 'Triage SLA breached',
        teamId: 'core-team',
        triageEntryId: 'triage_20260809_sla',
      },
    })
    expect(event).toBeDefined()
    if (!event) throw new Error('Triage audit event was not parsed.')
    const deliveryState = createNotificationProjectionDeliveryState(
      'workspace-1#triager@example.com',
      event.occurredAt,
      {
        version: 0,
        channels: { inApp: true, email: false, push: false },
        frequency: 'instant',
        quietHours: {
          enabled: false,
          start: '22:00',
          end: '07:00',
          timeZone: 'UTC',
        },
      }, unscopedRoutingSubject,
    )

    expect(createNotificationProjectionItem(
      event,
      { memberKey: 'triager@example.com', reasons: ['triage-sla'] },
      deliveryState,
      1_800_000_000,
    )).toMatchObject({
      deepLink: '/teams/core-team/triage?entryId=triage_20260809_sla',
      entityId: 'triage_20260809_sla',
      teamId: 'core-team',
      triageEntryId: 'triage_20260809_sla',
    })
  })

  test('copies the summary message code onto the notification row and drops a malformed one', () => {
    const project = (notificationMessage: unknown) => {
      const event = parseAuditProjectionEvent({
        eventId: 'work-item-completed-1',
        eventType: 'work-item.status-changed',
        workspaceId: 'workspace-1',
        occurredAt: '2026-08-09T12:00:00.000Z',
        actorUserId: 'cognito-sub-1',
        entityId: 'team/core/issue/example',
        summary: 'Work Item was completed.',
        metadata: {
          actorMemberKey: 'author@example.com',
          notificationCandidates: [{ memberKey: 'member@example.com', reason: 'assignee' }],
          notificationMessage,
        },
      })
      if (!event) throw new Error('Work Item audit event was not parsed.')
      const deliveryState = createNotificationProjectionDeliveryState('workspace-1#member@example.com', event.occurredAt, {
        version: 0,
        channels: { inApp: true, email: false, push: false },
        frequency: 'instant',
        quietHours: { enabled: false, start: '22:00', end: '07:00', timeZone: 'UTC' },
      }, unscopedRoutingSubject)
      return createNotificationProjectionItem(event, { memberKey: 'member@example.com', reasons: ['assignee'] }, deliveryState, 1_800_000_000)
    }

    expect(project({ code: 'work-item.completed' })).toMatchObject({
      summary: 'Work Item was completed.',
      message: { code: 'work-item.completed' },
    })
    const malformed = project({ code: 'work-item.unknown' })
    expect(malformed).toMatchObject({ summary: 'Work Item was completed.' })
    expect(malformed).not.toHaveProperty('message')
  })

  test('refreshes scheduled candidates from the current assignee and suppresses stale due state', () => {
    const scheduledEvent = createProjectionEvent({
      dueDate: '2026-07-12',
      eventType: 'work-item.due',
      issueId: 'release-checklist',
      notificationCandidates: [{ memberKey: 'old-owner@example.com', reason: 'due' }],
      teamId: 'core-team',
    })

    expect(refreshScheduledNotificationEvent(scheduledEvent, {
      assigneeMemberKey: 'new-owner@example.com',
      checked: true,
      dueDate: '2026-07-12',
      exists: true,
      statusCategory: 'started',
    })).toBeUndefined()
    expect(refreshScheduledNotificationEvent(scheduledEvent, {
      assigneeMemberKey: 'old-owner@example.com',
      checked: true,
      dueDate: '2026-07-12',
      exists: true,
      statusCategory: 'started',
    })?.notificationCandidates).toEqual([{
      memberKey: 'old-owner@example.com',
      reason: 'due',
    }])
    expect(refreshScheduledNotificationEvent(scheduledEvent, {
      assigneeMemberKey: 'new-owner@example.com',
      checked: true,
      dueDate: '2026-07-13',
      exists: true,
      statusCategory: 'started',
    })).toBeUndefined()
    expect(refreshScheduledNotificationEvent(scheduledEvent, {
      assigneeMemberKey: 'new-owner@example.com',
      checked: true,
      dueDate: '2026-07-12',
      exists: true,
      statusCategory: 'completed',
    })).toBeUndefined()
  })

  test('parses and revalidates scheduled Planning notifications against current cadence state', () => {
    const parsed = parseAuditProjectionEvent({
      eventId: 'evt-planning-overdue',
      eventType: 'planning-update.overdue',
      workspaceId: 'workspace-1',
      occurredAt: '2026-07-12T10:00:00.000Z',
      entity: { type: 'planning-update-target', id: 'project/core/platform' },
      metadata: {
        teamId: 'core',
        projectId: 'platform',
        planningTargetType: 'project',
        planningTargetId: 'platform',
        planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core#platform',
        planningNextDueAt: '2026-07-12T09:00:00.000Z',
        planningNotificationKind: 'overdue',
        notificationCandidates: [{
          memberKey: 'owner@example.com',
          reason: 'overdue',
        }],
      },
    })
    expect(parsed).toMatchObject({
      planningTargetType: 'project',
      planningTargetId: 'platform',
      planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core#platform',
      planningNextDueAt: '2026-07-12T09:00:00.000Z',
      planningNotificationKind: 'overdue',
    })
    if (!parsed) throw new Error('Expected a parsed Planning notification event.')
    const deliveryState = createNotificationProjectionDeliveryState(
      'workspace-1#owner@example.com',
      parsed.occurredAt,
      {
        version: 0,
        channels: { inApp: true, email: false, push: false },
        frequency: 'instant',
        quietHours: {
          enabled: false,
          start: '22:00',
          end: '07:00',
          timeZone: 'UTC',
        },
      }, unscopedRoutingSubject,
    )
    expect(createNotificationProjectionItem(
      parsed,
      { memberKey: 'owner@example.com', reasons: ['overdue'] },
      deliveryState,
      1_800_000_000,
    )).toMatchObject({
      planningTargetType: 'project',
      planningTargetId: 'platform',
      planningTargetRecordKey: 'UPDATE_TARGET#PROJECT#core#platform',
      planningNextDueAt: '2026-07-12T09:00:00.000Z',
      planningNotificationKind: 'overdue',
    })

    const current: CurrentPlanningUpdateNotificationScope = {
      checked: true,
      exists: true,
      archived: false,
      targetType: 'project',
      targetId: 'platform',
      targetRecordKey: 'UPDATE_TARGET#PROJECT#core#platform',
      ownerMemberKey: 'owner@example.com',
      escalationMemberKey: 'manager@example.com',
      nextDueAt: '2026-07-12T09:00:00.000Z',
      teamId: 'core',
      projectId: 'platform',
    }
    expect(refreshPlanningScheduledNotificationEvent(parsed, current))
      .toMatchObject({
        notificationCandidates: [{
          memberKey: 'owner@example.com',
          reason: 'overdue',
        }],
      })
    expect(refreshPlanningScheduledNotificationEvent(parsed, {
      ...current,
      ownerMemberKey: 'new-owner@example.com',
    })).toBeUndefined()
    expect(refreshPlanningScheduledNotificationEvent(parsed, {
      ...current,
      nextDueAt: '2026-07-19T09:00:00.000Z',
    })).toBeUndefined()
    expect(refreshPlanningScheduledNotificationEvent(parsed, {
      ...current,
      archived: true,
    })).toBeUndefined()
  })

  test('requires the current explicit escalation recipient for Planning escalation events', () => {
    const event = createProjectionEvent({
      eventType: 'planning-update.escalation',
      planningTargetType: 'initiative',
      planningTargetId: 'launch',
      planningTargetRecordKey: 'UPDATE_TARGET#INITIATIVE#launch',
      planningNextDueAt: '2026-07-12T09:00:00.000Z',
      planningNotificationKind: 'escalation',
      notificationCandidates: [{
        memberKey: 'manager@example.com',
        reason: 'escalation',
      }],
    })
    const current: CurrentPlanningUpdateNotificationScope = {
      checked: true,
      exists: true,
      archived: false,
      targetType: 'initiative',
      targetId: 'launch',
      targetRecordKey: 'UPDATE_TARGET#INITIATIVE#launch',
      ownerMemberKey: 'owner@example.com',
      escalationMemberKey: 'manager@example.com',
      nextDueAt: '2026-07-12T09:00:00.000Z',
      teamId: 'core',
      projectId: 'platform',
    }

    expect(refreshPlanningScheduledNotificationEvent(event, current))
      .toBeDefined()
    expect(refreshPlanningScheduledNotificationEvent(event, {
      ...current,
      escalationMemberKey: 'director@example.com',
    })).toBeUndefined()
    expect(refreshPlanningScheduledNotificationEvent(event, {
      ...current,
      escalationMemberKey: undefined,
    })).toBeUndefined()
  })

  test('overlays the current assigned Project on every checked Work Item notification', () => {
    const event = createProjectionEvent({
      eventType: 'comment.created',
      issueId: 'context-issue',
      projectId: 'project-a',
      teamId: 'core-team',
    })

    expect(overlayCurrentWorkItemNotificationScope(event, {
      checked: true,
      exists: true,
      projectId: 'project-b',
    })).toMatchObject({ projectId: 'project-b' })
    expect(overlayCurrentWorkItemNotificationScope(event, {
      checked: true,
      exists: true,
    })).not.toHaveProperty('projectId')
  })

  test('takes the Work Item key from the current row and never from audit metadata', () => {
    const parsed = parseAuditProjectionEvent({
      eventId: 'evt-key',
      eventType: 'comment.created',
      workspaceId: 'workspace-1',
      occurredAt: '2026-07-12T12:00:00.000Z',
      metadata: { teamId: 'core-team', issueId: 'context-issue', workItemKey: 'FAKE-1' },
    })
    expect(parsed).not.toHaveProperty('workItemKey')
    if (!parsed) throw new Error('Expected a parsed event')
    expect(overlayCurrentWorkItemNotificationScope(parsed, {
      checked: true,
      exists: true,
      workItemKey: 'CORE-12',
    })).toMatchObject({ workItemKey: 'CORE-12' })
  })

  test('accepts only canonical ISO Work Item due dates from audit metadata', () => {
    const event = {
      eventId: 'evt-due-date',
      eventType: 'work-item.due',
      workspaceId: 'workspace-1',
      occurredAt: '2026-07-12T12:00:00.000Z',
      entityType: 'work-item',
      entityId: 'team/core/issue/example',
    }

    expect(parseAuditProjectionEvent({
      ...event,
      metadata: { dueDate: '2026-07-12' },
    })?.dueDate).toBe('2026-07-12')
    expect(parseAuditProjectionEvent({
      ...event,
      metadata: { dueDate: '2026/07/12' },
    })?.dueDate).toBeUndefined()
    expect(parseAuditProjectionEvent({
      ...event,
      metadata: { dueDate: '2026-07-12', daysUntilDue: -7 },
    })?.daysUntilDue).toBe(-7)
    expect(parseAuditProjectionEvent({
      ...event,
      metadata: { dueDate: '2026-07-12' },
    })?.daysUntilDue).toBeUndefined()
    for (const daysUntilDue of ['3', 1.5, null]) {
      expect(() => parseAuditProjectionEvent({
        ...event,
        metadata: { dueDate: '2026-07-12', daysUntilDue },
      })).toThrow('daysUntilDue is invalid')
    }
    expect(parseAuditProjectionEvent({
      ...event,
      metadata: { workItemReopenedAt: '2026-07-10T18:00:00+09:00' },
    })?.workItemReopenedAt).toBe('2026-07-10T09:00:00.000Z')
    for (const workItemReopenedAt of ['yesterday', 1, null]) {
      expect(() => parseAuditProjectionEvent({ ...event, metadata: { workItemReopenedAt } }))
        .toThrow('workItemReopenedAt is invalid')
    }
  })

  test('tolerates legacy events without collaboration metadata', () => {
    const event = parseAuditProjectionEvent({
      eventId: 'evt-legacy',
      eventType: 'work-item.updated',
      directoryId: 'workspace-1',
      occurredAt: '2026-07-12T12:00:00.000Z',
      entityType: 'work-item',
      entityId: 'team/core/issue/example',
    })

    expect(event).toMatchObject({
      notificationCandidates: [],
      outboxStatus: 'pending',
      scopeKey: 'workspace-1#work-item#team/core/issue/example',
    })
  })

  test('accepts future approval and automation notification producers through the generic contract', () => {
    for (const [eventType, reason] of [
      ['approval.decided', 'approval'],
      ['automation.failed', 'automation-failure'],
    ] as const) {
      const event = parseAuditProjectionEvent({
        eventId: `${eventType}-1`,
        eventType,
        workspaceId: 'workspace-1',
        occurredAt: '2026-07-12T12:00:00.000Z',
        actorUserId: 'system',
        entityType: 'work-item',
        entityId: 'team/core/issue/example',
        metadata: {
          teamId: 'core',
          issueId: 'example',
          deepLink: '/teams/core/issues?issueId=example',
          notificationCandidates: [{ memberKey: 'owner@example.com', reason }],
        },
      })

      expect(event).toBeDefined()
      expect(groupNotificationCandidates(event as AuditProjectionEvent)).toEqual([
        { memberKey: 'owner@example.com', reasons: [reason] },
      ])
    }
  })

  test('uses the DynamoDB sequence number for partial batch failures', () => {
    expect(createDynamoBatchItemFailure({
      eventID: 'diagnostic-event-id',
      dynamodb: { SequenceNumber: '1234567890' },
    })).toEqual({ itemIdentifier: '1234567890' })
    expect(() => createDynamoBatchItemFailure({ eventID: 'diagnostic-event-id' })).toThrow(
      'DynamoDB Streams sequence number is required',
    )
  })

  test('rejects notification access when the parent team is archived', () => {
    const activeDirectory: ProjectDirectoryItem[] = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      {
        entryType: 'project-member',
        projectId: 'platform',
        memberKey: 'member@example.com',
        role: 'viewer',
      },
    ]
    const event = { teamId: 'core', projectId: 'platform' }

    expect(hasEligibleProjectAccess(event, 'member@example.com', activeDirectory)).toBe(true)
    expect(hasEligibleProjectAccess(event, 'member@example.com', [
      { entryType: 'team', teamId: 'core', archivedAt: '2026-07-12T12:00:00.000Z' },
      ...activeDirectory.slice(1),
    ])).toBe(false)
  })

  test('lists only the active Projects of the Team where the overloaded member writes', () => {
    const directory: ProjectDirectoryItem[] = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project', teamId: 'core', projectId: 'payments' },
      { entryType: 'project', teamId: 'core', projectId: 'docs' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'loaded@example.com', role: 'member' },
      { entryType: 'project-member', teamId: 'core', projectId: 'docs', memberKey: 'loaded@example.com', role: 'viewer' },
      { entryType: 'project-member', teamId: 'core', projectId: 'payments', memberKey: 'manager@example.com', role: 'manager' },
    ]
    const event = { teamId: 'core' }
    /** Returns the listed Project IDs for comparison. */
    const ids = (items: ProjectDirectoryItem[]) => items.map((item) => item.projectId)

    expect(ids(listWorkloadMemberProjects(event, 'Loaded@example.com', directory))).toEqual(['platform'])
    // An archived Project no longer shows the member.
    const archived = directory.map((item) => item.entryType === 'project' && item.projectId === 'platform'
      ? { ...item, archivedAt: '2026-08-01T00:00:00.000Z' }
      : item)
    expect(listWorkloadMemberProjects(event, 'loaded@example.com', archived)).toEqual([])
    // An archived membership no longer shows the member either, as the workload screen omits it.
    const leftProject = directory.map((item) => item.entryType === 'project-member' && item.memberKey === 'loaded@example.com'
      ? { ...item, archivedAt: '2026-08-01T00:00:00.000Z' }
      : item)
    expect(listWorkloadMemberProjects(event, 'loaded@example.com', leftProject)).toEqual([])
    expect(listWorkloadMemberProjects({}, 'loaded@example.com', directory)).toEqual([])
    expect(listWorkloadMemberProjects({ teamId: 'core', projectId: 'payments' }, 'loaded@example.com', directory)).toEqual([])
  })

  test('uses a membership without a Team only when the Project has a unique owner Team', () => {
    const directory: ProjectDirectoryItem[] = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'team', teamId: 'other' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project-member', projectId: 'platform', memberKey: 'loaded@example.com', role: 'member' },
    ]
    const event = { teamId: 'core' }
    /** Returns the listed Project IDs for comparison. */
    const ids = (items: ProjectDirectoryItem[]) => items.map((item) => item.projectId)

    expect(ids(listWorkloadMemberProjects(event, 'loaded@example.com', directory))).toEqual(['platform'])
    // Another Team reusing the Project ID, even archived, leaves the membership ambiguous.
    const shared: ProjectDirectoryItem[] = [
      ...directory,
      { entryType: 'project', teamId: 'other', projectId: 'platform', archivedAt: '2026-08-01T00:00:00.000Z' },
    ]
    expect(listWorkloadMemberProjects(event, 'loaded@example.com', shared)).toEqual([])
    // A Team-qualified membership still resolves the shared Project ID.
    const qualified = shared.map((item) => item.entryType === 'project-member' ? { ...item, teamId: 'core' } : item)
    expect(ids(listWorkloadMemberProjects(event, 'loaded@example.com', qualified))).toEqual(['platform'])
  })

  test('fails closed for duplicate Project IDs unless membership is Team-qualified', () => {
    const directory: ProjectDirectoryItem[] = [
      { entryType: 'team', teamId: 'design' },
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'design', projectId: 'shared-launch' },
      { entryType: 'project', teamId: 'core', projectId: 'shared-launch' },
      {
        entryType: 'project-member',
        projectId: 'shared-launch',
        memberKey: 'member@example.com',
        role: 'viewer',
      },
    ]

    expect(hasEligibleProjectAccess(
      { teamId: 'core', projectId: 'shared-launch' },
      'member@example.com',
      directory,
    )).toBe(false)
    expect(hasEligibleProjectAccess(
      { teamId: 'design', projectId: 'shared-launch' },
      'member@example.com',
      directory,
    )).toBe(false)

    const qualifiedDirectory = directory.map((item) =>
      item.entryType === 'project-member' ? { ...item, teamId: 'core' } : item
    )
    expect(hasEligibleProjectAccess(
      { teamId: 'core', projectId: 'shared-launch' },
      'member@example.com',
      qualifiedDirectory,
    )).toBe(true)
    expect(hasEligibleProjectAccess(
      { teamId: 'design', projectId: 'shared-launch' },
      'member@example.com',
      qualifiedDirectory,
    )).toBe(false)
  })

  test('uses authoritative Enterprise role assignments for cadence notifications', () => {
    const event = {
      workspaceId: 'workspace-1',
      teamId: 'core',
      projectId: 'platform',
      planningNotificationKind: 'overdue',
    } satisfies Pick<
      AuditProjectionEvent,
      'workspaceId' | 'projectId' | 'teamId' | 'planningNotificationKind'
    >
    const snapshot = createRealtimeEnterpriseSnapshot({
      roleAssignments: [{
        workspaceId: 'workspace-1',
        assignmentId: 'assignment-1',
        principalKind: 'member',
        principalId: 'member@example.com',
        roleId: 'project:member',
        scope: {
          workspaceId: 'workspace-1',
          kind: 'project',
          targetId: 'platform',
        },
        source: 'direct',
      }],
    })

    expect(hasEligibleEnterpriseNotificationAccess(
      event,
      'MEMBER@example.com',
      'member',
      snapshot,
      'core',
    )).toBe(true)
    expect(hasEligibleEnterpriseNotificationAccess(
      event,
      'other@example.com',
      'member',
      snapshot,
      'core',
    )).toBe(false)
  })

  test('does not fall back to a legacy project ACL after an authoritative Enterprise denial', () => {
    const event = {
      workspaceId: 'workspace-1',
      teamId: 'core',
      projectId: 'platform',
      planningNotificationKind: 'overdue',
    } satisfies Pick<
      AuditProjectionEvent,
      'workspaceId' | 'projectId' | 'teamId' | 'planningNotificationKind'
    >
    const snapshot = createRealtimeEnterpriseSnapshot({
      roleAssignments: [{
        workspaceId: 'workspace-1',
        assignmentId: 'assignment-viewer',
        principalKind: 'member',
        principalId: 'member@example.com',
        roleId: 'project:viewer',
        scope: {
          workspaceId: 'workspace-1',
          kind: 'project',
          targetId: 'platform',
        },
        source: 'direct',
      }],
    })
    const legacyDirectory: ProjectDirectoryItem[] = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      {
        entryType: 'project-member',
        teamId: 'core',
        projectId: 'platform',
        memberKey: 'member@example.com',
        role: 'viewer',
      },
    ]

    expect(hasEligibleProjectAccess(event, 'member@example.com', legacyDirectory)).toBe(true)
    expect(resolveEnterpriseNotificationAuthorization(
      event,
      'member@example.com',
      'member',
      snapshot,
      'core',
    )).toEqual({ authoritative: true, allowed: false })
  })

  test('reads recipient Cognito groups when projecting Planning activity under group role assignments', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    let memberGroups: string[] = ['planning-readers']
    const groupReads: string[] = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof AdminListGroupsForUserCommand)) throw new Error('Unexpected Cognito command')
      groupReads.push(String(command.input.Username))
      return { Groups: memberGroups.map((GroupName) => ({ GroupName })), $metadata: {} }
    })
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        const table = command.input.TableName
        if (table === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        if (table === 'PLANNING_TABLE_NAME') {
          return { Item: {
            workspaceId: 'workspace-1', recordKey: 'UPDATE_TARGET#PROJECT#core#platform', entryType: 'planning-update-target',
            target: { type: 'project', teamId: 'core', projectId: 'platform' }, latestVersion: 1, updatedAt: '2026-07-12T12:00:00.000Z',
          }, $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
          return { Items: [
            { entryType: 'team', teamId: 'core' },
            { entryType: 'project', teamId: 'core', projectId: 'platform' },
          ], $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    const snapshot = createRealtimeEnterpriseSnapshot({
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:planning-reader', name: 'Planning reader',
        permissions: ['planning.read'], guestAssignable: false, revision: 1,
        createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' }],
      roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'planning-readers', principalKind: 'directory-group',
        principalId: 'planning-readers', roleId: 'custom:planning-reader', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform' } }],
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot },
    }
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'planning-update.commented' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'planning-update' }, entityId: { S: 'project/core/platform' },
        occurredAt: { S: '2026-07-12T12:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'actor@example.com' }, teamId: { S: 'core' }, projectId: { S: 'platform' },
          planningTargetType: { S: 'project' }, planningTargetId: { S: 'platform' },
          planningTargetRecordKey: { S: 'UPDATE_TARGET#PROJECT#core#platform' },
          notificationCandidates: { L: [{ M: { memberKey: { S: 'reader@example.com' }, reason: { S: 'mention' } } }] },
        } },
      } },
    })
    try {
      expect(await processCollaborationProjectionBatch({ Records: [record('group-reader')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.map((item) => [item.eventId, item.recipientMemberKey]))
        .toEqual([['group-reader', 'reader@example.com']])
      expect(groupReads).toContain('reader@example.com')

      // Without the group, neither the Enterprise role nor a legacy membership grants access.
      memberGroups = []
      expect(await processCollaborationProjectionBatch({ Records: [record('no-group')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.some((item) => item.eventId === 'no-group')).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('tells the current watchers who can read a Milestone that it was completed', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const watcherKeys = ['watcher@example.com', 'editor@example.com', 'outsider@example.com']
    let watching = new Set(watcherKeys)
    const currentMilestone = {
      workspaceId: 'workspace-1', recordKey: 'ENTITY#beta-launch', entryType: 'planning-entity',
      id: 'beta-launch', type: 'milestone', teamId: 'core', projectId: 'platform',
    }
    let milestone: Record<string, unknown> | undefined = currentMilestone
    const directory: ProjectDirectoryItem[] = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'watcher@example.com', role: 'viewer' },
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'editor@example.com', role: 'member' },
    ]
    const entityKey = 'workspace-1#planning-entity#beta-launch'
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        const table = command.input.TableName
        const recordKey = String(command.input.Key?.recordKey)
        if (table === 'WORKSPACE_ACCESS_TABLE_NAME') {
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        if (table === 'PLANNING_TABLE_NAME') {
          return recordKey === 'ENTITY#beta-launch' ? { Item: milestone, $metadata: {} } : { $metadata: {} }
        }
        if (table === 'COLLABORATION_TABLE_NAME') {
          const memberKey = recordKey.slice('WATCHER#'.length)
          return command.input.Key?.entityKey === entityKey && watching.has(memberKey)
            ? { Item: { entityKey, recordKey, entryType: 'watcher', memberKey, state: 'subscribed', updatedAt: '2026-07-12T11:00:00.000Z' }, $metadata: {} }
            : { $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') {
          return {
            Items: command.input.ExpressionAttributeValues?.[':entityKey'] === entityKey
              ? [...watching].map((memberKey) => ({ entityKey, recordKey: `WATCHER#${memberKey}`, entryType: 'watcher', memberKey, state: 'subscribed' }))
              : [],
            $metadata: {},
          }
        }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') return { Items: directory, $metadata: {} }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    const planningMilestones: PlanningMilestoneNotificationRevalidator = {
      async readCurrentMilestoneScope(workspaceId, entityId) {
        if (workspaceId !== 'workspace-1' || entityId !== 'beta-launch' || !milestone) return undefined
        if (milestone.archivedAt !== undefined) return undefined
        return { teamId: String(milestone.teamId), projectId: String(milestone.projectId) }
      },
      isWatching: async (workspaceId, entityId, memberKey) =>
        workspaceId === 'workspace-1' && entityId === 'beta-launch' && watching.has(memberKey),
    }
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => createRealtimeEnterpriseSnapshot() },
      planningMilestones,
    }
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'planning-entity.milestone-completed' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'planning-entity' }, entityId: { S: 'beta-launch' }, action: { S: 'updated' },
        occurredAt: { S: '2026-07-12T12:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'editor@example.com' }, teamId: { S: 'core' }, projectId: { S: 'platform' },
          deepLink: { S: '/planning/timeline?entityId=beta-launch' }, notificationTitle: { S: 'Beta launch' },
          notificationCandidates: { L: [] },
        } },
      } },
    })
    const projected = (eventId: string) => notifications.filter((item) => item.eventId === eventId).map((item) => item.recipientMemberKey)
    try {
      expect(await processCollaborationProjectionBatch({ Records: [record('completed')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      // The editor is not told about their own change, and a watcher without Project access is skipped.
      expect(projected('completed')).toEqual(['watcher@example.com'])
      expect(notifications[0]).toMatchObject({
        entityId: 'beta-launch', reasons: ['watcher'], deepLink: '/planning/timeline?entityId=beta-launch', title: 'Beta launch',
      })

      // A Milestone moved to another Project, or archived, since the change is not reported.
      milestone = { ...currentMilestone, projectId: 'other' }
      await processCollaborationProjectionBatch({ Records: [record('moved')] }, dependencies)
      milestone = { ...currentMilestone, archivedAt: '2026-07-12T12:30:00.000Z' }
      await processCollaborationProjectionBatch({ Records: [record('archived')] }, dependencies)
      milestone = undefined
      await processCollaborationProjectionBatch({ Records: [record('deleted')] }, dependencies)
      expect([projected('moved'), projected('archived'), projected('deleted')]).toEqual([[], [], []])
      milestone = currentMilestone

      // Slack and Email recheck the Milestone and the watch right before they send.
      const cache = createNotificationDeliveryAuthorizationCache()
      cache.expiresAt = Date.now() + 60_000
      cache.directories.set('workspace-1', Promise.resolve(directory))
      const queued = createProjectionEvent({
        eventType: 'planning-entity.milestone-completed', entityId: 'beta-launch', teamId: 'core', projectId: 'platform',
        notificationCandidates: [{ memberKey: 'watcher@example.com', reason: 'watcher' }],
      })
      const identity = dependencies.enterpriseIdentity
      /** Runs the Milestone recheck and the shared recipient authorization, as the senders do. */
      const deliverable = async () =>
        await isCurrentPlanningMilestoneNotification(queued, planningMilestones, 'watcher@example.com') &&
        await authorizeNotificationDelivery(queued, 'watcher@example.com', identity, cache)
      expect(await deliverable()).toBe(true)
      watching = new Set(['editor@example.com'])
      expect(await deliverable()).toBe(false)
      watching = new Set(watcherKeys)
      milestone = { ...currentMilestone, projectId: 'other' }
      expect(await deliverable()).toBe(false)
      milestone = currentMilestone
      // Without the reader, Milestone notifications fail closed; other events are untouched.
      expect(await isCurrentPlanningMilestoneNotification(queued, undefined, 'watcher@example.com')).toBe(false)
      expect(await isCurrentPlanningMilestoneNotification({ ...queued, eventType: 'comment.created' }, undefined)).toBe(true)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('asks Milestone notification recipients for Planning read access', () => {
    const event = createProjectionEvent({
      eventType: 'planning-entity.milestone-rescheduled', entityId: 'beta-launch', teamId: 'core', projectId: 'platform',
      notificationCandidates: [{ memberKey: 'watcher@example.com', reason: 'watcher' }],
    })
    expect(createSubscribedWatcherScopes(event)).toEqual([
      { entityKey: 'workspace-1#planning-entity#beta-launch', reason: 'watcher' },
    ])
    expect(createSubscribedWatcherScopes({ ...event, entityId: undefined })).toEqual([])
    const snapshot = (permissions: EnterprisePermissionId[]) => createRealtimeEnterpriseSnapshot({
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:reader', name: 'Reader', permissions,
        guestAssignable: false, revision: 1, createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' }],
      roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'reader', principalKind: 'member',
        principalId: 'watcher@example.com', roleId: 'custom:reader', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform' } }],
    })
    expect(resolveEnterpriseNotificationAuthorization(event, 'watcher@example.com', 'member', snapshot(['planning.read']), 'core', [], true))
      .toEqual({ authoritative: true, allowed: true })
    expect(resolveEnterpriseNotificationAuthorization(event, 'watcher@example.com', 'member', snapshot(['documents.read']), 'core', [], true))
      .toEqual({ authoritative: true, allowed: false })
  })

  test('projects a timesheet reminder for a member whose Project access is an Enterprise role only', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const notificationTransactions: unknown[][] = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
          // No legacy project-member row: access comes only from the Enterprise role below.
          return { Items: [
            { entryType: 'team', teamId: 'core' },
            { entryType: 'project', teamId: 'core', projectId: 'platform' },
          ], $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        const items = command.input.TransactItems ?? []
        if (items.some((item) => item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME')) notificationTransactions.push(items)
        for (const item of items) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    let assigned = true
    const snapshot = () => createRealtimeEnterpriseSnapshot({
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:work-item-reader', name: 'Work Item reader',
        permissions: ['work-items.read'], guestAssignable: false, revision: 1,
        createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' }],
      roleAssignments: assigned ? [{ workspaceId: 'workspace-1', assignmentId: 'reader', principalKind: 'member',
        principalId: 'member@example.com', roleId: 'custom:work-item-reader', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform' } }] : [],
    })
    const entryRevisionCheck = { ConditionCheck: {
      TableName: 'AnalyticsTable', Key: { workspaceId: 'workspace-1', recordKey: 'TIME_ENTRY#core#entry-1' },
      ConditionExpression: '#revision = :revision', ExpressionAttributeNames: { '#revision': 'revision' },
      ExpressionAttributeValues: { ':revision': 1 },
    } }
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot() },
      timesheetReminders: { findUnsubmittedEntry: async () => entryRevisionCheck },
    }
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: TIMESHEET_REMINDER_EVENT_TYPE }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'timesheet' }, entityId: { S: 'team/core/timesheet' },
        occurredAt: { S: '2026-07-12T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system:notification-schedule' }, teamId: { S: 'core' }, projectId: { S: 'platform' },
          deepLink: { S: '/teams/core/timesheet?week=2026-07-01T00%3A00%3A00.000Z' },
          timeEntryIds: { L: [{ S: 'entry-1' }] }, timesheetDueBefore: { S: '2026-07-05T00:00:00.000Z' },
          notificationCandidates: { L: [{ M: { memberKey: { S: 'member@example.com' }, reason: { S: 'timesheet' } } }] },
        } },
      } },
    })
    try {
      expect(await processCollaborationProjectionBatch({ Records: [record('enterprise-reader')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.map((item) => [item.eventId, item.recipientMemberKey]))
        .toEqual([['enterprise-reader', 'member@example.com']])
      // Slack and Email reread the same entries before they send.
      expect(notifications[0]).toMatchObject({
        timeEntryIds: ['entry-1'],
        timesheetDueBefore: '2026-07-05T00:00:00.000Z',
      })
      // The entry revision fence commits first, in the same transaction as the notification.
      expect(notificationTransactions).toHaveLength(1)
      expect(notificationTransactions[0]?.[0]).toEqual(entryRevisionCheck)
      expect(notificationTransactions[0]).toContainEqual(expect.objectContaining({
        Put: expect.objectContaining({ TableName: 'NOTIFICATIONS_TABLE_NAME' }),
      }))

      // Without the role there is no legacy membership either, so the reminder is not projected.
      assigned = false
      expect(await processCollaborationProjectionBatch({ Records: [record('no-role')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.some((item) => item.eventId === 'no-role')).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('projects a budget alert to a manager only while their Enterprise role still manages the Project (ADR 0105)', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
          // The legacy row still says manager, whatever the Enterprise role says now.
          return { Items: [
            { entryType: 'team', teamId: 'core' },
            { entryType: 'project', teamId: 'core', projectId: 'platform' },
            { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'lead@example.com', role: 'manager' },
          ], $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    let roleId: 'project:manager' | 'custom:work-item-reader' | undefined = 'custom:work-item-reader'
    const snapshot = () => createRealtimeEnterpriseSnapshot({
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:work-item-reader', name: 'Work Item reader',
        permissions: ['work-items.read'], guestAssignable: false, revision: 1,
        createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' }],
      roleAssignments: roleId ? [{ workspaceId: 'workspace-1', assignmentId: 'lead', principalKind: 'member',
        principalId: 'lead@example.com', roleId, source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform', parentTeamId: 'core' } }] : [],
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot() },
    }
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'project-budget.threshold-reached' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'project-budget' }, entityId: { S: 'team/core/project/platform/budget' },
        occurredAt: { S: '2026-07-12T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system:notification-schedule' }, teamId: { S: 'core' }, projectId: { S: 'platform' },
          deepLink: { S: '/projects/platform/overview?teamId=core' },
          budgetThresholdPercent: { N: '90' }, budgetConsumedPercent: { N: '91.5' },
          notificationCandidates: { L: [{ M: { memberKey: { S: 'lead@example.com' }, reason: { S: 'budget-threshold' } } }] },
        } },
      } },
    })
    try {
      // An Enterprise role that no longer manages the Project wins over the stale manager row.
      expect(await processCollaborationProjectionBatch({ Records: [record('reader-role')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.some((item) => item.eventId === 'reader-role')).toBe(false)

      roleId = 'project:manager'
      expect(await processCollaborationProjectionBatch({ Records: [record('manager-role')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.map((item) => [item.eventId, item.recipientMemberKey])).toEqual([['manager-role', 'lead@example.com']])

      // Without any Enterprise role, the manager row decides.
      roleId = undefined
      expect(await processCollaborationProjectionBatch({ Records: [record('legacy')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.some((item) => item.eventId === 'legacy')).toBe(true)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('projects a Work Item cost limit notice to a manager whose Project access is an Enterprise role only (ADR 0149)', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
          // No legacy project-member row: access comes only from the Enterprise role below.
          return { Items: [
            { entryType: 'team', teamId: 'core' },
            { entryType: 'project', teamId: 'core', projectId: 'platform' },
          ], $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    let assigned = true
    /**
     * Builds the Enterprise state, with the lead's Project manager role while it is assigned.
     *
     * @returns The snapshot.
     */
    const snapshot = () => createRealtimeEnterpriseSnapshot({
      roleAssignments: assigned ? [{ workspaceId: 'workspace-1', assignmentId: 'lead', principalKind: 'member',
        principalId: 'lead@example.com', roleId: 'project:manager', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform', parentTeamId: 'core' } }] : [],
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot() },
    }
    /**
     * Builds the stream record of a cost limit notice that tells the lead.
     *
     * @param eventId - Event ID.
     * @returns The record.
     */
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'agent-run.cost-limit-reached' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'work-item-cost-limit' }, entityId: { S: 'team/core/work-item-cost-limit/task-1' },
        occurredAt: { S: '2026-12-01T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system:agent-run-cost-limit' }, teamId: { S: 'core' }, projectId: { S: 'platform' },
          deepLink: { S: '/teams/core/issues/task-1' }, notificationTitle: { S: 'Agent cost limit reached' },
          notificationCandidates: { L: [{ M: { memberKey: { S: 'lead@example.com' }, reason: { S: 'agent-run-cost-limit' } } }] },
        } },
      } },
    })
    try {
      expect(await processCollaborationProjectionBatch({ Records: [record('enterprise-manager')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.map((item) => [item.eventId, item.recipientMemberKey]))
        .toEqual([['enterprise-manager', 'lead@example.com']])

      // Without the role there is no legacy membership either, so the notice is not projected.
      assigned = false
      expect(await processCollaborationProjectionBatch({ Records: [record('no-role')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.some((item) => item.eventId === 'no-role')).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('projects a Work Item cost limit notice to its assignee and to the members who still manage the Work Item (ADR 0149)', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    // Roles assigned to sign-in groups govern these members; the others have only Project rows.
    const memberGroups = new Map<string, string[]>([
      ['assignee@example.com', ['readers']],
      ['stale-manager@example.com', ['readers']],
      ['lead@example.com', ['leads']],
      ['team-lead@example.com', ['team-leads']],
      ['project-team-manage@example.com', ['project-team-manage']],
      ['owner-less-lead@example.com', ['owner-less-leads']],
      ['steward@example.com', ['stewards']],
      ['team-steward@example.com', ['team-stewards']],
      ['team-writer@example.com', ['team-writers']],
    ])
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof AdminListGroupsForUserCommand)) throw new Error('Unexpected Cognito command')
      return { Groups: (memberGroups.get(String(command.input.Username)) ?? []).map((GroupName) => ({ GroupName })), $metadata: {} }
    })
    let workItem = createRealtimeWorkItem({ issueId: 'task-1', assigneeUserId: 'assignee@example.com' })
    const directory = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      // The governed reader's manager row is stale: their role only reads the Project.
      { entryType: 'project-member', projectId: 'platform', memberKey: 'stale-manager@example.com', role: 'manager' },
      { entryType: 'project-member', projectId: 'platform', memberKey: 'row-manager@example.com', role: 'manager' },
      { entryType: 'project-member', projectId: 'platform', memberKey: 'row-member@example.com', role: 'member' },
      // The limit endpoint rejects Workspace guests and caps members outside the verified domain at read
      // access, so their manager rows do not let them save the limit.
      { entryType: 'project-member', projectId: 'platform', memberKey: 'guest-manager@example.com', role: 'manager' },
      { entryType: 'project-member', projectId: 'platform', memberKey: 'contractor@partner.test', role: 'manager' },
    ]
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const memberKey = String(command.input.Key?.recordKey).slice('MEMBER#'.length)
          const role = memberKey === 'guest-manager@example.com' ? 'guest' : 'member'
          return { Item: { entryType: 'workspace-member', memberKey, role, status: 'active' }, $metadata: {} }
        }
        if (command.input.TableName === 'WORK_ITEMS_TABLE_NAME') return { Item: workItem, $metadata: {} }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') return { Items: directory, $metadata: {} }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    const projectScope = { workspaceId: 'workspace-1', kind: 'project' as const, targetId: 'platform', parentTeamId: 'core' }
    const snapshot = createRealtimeEnterpriseSnapshot({
      domains: [{
        workspaceId: 'workspace-1', domainId: 'domain-1', domain: 'example.com', status: 'verified', revision: 1,
        verificationRecordName: '_mukuroji.example.com', verifiedAt: '2026-12-01T00:00:00.000Z', enforceSso: false,
        createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
      }],
      roleAssignments: [
        { workspaceId: 'workspace-1', assignmentId: 'readers', principalKind: 'directory-group', principalId: 'readers',
          roleId: 'project:viewer', source: 'direct', scope: projectScope },
        { workspaceId: 'workspace-1', assignmentId: 'leads', principalKind: 'directory-group', principalId: 'leads',
          roleId: 'project:manager', source: 'direct', scope: projectScope },
        { workspaceId: 'workspace-1', assignmentId: 'team-leads', principalKind: 'directory-group', principalId: 'team-leads',
          roleId: 'team:manager', source: 'direct', scope: { workspaceId: 'workspace-1', kind: 'team', targetId: 'core' } },
        // `teams.manage` counts only on the Team, as the limit endpoint requires, not on a Project scope.
        { workspaceId: 'workspace-1', assignmentId: 'project-team-manage', principalKind: 'directory-group',
          principalId: 'project-team-manage', roleId: 'custom:team-manage', source: 'direct', scope: projectScope },
        // A legacy Project scope without its owner Team (ADR 0028).
        { workspaceId: 'workspace-1', assignmentId: 'owner-less-leads', principalKind: 'directory-group',
          principalId: 'owner-less-leads', roleId: 'project:manager', source: 'direct',
          scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform' } },
        // Manage roles without `work-items.write` cannot save the limit, on the Project or on the Team.
        { workspaceId: 'workspace-1', assignmentId: 'stewards', principalKind: 'directory-group', principalId: 'stewards',
          roleId: 'custom:project-steward', source: 'direct', scope: projectScope },
        { workspaceId: 'workspace-1', assignmentId: 'team-stewards', principalKind: 'directory-group', principalId: 'team-stewards',
          roleId: 'custom:team-steward', source: 'direct', scope: { workspaceId: 'workspace-1', kind: 'team', targetId: 'core' } },
        // A Team role that manages and writes but cannot read the Team opens a Work Item only through its Project.
        { workspaceId: 'workspace-1', assignmentId: 'team-writers', principalKind: 'directory-group', principalId: 'team-writers',
          roleId: 'custom:team-writer', source: 'direct', scope: { workspaceId: 'workspace-1', kind: 'team', targetId: 'core' } },
      ],
      customRoles: [
        { workspaceId: 'workspace-1', roleId: 'custom:team-manage', name: 'Team manage',
          permissions: ['work-items.read', 'work-items.write', 'teams.manage'], guestAssignable: false, revision: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
        { workspaceId: 'workspace-1', roleId: 'custom:project-steward', name: 'Project steward',
          permissions: ['projects.read', 'projects.manage', 'work-items.read'], guestAssignable: false, revision: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
        { workspaceId: 'workspace-1', roleId: 'custom:team-steward', name: 'Team steward',
          permissions: ['teams.read', 'teams.manage', 'work-items.read'], guestAssignable: false, revision: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
        { workspaceId: 'workspace-1', roleId: 'custom:team-writer', name: 'Team writer',
          permissions: ['teams.manage', 'work-items.read', 'work-items.write'], guestAssignable: false, revision: 1,
          createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
      ],
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot },
    }
    const recipients = ['assignee@example.com', 'stale-manager@example.com', 'lead@example.com', 'team-lead@example.com',
      'row-manager@example.com', 'row-member@example.com', 'project-team-manage@example.com', 'owner-less-lead@example.com',
      'steward@example.com', 'team-steward@example.com', 'guest-manager@example.com', 'contractor@partner.test',
      'team-writer@example.com']
    /**
     * Builds the stream record of a cost limit notice of the Work Item to every candidate recipient.
     *
     * @param eventId - Event ID.
     * @returns The record.
     */
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'agent-run.cost-limit-reached' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'work-item-cost-limit' }, entityId: { S: 'team/core/work-item-cost-limit/task-1' },
        occurredAt: { S: '2026-12-01T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system:agent-run-cost-limit' }, teamId: { S: 'core' }, issueId: { S: 'task-1' },
          deepLink: { S: '/teams/core/issues/task-1' }, notificationTitle: { S: 'Agent cost limit reached' },
          notificationCandidates: { L: recipients.map((memberKey) => ({
            M: { memberKey: { S: memberKey }, reason: { S: 'agent-run-cost-limit' } },
          })) },
        } },
      } },
    })
    /**
     * Projects a notice and lists whom it reached.
     *
     * @param eventId - Event ID.
     * @returns The recipients, sorted.
     */
    const project = async (eventId: string) => {
      expect(await processCollaborationProjectionBatch({ Records: [record(eventId)] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      return notifications.filter((item) => item.eventId === eventId).map((item) => String(item.recipientMemberKey)).sort()
    }
    try {
      // The assignee only reads the Work Item; a stale manager row does not outrank a reading role.
      // A Project-scoped role with `teams.manage` does not manage the Work Item even when it writes
      // Work Items, and a manage role that cannot write Work Items cannot save the limit. A guest or a
      // capped external member cannot save the limit through a manager row either.
      expect(await project('in-project')).toEqual(['assignee@example.com', 'lead@example.com',
        'owner-less-lead@example.com', 'row-manager@example.com', 'team-lead@example.com', 'team-writer@example.com'])

      // Once the external access ceiling lets external members write Work Items, the external manager
      // may save the limit, but a guest still may not.
      snapshot.policy = {
        workspaceId: 'workspace-1', loginMode: 'password-or-sso', mfaRequirement: 'optional',
        sessionLifetimeMinutes: 480, idleTimeoutMinutes: 60, reauthenticationIntervalMinutes: 120,
        sensitiveActionReauthenticationMinutes: 15, ipAllowlistMode: 'disabled', ipAllowlist: [],
        externalAccess: { allowGuests: true, allowExternalCollaborators: true, requireMfa: false,
          maximumSessionLifetimeMinutes: 120, allowedGuestDomains: [],
          permissionCeiling: ['work-items.read', 'work-items.write', 'projects.manage'] },
        revision: 1, updatedAt: '2026-12-01T00:00:00.000Z', updatedBy: 'owner',
      }
      expect(await project('external-ceiling-writes')).toEqual(['assignee@example.com', 'contractor@partner.test',
        'lead@example.com', 'owner-less-lead@example.com', 'row-manager@example.com', 'team-lead@example.com',
        'team-writer@example.com'])
      delete snapshot.policy

      // Without a Project, the Team managers and the members whose manager rows cover every Project of
      // the Team remain. An Enterprise role that manages every Project but not the Team does not count,
      // as the limit endpoint requires `teams.manage` on the Team. The assignee's role reads only the
      // Project, so it no longer reads the Work Item. A Team role that cannot read the Team cannot open a
      // Work Item without a Project, as the limit endpoint requires `teams.read` there.
      const { assignedProjectId: _project, directoryProjectId: _directoryProject, ...projectless } = workItem
      workItem = projectless
      expect(await project('without-project')).toEqual(['row-manager@example.com', 'team-lead@example.com'])

      // A reader who is no longer the assignee is not told.
      workItem = { ...workItem, assigneeUserId: 'row-member@example.com' }
      expect(await project('reassigned')).toEqual(['row-manager@example.com', 'row-member@example.com', 'team-lead@example.com'])

      // Once another Team has a Project with the same ID, the manager row no longer names this Team's Project.
      directory.push({ entryType: 'project', teamId: 'other', projectId: 'platform' })
      expect(await project('duplicate-project')).toEqual(['row-member@example.com', 'team-lead@example.com'])
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('projects a Work Item cost limit notice to the managers an OrgUnit role gives the Team (ADR 0097, ADR 0149)', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof AdminListGroupsForUserCommand)) throw new Error('Unexpected Cognito command')
      return { Groups: [], $metadata: {} }
    })
    const workItem = createRealtimeWorkItem({ issueId: 'task-1', assigneeUserId: 'assignee@example.com' })
    // Only the OrgUnit roles decide here: nobody has a Project manager row.
    const directory = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'team', teamId: 'ops' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
    ]
    // The injected reader stands in for the directory client the composition root wires in.
    const savedOrgStructure: OrgStructure = {
      orgUnits: [{ id: 'japan', name: 'Japan' }, { id: 'sales', name: 'Sales', parentId: 'japan' }, { id: 'ops', name: 'Ops' }],
      teamAssignments: [{ orgUnitId: 'sales', teamId: 'core' }, { orgUnitId: 'ops', teamId: 'ops' }],
      revision: 1, updatedAt: '2026-12-01T00:00:00.000Z',
    }
    let readOrgStructure: (workspaceId: string, consistentRead?: boolean) => Promise<OrgStructure> =
      /**
       * Answers with the saved org structure after checking it is read the way the limit endpoint reads it.
       *
       * @param workspaceId - Workspace whose structure is read.
       * @param consistentRead - Whether the read is strongly consistent.
       * @returns The saved org structure.
       */
      async (workspaceId, consistentRead) => {
        // The notice is authorized against the structure the limit endpoint would read.
        expect([workspaceId, consistentRead]).toEqual(['workspace-1', true])
        return savedOrgStructure
      }
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const memberKey = String(command.input.Key?.recordKey).slice('MEMBER#'.length)
          return { Item: { entryType: 'workspace-member', memberKey, role: 'member', status: 'active' }, $metadata: {} }
        }
        if (command.input.TableName === 'WORK_ITEMS_TABLE_NAME') return { Item: workItem, $metadata: {} }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') return { Items: directory, $metadata: {} }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    /**
     * Builds a direct OrgUnit-scoped role assignment of a member.
     *
     * @param principalId - Member key.
     * @param orgUnitId - OrgUnit the role applies to, Teams below it included.
     * @returns The assignment.
     */
    const assignOrgUnit = (principalId: string, orgUnitId: string): EnterpriseRoleAssignment => ({
      workspaceId: 'workspace-1', assignmentId: principalId, principalKind: 'member', principalId,
      roleId: 'org-unit:manager', source: 'direct',
      scope: { workspaceId: 'workspace-1', kind: 'org-unit', targetId: orgUnitId },
    })
    const snapshot = createRealtimeEnterpriseSnapshot({
      roleAssignments: [
        assignOrgUnit('dept-manager@example.com', 'sales'),
        assignOrgUnit('division-manager@example.com', 'japan'),
        assignOrgUnit('other-dept@example.com', 'ops'),
        assignOrgUnit('unknown-dept@example.com', 'gone'),
        // The assignee only reads the Work Item, which an OrgUnit viewer role grants.
        { ...assignOrgUnit('assignee@example.com', 'sales'), roleId: 'org-unit:viewer' },
      ],
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot },
      orgStructure: { getOrgStructure: async (workspaceId: string, consistentRead?: boolean) => readOrgStructure(workspaceId, consistentRead) },
    }
    const recipients = ['assignee@example.com', 'dept-manager@example.com', 'division-manager@example.com',
      'other-dept@example.com', 'unknown-dept@example.com']
    /**
     * Builds the stream record of a cost limit notice of the Work Item to every candidate recipient.
     *
     * @param eventId - Event ID.
     * @returns The record.
     */
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'agent-run.cost-limit-reached' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'work-item-cost-limit' }, entityId: { S: 'team/core/work-item-cost-limit/task-1' },
        occurredAt: { S: '2026-12-01T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system:agent-run-cost-limit' }, teamId: { S: 'core' }, issueId: { S: 'task-1' },
          deepLink: { S: '/teams/core/issues/task-1' }, notificationTitle: { S: 'Agent cost limit reached' },
          notificationCandidates: { L: recipients.map((memberKey) => ({
            M: { memberKey: { S: memberKey }, reason: { S: 'agent-run-cost-limit' } },
          })) },
        } },
      } },
    })
    /**
     * Projects a notice and lists whom it reached.
     *
     * @param eventId - Event ID.
     * @returns The recipients, sorted.
     */
    const project = async (eventId: string) => {
      expect(await processCollaborationProjectionBatch({ Records: [record(eventId)] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      return notifications.filter((item) => item.eventId === eventId).map((item) => String(item.recipientMemberKey)).sort()
    }
    try {
      // An OrgUnit role reaches every Team of its subtree, so both department managers may raise the
      // limit; a role over another branch, or over an OrgUnit the structure no longer has, reaches none.
      expect(await project('org-unit-managers'))
        .toEqual(['assignee@example.com', 'dept-manager@example.com', 'division-manager@example.com'])

      // Without a saved structure an OrgUnit role reaches no Team, so only the assignee's read remains,
      // and their own OrgUnit viewer role no longer grants it either.
      readOrgStructure = async () => ({ orgUnits: [], teamAssignments: [], revision: 0 })
      expect(await project('no-structure')).toEqual([])

      // A failed structure read leaves the record retryable rather than dropping an OrgUnit manager.
      readOrgStructure = async () => { throw new Error('OrgStructureUnavailable') }
      expect(await processCollaborationProjectionBatch({ Records: [record('unavailable-structure')] }, dependencies))
        .toEqual({ batchItemFailures: [{ itemIdentifier: 'unavailable-structure' }] })
      expect(notifications.filter((item) => item.eventId === 'unavailable-structure')).toEqual([])

      // A deployment without the reader keeps the unresolved snapshot, in which an OrgUnit scope
      // authorizes nothing, so the notice reaches fewer recipients and never more (ADR 0149).
      const { orgStructure: _absent, ...withoutReader } = dependencies
      expect(await processCollaborationProjectionBatch({ Records: [record('no-reader')] }, withoutReader))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.filter((item) => item.eventId === 'no-reader')).toEqual([])
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('re-checks a Work Item cost limit notice before external delivery: the assignee reads, everyone else manages (ADR 0149)', async () => {
    const keys = [
      'WORKSPACE_ACCESS_TABLE_NAME', 'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    // Roles assigned to sign-in groups govern every member here.
    const memberGroups = new Map<string, string[]>([
      ['assignee@example.com', ['readers']],
      ['stale-manager@example.com', ['readers']],
      ['lead@example.com', ['leads']],
    ])
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof AdminListGroupsForUserCommand)) throw new Error('Unexpected Cognito command')
      return { Groups: (memberGroups.get(String(command.input.Username)) ?? []).map((GroupName) => ({ GroupName })), $metadata: {} }
    })
    let workItem = createRealtimeWorkItem({ issueId: 'task-1', assigneeUserId: 'assignee@example.com' })
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (!(command instanceof GetCommand)) throw new Error('Unexpected delivery command')
      if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
        const recordKey = String(command.input.Key?.recordKey)
        return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
      }
      if (command.input.TableName === 'WORK_ITEMS_TABLE_NAME') return { Item: workItem, $metadata: {} }
      return { $metadata: {} }
    })
    const snapshot = createRealtimeEnterpriseSnapshot({
      roleAssignments: [
        // Readers read every Work Item of the Team, with or without a Project, and manage nothing.
        { workspaceId: 'workspace-1', assignmentId: 'readers', principalKind: 'directory-group', principalId: 'readers',
          roleId: 'custom:reader', source: 'direct', scope: { workspaceId: 'workspace-1', kind: 'team', targetId: 'core' } },
        { workspaceId: 'workspace-1', assignmentId: 'leads', principalKind: 'directory-group', principalId: 'leads',
          roleId: 'project:manager', source: 'direct',
          scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform', parentTeamId: 'core' } },
      ],
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:reader', name: 'Reader', permissions: ['work-items.read'],
        guestAssignable: true, revision: 1, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' }],
    })
    const identity = { getSnapshot: async () => snapshot }
    const cache = createNotificationDeliveryAuthorizationCache()
    cache.expiresAt = Date.now() + 60_000
    cache.directories.set('workspace-1', Promise.resolve([
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      // The governed reader's manager row is stale: their role only reads.
      { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'stale-manager@example.com', role: 'manager' },
    ]))
    const event: AuditProjectionEvent = {
      eventId: 'cost-limit', eventType: 'agent-run.cost-limit-reached', workspaceId: 'workspace-1',
      actorMemberKey: 'system:agent-run-cost-limit', entityId: 'team/core/work-item-cost-limit/task-1',
      occurredAt: '2026-12-01T00:00:00.000Z', outboxStatus: 'pending', teamId: 'core', issueId: 'task-1', deepLink: '/teams/core/issues/task-1',
      notificationCandidates: ['assignee@example.com', 'stale-manager@example.com', 'lead@example.com']
        .map((memberKey) => ({ memberKey, reason: 'agent-run-cost-limit' })),
    }
    /**
     * Lists the candidates the delivery check lets through for the current Work Item.
     *
     * @returns The delivered recipients, in candidate order.
     */
    const delivered = async () => {
      const allowed: string[] = []
      for (const { memberKey } of event.notificationCandidates) {
        if (await authorizeNotificationDelivery(event, memberKey, identity, cache)) allowed.push(memberKey)
      }
      return allowed
    }
    try {
      // The assignee only reads the Work Item, a stale manager row does not outrank a reading role,
      // and an Enterprise Project manager needs no manager row.
      expect(await delivered()).toEqual(['assignee@example.com', 'lead@example.com'])
      // A former assignee who only reads is no longer told.
      workItem = { ...workItem, assigneeUserId: 'someone-else@example.com' }
      expect(await delivered()).toEqual(['lead@example.com'])

      // Without a Project, the Team's reader still sees their own Work Item, but an Enterprise manager of
      // every Project of the Team who does not manage the Team cannot save its limit.
      const { assignedProjectId: _project, directoryProjectId: _directoryProject, ...projectless } = workItem
      workItem = { ...projectless, assigneeUserId: 'assignee@example.com' }
      expect(await delivered()).toEqual(['assignee@example.com'])
      workItem = { ...workItem, assigneeUserId: 'someone-else@example.com' }
      expect(await delivered()).toEqual([])

      // An OrgUnit manager role over the Team's OrgUnit lets its holder save the limit, so external
      // delivery reaches them only when the composition root wires in the structure reader; without it
      // the OrgUnit scope authorizes nothing and they are left out rather than told by mistake.
      const orgUnitManager = 'org-manager@example.com'
      const orgUnitSnapshot = createRealtimeEnterpriseSnapshot({
        roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: orgUnitManager, principalKind: 'member',
          principalId: orgUnitManager, roleId: 'org-unit:manager', source: 'direct',
          scope: { workspaceId: 'workspace-1', kind: 'org-unit', targetId: 'sales' } }],
      })
      const orgUnitIdentity = { getSnapshot: async () => orgUnitSnapshot }
      const orgStructure = {
        /**
         * Returns the saved OrgUnit tree, in which the sales OrgUnit holds the core Team.
         *
         * @returns The structure.
         */
        getOrgStructure: async (): Promise<OrgStructure> => ({
          orgUnits: [{ id: 'sales', name: 'Sales' }], teamAssignments: [{ orgUnitId: 'sales', teamId: 'core' }],
          revision: 1, updatedAt: '2026-12-01T00:00:00.000Z',
        }),
      }
      /**
       * Builds a fresh delivery cache holding the Team's directory, so snapshots resolved with and
       * without the reader are never shared.
       *
       * @returns The cache.
       */
      const freshCache = () => {
        const fresh = createNotificationDeliveryAuthorizationCache()
        fresh.expiresAt = Date.now() + 60_000
        fresh.directories.set('workspace-1', Promise.resolve([
          { entryType: 'team', teamId: 'core' },
          { entryType: 'project', teamId: 'core', projectId: 'platform' },
        ]))
        return fresh
      }
      expect(await authorizeNotificationDelivery(
        event, orgUnitManager, orgUnitIdentity, freshCache(), undefined, undefined, undefined, orgStructure,
      )).toBe(true)
      expect(await authorizeNotificationDelivery(event, orgUnitManager, orgUnitIdentity, freshCache())).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('drops an access expiry notice whose expiry was cleared or moved after the scan (ADR 0095)', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const scannedExpiry = new Date(Date.now() + 3 * 86_400_000).toISOString()
    let leadRole = 'manager'
    let guestMembership: Record<string, unknown> | undefined = {
      entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'guest@example.com', role: 'member',
    }
    let guestRow: Record<string, unknown> | undefined = {
      entryType: 'workspace-member', memberKey: 'guest@example.com', role: 'guest', status: 'active',
      accessExpiresAt: scannedExpiry,
    }
    const notificationTransactions: unknown[][] = []
    const notifications: Array<Record<string, unknown>> = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          if (recordKey === 'MEMBER#guest@example.com') return { Item: guestRow, $metadata: {} }
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
          return { Items: [
            { entryType: 'team', teamId: 'core' },
            { entryType: 'project', teamId: 'core', projectId: 'platform' },
            { entryType: 'project-member', teamId: 'core', projectId: 'platform', memberKey: 'lead@example.com', role: leadRole },
            ...(guestMembership ? [guestMembership] : []),
          ], $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        const items = command.input.TransactItems ?? []
        if (items.some((item) => item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME')) notificationTransactions.push(items)
        for (const item of items) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
    }
    const record = (eventId: string, metadata: Record<string, unknown> = {
      accessExpiryMemberKey: { S: 'guest@example.com' }, accessExpiresAt: { S: scannedExpiry },
    }) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'workspace-member.access-expiring' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'member-access' }, entityId: { S: 'member-access/digest' },
        occurredAt: { S: '2026-11-24T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system:notification-schedule' }, teamId: { S: 'core' }, projectId: { S: 'platform' },
          deepLink: { S: '/teams/core/members' },
          ...metadata,
          notificationCandidates: { L: [{ M: { memberKey: { S: 'lead@example.com' }, reason: { S: 'member-access-expiry' } } }] },
        } },
      } },
    })
    const projectedIds = () => notifications.map((item) => item.eventId)
    try {
      expect(await processCollaborationProjectionBatch({ Records: [record('current')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(projectedIds()).toEqual(['current'])
      // External channels reread the same member and expiry before they send.
      expect(notifications[0]).toMatchObject({ accessExpiryMemberKey: 'guest@example.com', accessExpiresAt: scannedExpiry })
      // The member row is fenced in the same transaction, so an expiry change before the save cancels it.
      expect(notificationTransactions[0]?.[0]).toEqual({ ConditionCheck: {
        TableName: 'WORKSPACE_ACCESS_TABLE_NAME',
        Key: { workspaceId: 'workspace-1', recordKey: 'MEMBER#guest@example.com' },
        ConditionExpression: '#status = :active AND accessExpiresAt = :accessExpiresAt',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':active': 'active', ':accessExpiresAt': scannedExpiry },
      } })

      // The admin postponed the expiry between the scan and the projection.
      guestRow = { ...guestRow, accessExpiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString() }
      expect(await processCollaborationProjectionBatch({ Records: [record('moved')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      // The admin cleared it.
      const { accessExpiresAt: _cleared, ...withoutExpiry } = guestRow
      guestRow = withoutExpiry
      expect(await processCollaborationProjectionBatch({ Records: [record('cleared')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      // The member was deactivated, or the event does not say which member and expiry it is about.
      guestRow = { ...withoutExpiry, accessExpiresAt: scannedExpiry, status: 'deactivated' }
      expect(await processCollaborationProjectionBatch({ Records: [record('deactivated')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      guestRow = { ...guestRow, status: 'active' }
      expect(await processCollaborationProjectionBatch({ Records: [record('legacy', {})] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      // The recipient stepped down from managing the Project after the scan.
      leadRole = 'member'
      expect(await processCollaborationProjectionBatch({ Records: [record('demoted')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      leadRole = 'manager'
      // The expiring member left the Project, or their membership was archived, after the scan, so
      // the Project no longer authorizes telling its managers about them.
      const scannedMembership = guestMembership
      guestMembership = undefined
      expect(await processCollaborationProjectionBatch({ Records: [record('left-project')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      guestMembership = { ...scannedMembership, archivedAt: '2026-11-24T00:00:00.000Z' }
      expect(await processCollaborationProjectionBatch({ Records: [record('archived-membership')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      guestMembership = scannedMembership
      expect(projectedIds()).toEqual(['current'])

      // The same fence runs again before an external channel sends.
      const event = parseAuditProjectionEvent({
        eventId: 'recheck', eventType: 'workspace-member.access-expiring', workspaceId: 'workspace-1',
        entityType: 'member-access', entityId: 'member-access/digest', occurredAt: '2026-11-24T00:00:00.000Z',
        outboxStatus: 'pending',
        metadata: {
          teamId: 'core', projectId: 'platform', accessExpiryMemberKey: 'guest@example.com', accessExpiresAt: scannedExpiry,
          notificationCandidates: [{ memberKey: 'lead@example.com', reason: 'member-access-expiry' }],
        },
      })
      if (!event) throw new Error('Expected a parsed event.')
      expect((await readMemberAccessExpiryNoticeFence(event)).current).toBe(true)
      const identity = { getSnapshot: async () => createRealtimeEnterpriseSnapshot() }
      expect(await authorizeNotificationDelivery(event, 'lead@example.com', identity)).toBe(true)
      // The expiring member left the Project while the delivery was held, so the send is dropped.
      guestMembership = undefined
      expect(await authorizeNotificationDelivery(event, 'lead@example.com', identity)).toBe(false)
      guestMembership = { ...scannedMembership, archivedAt: '2026-11-24T00:00:00.000Z' }
      expect(await authorizeNotificationDelivery(event, 'lead@example.com', identity)).toBe(false)
      guestMembership = scannedMembership
      guestRow = undefined
      expect((await readMemberAccessExpiryNoticeFence(event)).current).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('drops a GitHub pull request notification once its repository is unlinked or moved to another Team', async () => {
    const previous = process.env.PLANNING_TABLE_NAME
    process.env.PLANNING_TABLE_NAME = 'PLANNING_TABLE_NAME'
    let link: Record<string, unknown> | undefined = {
      workspaceId: 'workspace-1', recordKey: 'GITHUB_REPOSITORY#42', entryType: 'github-repository-link', schemaVersion: 1,
      repositoryId: '42', repository: 'acme/app', installationId: '7', private: true, teamId: 'core', revision: 1,
      linkedAt: '2026-11-27T00:00:00.000Z',
    }
    let snapshotSyncedAt: string | undefined = '2026-11-28T00:00:00.000Z'
    let requestedReviewers = ['someone-else']
    let snapshotOverrides: Record<string, unknown> = {}
    /**
     * Builds the stored snapshot row the fence reads.
     *
     * @param syncedAt - Read time of the snapshot.
     * @returns A row the integration store would write.
     */
    const snapshotRow = (syncedAt: string): Record<string, unknown> => ({
      workspaceId: 'workspace-1', recordKey: 'GITHUB_PULL_REQUEST#42#0000000007', entryType: 'github-pull-request', schemaVersion: 1,
      repositoryId: '42', repository: 'acme/app', number: 7, title: 'Review me', url: 'https://github.com/acme/app/pull/7',
      state: 'open', draft: false, headRef: 'feature', baseRef: 'main', headSha: 'a'.repeat(40), mergeable: 'mergeable',
      reviewDecision: 'review-required', requestedReviewerLogins: requestedReviewers, requestedTeamSlugs: [], reviews: [],
      checks: { state: 'success', failedNames: [], total: 1 }, createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: syncedAt, syncedAt, ...snapshotOverrides,
    })
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand && command.input.TableName === 'PLANNING_TABLE_NAME') {
        expect(command.input.ConsistentRead).toBe(true)
        if (command.input.Key?.recordKey === 'GITHUB_REPOSITORY#42') return link ? { Item: link, $metadata: {} } : { $metadata: {} }
        if (command.input.Key?.recordKey === 'GITHUB_PULL_REQUEST#42#0000000007') {
          return snapshotSyncedAt
            ? { Item: snapshotRow(snapshotSyncedAt), $metadata: {} }
            : { $metadata: {} }
        }
      }
      throw new Error('Unexpected command.')
    })
    try {
      const event = parseAuditProjectionEvent({
        eventId: 'github', eventType: 'github.pull_request_review_requested', workspaceId: 'workspace-1',
        entityType: 'github-pull-request', entityId: '42#7', occurredAt: '2026-11-28T00:00:00.000Z', outboxStatus: 'pending',
        metadata: {
          teamId: 'core', githubPullRequestSyncedAt: '2026-11-28T00:00:00.000Z', githubRecipientLogin: 'bob',
          notificationCandidates: [{ memberKey: 'bob@example.com', reason: 'review-requested' }],
        },
      })
      if (!event) throw new Error('Expected a parsed event.')
      const reader = new DynamoDbGitHubNotificationReader('PLANNING_TABLE_NAME', DynamoDBDocumentClient.from(new DynamoDBClient({})))
      const revalidator: GitHubPullRequestNotificationRevalidator = {
        async readLinkCondition({ workspaceId, repositoryId, teamId }) {
          const current = await reader.readLink(workspaceId, repositoryId)
          return current?.teamId === teamId ? reader.linkTeamCondition(workspaceId, repositoryId, teamId) : undefined
        },
        async readSnapshot({ workspaceId, repositoryId, number }) {
          return await reader.readSnapshot(workspaceId, repositoryId, number) ?? undefined
        },
      }
      // Without a revalidator a GitHub notification is never trusted.
      expect((await readGitHubPullRequestNotificationFence(event, undefined)).current).toBe(false)
      const fence = await readGitHubPullRequestNotificationFence(event, revalidator)
      expect(fence.current).toBe(true)
      expect(fence.condition?.ConditionCheck.ExpressionAttributeValues).toEqual({ ':entryType': 'github-repository-link', ':teamId': 'core' })
      // The notification is written before its snapshot, so a missing snapshot keeps it.
      snapshotSyncedAt = undefined
      expect((await readGitHubPullRequestNotificationFence(event, revalidator)).current).toBe(true)
      // A later read is already stored: the notification describes a state GitHub has left.
      snapshotSyncedAt = '2026-11-28T01:00:00.000Z'
      expect((await readGitHubPullRequestNotificationFence(event, revalidator)).current).toBe(false)
      // A later read that still requests Bob's review confirms the notification.
      requestedReviewers = ['Bob']
      expect((await readGitHubPullRequestNotificationFence(event, revalidator)).current).toBe(true)
      requestedReviewers = ['someone-else']
      // An unreadable snapshot fails the event instead of being trusted.
      snapshotOverrides = { schemaVersion: 99 }
      await expect(readGitHubPullRequestNotificationFence(event, revalidator)).rejects.toMatchObject({ code: 'GitHubIntegrationCorrupt' })
      snapshotOverrides = { syncedAt: 'not a time' }
      await expect(readGitHubPullRequestNotificationFence(event, revalidator)).rejects.toMatchObject({ code: 'GitHubIntegrationCorrupt' })
      snapshotOverrides = {}
      // Delivery checks only the link, since later reads are expected by then.
      expect((await readGitHubPullRequestNotificationFence(event, revalidator, { checkSnapshot: false })).current).toBe(true)
      snapshotSyncedAt = '2026-11-28T00:00:00.000Z'
      link = { ...link, teamId: 'other' }
      expect((await readGitHubPullRequestNotificationFence(event, revalidator)).current).toBe(false)
      // An unreadable link fails delivery too, rather than authorizing it.
      link = { ...link, teamId: 'core', schemaVersion: 99 }
      await expect(readGitHubPullRequestNotificationFence(event, revalidator, { checkSnapshot: false })).rejects.toMatchObject({ code: 'GitHubIntegrationCorrupt' })
      link = undefined
      expect((await readGitHubPullRequestNotificationFence(event, revalidator)).current).toBe(false)
      // Other events are not fenced on a repository link.
      expect((await readGitHubPullRequestNotificationFence({ ...event, eventType: 'work-item.updated' }, revalidator)).current).toBe(true)
    } finally {
      send.mockRestore()
      if (previous === undefined) delete process.env.PLANNING_TABLE_NAME
      else process.env.PLANNING_TABLE_NAME = previous
    }
  })

  test('projects a Team report delivery for a recipient whose Project access is an Enterprise role only', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
          // No legacy project-member row: access comes only from the Enterprise role below.
          return { Items: [
            { entryType: 'team', teamId: 'core' },
            { entryType: 'project', teamId: 'core', projectId: 'platform' },
            { entryType: 'team', teamId: 'other' },
            { entryType: 'project', teamId: 'other', projectId: 'elsewhere' },
          ], $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    let grantedProjectId = 'platform'
    const snapshot = () => createRealtimeEnterpriseSnapshot({
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:work-item-reader', name: 'Work Item reader',
        permissions: ['work-items.read'], guestAssignable: false, revision: 1,
        createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' }],
      roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'reader', principalKind: 'member',
        principalId: 'member@example.com', roleId: 'custom:work-item-reader', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: grantedProjectId } }],
    })
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot() },
    }
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'analytics.report.delivered' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'analytics-report' }, entityId: { S: 'weekly-report' },
        targetType: { S: 'analytics-snapshot' }, targetId: { S: 'snapshot-1' },
        occurredAt: { S: '2026-07-12T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system' }, teamId: { S: 'core' },
          deepLink: { S: '/reports?v=1&report=weekly-report&snapshot=snapshot-1' },
          notificationTitle: { S: 'Weekly portfolio' },
          notificationCandidates: { L: [{ M: { memberKey: { S: 'member@example.com' }, reason: { S: 'report-recipient' } } }] },
        } },
      } },
    })
    try {
      expect(await processCollaborationProjectionBatch({ Records: [record('same-team-grant')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.map((item) => [item.eventId, item.recipientMemberKey]))
        .toEqual([['same-team-grant', 'member@example.com']])

      // A grant on another Team's Project does not open this Team's report.
      grantedProjectId = 'elsewhere'
      expect(await processCollaborationProjectionBatch({ Records: [record('other-team-grant')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.some((item) => item.eventId === 'other-team-grant')).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('projects a GitHub pull request notification for a recipient whose Team access is an Enterprise role only', async () => {
    const keys = [
      'PROCESSED_AUDIT_EVENTS_TABLE_NAME', 'WORKSPACE_ACCESS_TABLE_NAME', 'NOTIFICATIONS_TABLE_NAME',
      'WORK_ITEMS_TABLE_NAME', 'COLLABORATION_TABLE_NAME', 'PROJECT_DIRECTORY_TABLE_NAME',
      'PLANNING_TABLE_NAME', 'SYSTEM_ADMIN_GROUPS', 'COGNITO_USER_POOL_ID',
    ]
    const previous = keys.map((key) => process.env[key])
    keys.forEach((key) => { process.env[key] = key })
    const notifications: Array<Record<string, unknown>> = []
    const groups = spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async () => ({ Groups: [], $metadata: {} }))
    const send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async (command) => {
      if (command instanceof GetCommand) {
        if (command.input.TableName === 'WORKSPACE_ACCESS_TABLE_NAME') {
          const recordKey = String(command.input.Key?.recordKey)
          return { Item: { entryType: 'workspace-member', memberKey: recordKey.slice('MEMBER#'.length), role: 'member', status: 'active' }, $metadata: {} }
        }
        return { $metadata: {} }
      }
      if (command instanceof QueryCommand) {
        if (command.input.TableName === 'COLLABORATION_TABLE_NAME') return { Items: [], $metadata: {} }
        if (command.input.TableName === 'PROJECT_DIRECTORY_TABLE_NAME') {
          // No legacy project-member row: access comes only from the Enterprise role below.
          return { Items: [
            { entryType: 'team', teamId: 'core' },
            { entryType: 'project', teamId: 'core', projectId: 'platform' },
            { entryType: 'team', teamId: 'other' },
            { entryType: 'project', teamId: 'other', projectId: 'elsewhere' },
          ], $metadata: {} }
        }
      }
      if (command instanceof TransactWriteCommand) {
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.TableName === 'NOTIFICATIONS_TABLE_NAME' && item.Put.Item) notifications.push(item.Put.Item)
        }
        return { $metadata: {} }
      }
      if (command instanceof PutCommand) return { $metadata: {} }
      throw new Error('Unexpected projection command')
    })
    let grantedProjectId = 'platform'
    const snapshot = () => createRealtimeEnterpriseSnapshot({
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:work-item-reader', name: 'Work Item reader',
        permissions: ['work-items.read'], guestAssignable: false, revision: 1,
        createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' }],
      roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'reader', principalKind: 'member',
        principalId: 'bob@example.com', roleId: 'custom:work-item-reader', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: grantedProjectId } }],
    })
    const githubPullRequests: GitHubPullRequestNotificationRevalidator = {
      readLinkCondition: async ({ workspaceId, repositoryId, teamId }) => ({ ConditionCheck: {
        TableName: 'PLANNING_TABLE_NAME',
        Key: { workspaceId, recordKey: `GITHUB_REPOSITORY#${repositoryId}` },
        ConditionExpression: '#teamId = :teamId',
        ExpressionAttributeNames: { '#teamId': 'teamId' },
        ExpressionAttributeValues: { ':teamId': teamId },
      } }),
      readSnapshot: async () => undefined,
    }
    const dependencies = {
      deletedFileCleanup: { readFile: async () => undefined, queryRows: async () => [], tagDeletedObjectVersion: async () => {}, expireMetadata: async () => {} },
      curatedContextSearch: { upsertCurrent: async () => {}, deleteCurrent: async () => {} }, realtime: { publish: async () => {} },
      enterpriseIdentity: { getSnapshot: async () => snapshot() },
      githubPullRequests,
    }
    const record = (eventId: string) => ({
      eventName: 'INSERT', dynamodb: { SequenceNumber: eventId, NewImage: {
        eventId: { S: eventId }, eventType: { S: 'github.pull_request_review_requested' }, workspaceId: { S: 'workspace-1' },
        entityType: { S: 'github-pull-request' }, entityId: { S: '42#7' },
        occurredAt: { S: '2026-11-28T00:00:00.000Z' }, outboxStatus: { S: 'pending' },
        metadata: { M: {
          actorMemberKey: { S: 'system' }, teamId: { S: 'core' }, deepLink: { S: '/home' },
          notificationTitle: { S: 'acme/app#7 Review me' },
          githubPullRequestSyncedAt: { S: '2026-11-28T00:00:00.000Z' }, githubRecipientLogin: { S: 'bob' },
          notificationCandidates: { L: [{ M: { memberKey: { S: 'bob@example.com' }, reason: { S: 'review-requested' } } }] },
        } },
      } },
    })
    try {
      expect(await processCollaborationProjectionBatch({ Records: [record('same-team-grant')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.map((item) => [item.eventId, item.recipientMemberKey]))
        .toEqual([['same-team-grant', 'bob@example.com']])

      // A grant on another Team's Project does not open this Team's pull requests.
      grantedProjectId = 'elsewhere'
      expect(await processCollaborationProjectionBatch({ Records: [record('other-team-grant')] }, dependencies))
        .toEqual({ batchItemFailures: [] })
      expect(notifications.some((item) => item.eventId === 'other-team-grant')).toBe(false)
    } finally {
      send.mockRestore()
      groups.mockRestore()
      keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index] })
    }
  })

  test('authorizes Planning update activity through Enterprise Planning read grants', () => {
    const snapshot = createRealtimeEnterpriseSnapshot({
      customRoles: [{ workspaceId: 'workspace-1', roleId: 'custom:planning-reader', name: 'Planning reader',
        permissions: ['planning.read'], guestAssignable: false, revision: 1,
        createdAt: '2026-07-01T00:00:00.000Z', updatedAt: '2026-07-01T00:00:00.000Z' }],
      roleAssignments: [{ workspaceId: 'workspace-1', assignmentId: 'planning-reader', principalKind: 'member',
        principalId: 'member@example.com', roleId: 'custom:planning-reader', source: 'direct',
        scope: { workspaceId: 'workspace-1', kind: 'project', targetId: 'platform' } }],
    })
    const scope = { workspaceId: 'workspace-1', teamId: 'core', projectId: 'platform' }

    for (const eventType of ['planning-update.published', 'planning-update.health-degraded', 'planning-update.commented']) {
      expect(resolveEnterpriseNotificationAuthorization(
        { ...scope, eventType },
        'member@example.com',
        'member',
        snapshot,
        'core',
        [],
        true,
      )).toEqual({ authoritative: true, allowed: true })
    }
    // Other events still need the Work Item read permission.
    expect(resolveEnterpriseNotificationAuthorization(
      { ...scope, eventType: 'comment.created' },
      'member@example.com',
      'member',
      snapshot,
      'core',
      [],
      true,
    )).toEqual({ authoritative: true, allowed: false })
  })

  test('excludes deactivated Workspace members from notification recipients', () => {
    expect(isActiveWorkspaceNotificationMember('departed@example.com', {
      entryType: 'workspace-member',
      memberKey: 'departed@example.com',
      status: 'deactivated',
    })).toBe(false)
    expect(isActiveWorkspaceNotificationMember('active@example.com', {
      entryType: 'workspace-member',
      memberKey: 'active@example.com',
      status: 'active',
    })).toBe(true)
  })

  test('excludes members whose access expired while a handover keeps them active (ADR 0095)', () => {
    const now = new Date('2026-11-24T00:00:00.000Z')
    const guest = (accessExpiresAt: unknown) => ({
      entryType: 'workspace-member',
      memberKey: 'guest@example.com',
      status: 'active',
      accessExpiresAt,
    })

    expect(isActiveWorkspaceNotificationMember('guest@example.com', guest('2026-11-23T00:00:00.000Z'), now)).toBe(false)
    expect(isActiveWorkspaceNotificationMember('guest@example.com', guest('2026-11-24T00:00:00.000Z'), now)).toBe(false)
    // A malformed expiry fails closed.
    expect(isActiveWorkspaceNotificationMember('guest@example.com', guest(42), now)).toBe(false)
    expect(isActiveWorkspaceNotificationMember('guest@example.com', guest('2026-11-25T00:00:00.000Z'), now)).toBe(true)
  })

  test('checks every current Cognito group page for the system-admin fallback', async () => {
    const activeDirectory: ProjectDirectoryItem[] = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
    ]
    const event = { teamId: 'core', projectId: 'platform' }
    const requestedTokens: Array<string | undefined> = []
    const currentSystemAdmin = await hasCurrentSystemAdminMembership(
      ['mukuroji-system-admins'],
      async (nextToken) => {
        requestedTokens.push(nextToken)
        return nextToken
          ? { groupNames: ['mukuroji-system-admins'] }
          : { groupNames: ['ordinary-members'], nextToken: 'page-2' }
      },
    )
    const ordinaryMember = await hasCurrentSystemAdminMembership(
      ['mukuroji-system-admins'],
      async () => ({ groupNames: ['ordinary-members'] }),
    )

    expect(hasEligibleProjectAccess(event, 'admin@example.com', activeDirectory)).toBe(false)
    expect(hasActiveNotificationScope(event, activeDirectory)).toBe(true)
    expect(currentSystemAdmin).toBe(true)
    expect(ordinaryMember).toBe(false)
    expect(requestedTokens).toEqual([undefined, 'page-2'])
    expect(hasActiveNotificationScope(event, [
      { entryType: 'team', teamId: 'core', archivedAt: '2026-07-12T12:00:00.000Z' },
      ...activeDirectory.slice(1),
    ])).toBe(false)
  })

  test('realtime separates active resource existence from legacy project membership', () => {
    const session: RealtimeSessionItem = {
      connectionId: 'connection-1',
      itemType: 'connection',
      workspaceId: 'workspace-1',
      memberKey: 'member@example.com',
      teamId: 'core',
      issueId: 'example',
      projectId: 'platform',
      systemAdmin: false,
      canWrite: true,
      scopeKey: 'workspace-1#work-item#team/core/issue/example',
      expiresAt: 2_000_000_000,
      authorizationExpiresAt: 2_000_000_000,
      authenticatedAt: 1_999_999_000,
      tokenExpiresAt: 2_000_000_000,
      authenticationSessionId: 'authentication-session-1',
      authenticationMethods: ['pwd'],
      clientIp: '203.0.113.10',
    }
    const activeDirectory: RealtimeAuthorizationDirectoryItem[] = [
      { entryType: 'team', teamId: 'core' },
      { entryType: 'project', teamId: 'core', projectId: 'platform' },
      {
        entryType: 'project-member',
        projectId: 'platform',
        memberKey: 'member@example.com',
        role: 'viewer',
      },
    ]

    expect(hasRealtimeDirectoryAccess(session, activeDirectory)).toBe(true)
    expect(hasRealtimeDirectoryWriteAccess(session, activeDirectory, 'member')).toBe(false)
    const memberDirectory = activeDirectory.map((item) =>
      item.entryType === 'project-member' ? { ...item, role: 'member' } : item
    )
    expect(hasRealtimeDirectoryWriteAccess(session, memberDirectory, 'member')).toBe(true)
    expect(hasRealtimeDirectoryWriteAccess(session, memberDirectory, 'guest')).toBe(false)
    const directoryWithoutLegacyMember = activeDirectory.filter((item) =>
      item.entryType !== 'project-member'
    )
    expect(hasActiveRealtimeResourceScope(session, directoryWithoutLegacyMember)).toBe(true)
    expect(hasRealtimeLegacyDirectoryAccess(session, directoryWithoutLegacyMember)).toBe(false)
    expect(hasRealtimeDirectoryAccess(session, directoryWithoutLegacyMember)).toBe(false)
    expect(hasRealtimeDirectoryAccess(session, [
      { entryType: 'team', teamId: 'core', archivedAt: '2026-07-12T12:00:00.000Z' },
      ...activeDirectory.slice(1),
    ])).toBe(false)
    expect(hasCurrentRealtimeWorkItemScope(session, createRealtimeWorkItem())).toBe(true)
    expect(hasCurrentRealtimeWorkItemScope(session, createRealtimeWorkItem({
      directoryProjectId: 'workspace-1#project#replacement-project',
      assignedProjectId: 'replacement-project',
    }))).toBe(false)
    expect(hasCurrentRealtimeWorkItemScope(session, {
      ...createRealtimeWorkItem(),
      status: 'started',
    })).toBe(false)
  })

  test('realtime enterprise access combines live SCIM/Cognito groups and authoritative roles', async () => {
    const updatedAt = '2026-07-18T00:00:00.000Z'
    const snapshot = createRealtimeEnterpriseSnapshot({
      identityProviders: [{
        workspaceId: 'workspace-1',
        providerId: 'provider-1',
        kind: 'oidc',
        displayName: 'Enterprise OIDC',
        cognitoProviderName: 'EnterpriseOidc',
        status: 'active',
        revision: 1,
        issuer: 'https://idp.example.com',
        clientId: 'enterprise-client',
        authorizationEndpoint: 'https://idp.example.com/authorize',
        tokenEndpoint: 'https://idp.example.com/token',
        jwksUri: 'https://idp.example.com/jwks',
        scopes: ['openid', 'email'],
        createdAt: updatedAt,
        updatedAt,
        lastTestedAt: updatedAt,
      }],
      customRoles: [{
        workspaceId: 'workspace-1',
        roleId: 'custom:realtime-reader',
        name: 'Realtime reader',
        permissions: ['work-items.read'],
        guestAssignable: true,
        revision: 1,
        createdAt: updatedAt,
        updatedAt,
      }],
      groupMappings: [{
        workspaceId: 'workspace-1',
        mappingId: 'mapping-1',
        identityProviderId: 'provider-1',
        directoryGroupId: 'entra-readers',
        roleId: 'custom:realtime-reader',
        scope: { workspaceId: 'workspace-1', kind: 'workspace' },
        enabled: true,
        priority: 10,
        revision: 1,
        updatedAt,
      }],
      scimUsers: [{
        workspaceId: 'workspace-1',
        userId: 'scim-user-1',
        externalId: 'external-user-1',
        identityProviderId: 'provider-1',
        userName: 'member@example.com',
        emails: ['member@example.com'],
        active: true,
        linkedMemberKey: 'member@example.com',
        groupIds: ['scim-group-1'],
        version: 1,
        appliedVersion: 1,
        appliedAt: updatedAt,
        createdAt: updatedAt,
        updatedAt,
      }],
      scimGroups: [{
        workspaceId: 'workspace-1',
        groupId: 'scim-group-1',
        externalId: 'entra-readers',
        identityProviderId: 'provider-1',
        displayName: 'Realtime readers',
        active: true,
        memberUserIds: ['scim-user-1'],
        version: 1,
        appliedVersion: 1,
        appliedAt: updatedAt,
        createdAt: updatedAt,
        updatedAt,
      }],
    })

    const access = evaluateRealtimeEnterpriseAccess({
      snapshot,
      memberKey: 'member@example.com',
      memberEmail: 'member@example.com',
      workspaceRole: 'member',
      cognitoGroupIds: ['cognito-current-group'],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: false,
      legacyWriteAllowed: false,
      teamId: 'core',
      projectId: 'platform',
      projectScopeOwnerTeamId: 'core',
    })

    expect(access).toMatchObject({
      allowed: true,
      canWrite: false,
      external: false,
      workspaceRoleSuppressed: true,
    })
    expect(access.directoryGroupIds).toEqual(['cognito-current-group'])
    expect(await hasValidRealtimeCognitoProviderBindings(
      snapshot,
      'member@example.com',
      'member@example.com',
      'EnterpriseOidc',
      async () => ({
        providerName: 'EnterpriseOidc',
        providerType: 'OIDC',
        providerDetails: {
          oidc_issuer: 'https://idp.example.com',
          client_id: 'enterprise-client',
        },
      }),
    )).toBe(true)
    expect(await hasValidRealtimeCognitoProviderBindings(
      snapshot,
      'member@example.com',
      'member@example.com',
      'EnterpriseOidc',
      async () => ({
        providerName: 'EnterpriseOidc',
        providerType: 'OIDC',
        providerDetails: {
          oidc_issuer: 'https://replacement.example.com',
          client_id: 'enterprise-client',
        },
      }),
    )).toBe(false)

    const unqualifiedCognitoMappingAccess = evaluateRealtimeEnterpriseAccess({
      snapshot: {
        ...snapshot,
        groupMappings: snapshot.groupMappings.map((mapping) => ({
          ...mapping,
          directoryGroupId: 'cognito-current-group',
        })),
        scimUsers: [],
        scimGroups: [],
      },
      memberKey: 'member@example.com',
      memberEmail: 'member@example.com',
      workspaceRole: 'member',
      cognitoGroupIds: ['cognito-current-group'],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: true,
      legacyWriteAllowed: true,
      teamId: 'core',
      projectId: 'platform',
      projectScopeOwnerTeamId: 'core',
    })
    expect(unqualifiedCognitoMappingAccess).toMatchObject({
      allowed: true,
      canWrite: true,
      workspaceRoleSuppressed: false,
    })

    const mismatchedProviderAccess = evaluateRealtimeEnterpriseAccess({
      snapshot: {
        ...snapshot,
        groupMappings: snapshot.groupMappings.map((mapping) => ({
          ...mapping,
          identityProviderId: 'provider-2',
        })),
      },
      memberKey: 'member@example.com',
      memberEmail: 'member@example.com',
      workspaceRole: 'member',
      cognitoGroupIds: [],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: true,
      legacyWriteAllowed: true,
      teamId: 'core',
      projectId: 'platform',
      projectScopeOwnerTeamId: 'core',
    })
    expect(mismatchedProviderAccess).toMatchObject({
      allowed: false,
      canWrite: false,
      workspaceRoleSuppressed: true,
    })

    const directMemberAssignmentAccess = evaluateRealtimeEnterpriseAccess({
      snapshot: {
        ...snapshot,
        groupMappings: [],
        scimUsers: [],
        scimGroups: [],
        roleAssignments: [{
          workspaceId: 'workspace-1',
          assignmentId: 'assignment-member-1',
          principalKind: 'member',
          principalId: 'member@example.com',
          roleId: 'custom:realtime-reader',
          scope: {
            workspaceId: 'workspace-1',
            kind: 'project',
            targetId: 'platform',
          },
          source: 'direct',
        }],
      },
      memberKey: 'member@example.com',
      memberEmail: 'member@example.com',
      workspaceRole: 'member',
      cognitoGroupIds: [],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: false,
      legacyWriteAllowed: false,
      teamId: 'core',
      projectId: 'platform',
      projectScopeOwnerTeamId: 'core',
    })
    expect(directMemberAssignmentAccess).toMatchObject({
      allowed: true,
      canWrite: false,
      workspaceRoleSuppressed: true,
    })

    const directGroupAssignmentAccess = evaluateRealtimeEnterpriseAccess({
      snapshot: {
        ...snapshot,
        groupMappings: [],
        scimUsers: [],
        scimGroups: [],
        roleAssignments: [{
          workspaceId: 'workspace-1',
          assignmentId: 'assignment-group-1',
          principalKind: 'directory-group',
          principalId: 'cognito-current-group',
          roleId: 'custom:realtime-reader',
          scope: { workspaceId: 'workspace-1', kind: 'workspace' },
          source: 'direct',
        }],
      },
      memberKey: 'member@example.com',
      memberEmail: 'member@example.com',
      workspaceRole: 'member',
      cognitoGroupIds: ['cognito-current-group'],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: false,
      legacyWriteAllowed: false,
      teamId: 'core',
      projectId: 'platform',
      projectScopeOwnerTeamId: 'core',
    })
    expect(directGroupAssignmentAccess).toMatchObject({
      allowed: true,
      canWrite: false,
      workspaceRoleSuppressed: true,
    })

    const projectScopedAccess = evaluateRealtimeEnterpriseAccess({
      snapshot: {
        ...snapshot,
        groupMappings: snapshot.groupMappings.map((mapping) => ({
          ...mapping,
          scope: {
            workspaceId: 'workspace-1',
            kind: 'project' as const,
            targetId: 'platform',
          },
        })),
      },
      memberKey: 'member@example.com',
      memberEmail: 'member@example.com',
      workspaceRole: 'member',
      cognitoGroupIds: [],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: false,
      legacyWriteAllowed: false,
      teamId: 'core',
      projectId: 'platform',
      projectScopeOwnerTeamId: 'core',
    })
    expect(projectScopedAccess).toMatchObject({
      allowed: true,
      canWrite: false,
      workspaceRoleSuppressed: true,
    })

    const teamScopedAuthoritativeDenial = evaluateRealtimeEnterpriseAccess({
      snapshot: createRealtimeEnterpriseSnapshot({
        customRoles: [{
          workspaceId: 'workspace-1',
          roleId: 'custom:file-only',
          name: 'File only',
          permissions: ['files.read'],
          guestAssignable: true,
          revision: 1,
          createdAt: updatedAt,
          updatedAt,
        }],
        roleAssignments: [{
          workspaceId: 'workspace-1',
          assignmentId: 'assignment-team-1',
          principalKind: 'member',
          principalId: 'member@example.com',
          roleId: 'custom:file-only',
          scope: {
            workspaceId: 'workspace-1',
            kind: 'team',
            targetId: 'core',
          },
          source: 'direct',
        }],
      }),
      memberKey: 'member@example.com',
      memberEmail: 'member@example.com',
      workspaceRole: 'owner',
      cognitoGroupIds: [],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: true,
      legacyWriteAllowed: true,
      teamId: 'core',
    })
    expect(teamScopedAuthoritativeDenial).toMatchObject({
      allowed: false,
      canWrite: false,
      workspaceRoleSuppressed: true,
    })
  })

  test('realtime shares raw Cognito provider reads only within the short cache TTL', async () => {
    let currentTime = 0
    let reads = 0
    const readBinding = createCachedRealtimeCognitoProviderBindingReader(
      async (providerName) => {
        reads += 1
        return {
          providerName,
          providerType: 'OIDC',
          providerDetails: {
            oidc_issuer: 'https://idp.example.com',
            client_id: 'enterprise-client',
          },
        }
      },
      () => currentTime,
    )

    const [first, second] = await Promise.all([
      readBinding('EnterpriseOidc'),
      readBinding('EnterpriseOidc'),
    ])
    expect(first).toEqual(second)
    expect(reads).toBe(1)

    currentTime = 29_999
    await readBinding('EnterpriseOidc')
    expect(reads).toBe(1)

    currentTime = 30_000
    await readBinding('EnterpriseOidc')
    expect(reads).toBe(2)
  })

  test('realtime SSO assurance rejects password and stale provider-revision tickets', () => {
    const updatedAt = '2026-07-18T00:00:00.000Z'
    const provider = {
      workspaceId: 'workspace-1',
      providerId: 'provider-1',
      kind: 'oidc' as const,
      displayName: 'Enterprise OIDC',
      cognitoProviderName: 'EnterpriseOidc',
      status: 'active' as const,
      revision: 1,
      issuer: 'https://idp.example.com',
      clientId: 'enterprise-client',
      authorizationEndpoint: 'https://idp.example.com/authorize',
      tokenEndpoint: 'https://idp.example.com/token',
      jwksUri: 'https://idp.example.com/jwks',
      scopes: ['openid', 'email'],
      createdAt: updatedAt,
      updatedAt,
      lastTestedAt: updatedAt,
    }
    const snapshot = createRealtimeEnterpriseSnapshot({
      identityProviders: [provider],
      domains: [{
        workspaceId: 'workspace-1',
        domainId: 'domain-1',
        domain: 'example.com',
        status: 'verified',
        verificationRecordName: '_mukuroji.example.com',
        enforceSso: true,
        identityProviderId: provider.providerId,
        revision: 1,
        createdAt: updatedAt,
        updatedAt,
        verifiedAt: updatedAt,
      }],
    })
    const currentMarker = createEnterpriseSsoAuthenticationMethod(
      provider.providerId,
      provider.revision,
    )

    expect(hasCurrentRealtimeEnterpriseSsoAssurance(
      snapshot,
      'member@example.com',
      ['PASSWORD'],
    )).toBe(false)
    expect(hasCurrentRealtimeEnterpriseSsoAssurance(
      snapshot,
      'member@example.com',
      [currentMarker],
    )).toBe(true)

    const revisedSnapshot = {
      ...snapshot,
      identityProviders: [{ ...provider, revision: provider.revision + 1 }],
    }
    expect(hasCurrentRealtimeEnterpriseSsoAssurance(
      revisedSnapshot,
      'member@example.com',
      [currentMarker],
    )).toBe(false)
    expect(hasCurrentRealtimeEnterpriseSsoAssurance(
      revisedSnapshot,
      'member@example.com',
      [createEnterpriseSsoAuthenticationMethod(provider.providerId, provider.revision + 1)],
    )).toBe(true)
    expect(hasCurrentRealtimeEnterpriseSsoAssurance(
      snapshot,
      'external@other.example',
      ['PASSWORD'],
    )).toBe(true)
    expect(hasCurrentRealtimeEnterpriseSsoAssurance(
      { ...snapshot, identityProviders: [] },
      'member@example.com',
      [currentMarker],
    )).toBe(false)
  })

  test('realtime selects legacy ACL without weakening external ceilings or SCIM deactivation', () => {
    const updatedAt = '2026-07-18T00:00:00.000Z'
    const policy = {
      workspaceId: 'workspace-1',
      loginMode: 'password-or-sso',
      mfaRequirement: 'optional',
      sessionLifetimeMinutes: 480,
      idleTimeoutMinutes: 60,
      reauthenticationIntervalMinutes: 120,
      sensitiveActionReauthenticationMinutes: 15,
      ipAllowlistMode: 'disabled',
      ipAllowlist: [],
      externalAccess: {
        allowGuests: true,
        allowExternalCollaborators: true,
        requireMfa: false,
        maximumSessionLifetimeMinutes: 120,
        allowedGuestDomains: [],
        permissionCeiling: ['work-items.read'],
      },
      revision: 1,
      updatedAt,
      updatedBy: 'owner@example.com',
    } satisfies EnterpriseSecurityPolicy
    const snapshot = createRealtimeEnterpriseSnapshot({
      policy,
      domains: [{
        workspaceId: 'workspace-1',
        domainId: 'domain-1',
        domain: 'managed.example',
        status: 'verified',
        verificationRecordName: '_mukuroji.managed.example',
        enforceSso: false,
        revision: 1,
        createdAt: updatedAt,
        updatedAt,
      }],
    })
    const baseInput = {
      snapshot,
      memberKey: 'external@example.net',
      memberEmail: 'external@example.net',
      workspaceRole: 'member',
      cognitoGroupIds: [],
      currentSystemAdministrator: false,
      breakGlass: false,
      legacyReadAllowed: true,
      legacyWriteAllowed: true,
      teamId: 'core',
      projectId: 'platform',
      projectScopeOwnerTeamId: 'core',
    } satisfies EvaluateRealtimeEnterpriseAccessInput

    expect(evaluateRealtimeEnterpriseAccess(baseInput)).toMatchObject({
      allowed: true,
      canWrite: false,
      external: true,
    })
    expect(evaluateRealtimeEnterpriseAccess({
      ...baseInput,
      legacyReadAllowed: false,
    })).toMatchObject({ allowed: false, canWrite: false })
    expect(evaluateRealtimeEnterpriseAccess({
      ...baseInput,
      workspaceRole: 'guest',
      snapshot: {
        ...snapshot,
        policy: {
          ...policy,
          externalAccess: {
            ...policy.externalAccess,
            allowGuests: false,
          },
        },
      },
    })).toMatchObject({ allowed: false, canWrite: false, external: true })
    expect(evaluateRealtimeEnterpriseAccess({
      ...baseInput,
      snapshot: {
        ...snapshot,
        identityProviders: [{
          workspaceId: 'workspace-1',
          providerId: 'provider-1',
          kind: 'oidc',
          displayName: 'Enterprise OIDC',
          cognitoProviderName: 'EnterpriseOidc',
          status: 'active',
          revision: 1,
          issuer: 'https://idp.example.com',
          clientId: 'enterprise-client',
          authorizationEndpoint: 'https://idp.example.com/authorize',
          tokenEndpoint: 'https://idp.example.com/token',
          jwksUri: 'https://idp.example.com/jwks',
          scopes: ['openid', 'email'],
          createdAt: updatedAt,
          updatedAt,
          lastTestedAt: updatedAt,
        }],
        scimUsers: [{
          workspaceId: 'workspace-1',
          userId: 'scim-user-1',
          externalId: 'external-user-1',
          identityProviderId: 'provider-1',
          userName: 'external@example.net',
          emails: ['external@example.net'],
          active: false,
          linkedMemberKey: 'external@example.net',
          groupIds: [],
          version: 2,
          appliedVersion: 1,
          appliedAt: updatedAt,
          createdAt: updatedAt,
          updatedAt,
        }],
      },
    })).toMatchObject({ allowed: false, canWrite: false })
  })

  test('realtime enterprise session obeys current policy reductions and idle deadlines', () => {
    const now = 2_000_000_000
    const policy = {
      workspaceId: 'workspace-1',
      loginMode: 'password-or-sso',
      mfaRequirement: 'optional',
      sessionLifetimeMinutes: 60,
      idleTimeoutMinutes: 10,
      reauthenticationIntervalMinutes: 5,
      sensitiveActionReauthenticationMinutes: 1,
      ipAllowlistMode: 'disabled',
      ipAllowlist: [],
      externalAccess: {
        allowGuests: true,
        allowExternalCollaborators: true,
        requireMfa: false,
        maximumSessionLifetimeMinutes: 2,
        allowedGuestDomains: [],
        permissionCeiling: ['work-items.read'],
      },
      revision: 1,
      updatedAt: '2026-07-18T00:00:00.000Z',
      updatedBy: 'owner@example.com',
    } satisfies EnterpriseSecurityPolicy
    const toTimestamp = (epochSeconds: number) => new Date(epochSeconds * 1_000).toISOString()
    const session = {
      authorizationExpiresAt: now + 3_600,
      authenticatedAt: now - 30,
      tokenExpiresAt: now + 3_600,
      authenticationMethods: ['pwd', 'software_token_mfa'],
      clientIp: '203.0.113.10',
      createdAt: toTimestamp(now - 300),
      connectedAt: toTimestamp(now - 300),
      lastSeenAt: toTimestamp(now - 60),
    }

    expect(isRealtimeEnterpriseSessionFresh(policy, session, false, false, false, now)).toBe(true)
    expect(isRealtimeEnterpriseSessionFresh(policy, {
      ...session,
      createdAt: toTimestamp(now - 301),
    }, false, false, false, now)).toBe(false)
    expect(isRealtimeEnterpriseSessionFresh(policy, {
      ...session,
      lastSeenAt: toTimestamp(now - 601),
    }, false, false, false, now)).toBe(false)
    expect(isRealtimeEnterpriseSessionFresh(policy, {
      ...session,
      createdAt: toTimestamp(now - 121),
    }, true, false, false, now)).toBe(false)
    expect(isRealtimeEnterpriseSessionFresh(policy, {
      ...session,
      createdAt: toTimestamp(now - 61),
    }, false, true, false, now)).toBe(false)
    expect(isRealtimeEnterpriseSessionFresh(undefined, {
      ...session,
      authorizationExpiresAt: now,
    }, false, false, false, now)).toBe(false)
  })

  test('realtime system-admin authorization checks every current Cognito group page', async () => {
    const requestedTokens: Array<string | undefined> = []
    const authorized = await hasCurrentRealtimeSystemAdminMembership(
      ['mukuroji-system-admins'],
      async (nextToken) => {
        requestedTokens.push(nextToken)
        return nextToken
          ? { groupNames: ['mukuroji-system-admins'] }
          : { groupNames: ['ordinary-members'], nextToken: 'page-2' }
      },
    )

    expect(authorized).toBe(true)
    expect(requestedTokens).toEqual([undefined, 'page-2'])
    expect(await hasCurrentRealtimeSystemAdminMembership(
      ['mukuroji-system-admins'],
      async () => ({ groupNames: ['ordinary-members'] }),
    )).toBe(false)
  })

  test('realtime typing requires write access and session refresh cannot extend authorization', () => {
    expect(isRealtimeTypingAllowed(false, true)).toBe(false)
    expect(isRealtimeTypingAllowed(false, false)).toBe(true)
    expect(isRealtimeTypingAllowed(true, true)).toBe(true)
    expect(capRealtimeSessionExpiry(2_000_003_600, 2_000_000_900)).toBe(2_000_000_900)
  })
})
