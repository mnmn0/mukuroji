import {
  CreateTableCommand,
  DescribeTableCommand,
  type DynamoDBClient,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb'
import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb'
import { getConfiguredDynamoDbEndpoint } from '../audit'
import {
  AGENT_RUN_NOTIFICATION_REASONS,
  isCanonicalWorkItemKey,
  parseNotificationMessage,
  type NotificationCategoryChannels,
  type NotificationMessage,
  type NotificationMutes,
  type PersonalNotificationReminderDays,
} from '@mukuroji/contracts'
import { NotificationError } from './domain/notification-error'
import { EMAIL_SUPPRESSION_ITEM_TYPE, EMAIL_SUPPRESSION_KEY } from './domain/email-suppression'
import {
  categoryChannelsEqual,
  hasNotificationMutes,
  normalizeNotificationCategoryChannels,
  normalizeNotificationMutes,
  notificationMutesEqual,
  resolveNotificationRouting,
  type NotificationRoutingSubject,
} from './domain/notification-routing'
import { normalizePersonalReminderDays, reminderDaysEqual } from './domain/reminder-days'
import { loadServerConfig } from '../../infrastructure/config/server-config'
import { createDynamoDbSdkClient, wrapDynamoDbDocumentClient } from '../../infrastructure/aws/dynamodb-client'

export { NotificationError }

/** Notification timeline で選択できる保存状態です。 */
export type NotificationState = 'unread' | 'read' | 'archived' | 'snoozed'

/** Notification timeline の filter です。 */
export type NotificationFilter = 'all' | NotificationState

/** Notification mutation の action です。 */
export type NotificationAction =
  | 'mark-read'
  | 'mark-unread'
  | 'archive'
  | 'restore'
  | 'snooze'

/** Digest をまとめる頻度です。 */
export type NotificationFrequency = 'instant' | 'hourly' | 'daily' | 'weekly'

/** Notification を配送できる channel 設定です。 */
export type NotificationChannels = {
  /** In-app Inbox に通知を表示するかどうかです。 */
  inApp: boolean
  /** Email delivery plan を作成するかどうかです。 */
  email: boolean
  /** Push delivery plan を作成するかどうかです。 */
  push: boolean
  /** Whether newly created notifications should also be delivered to Slack. */
  slack?: boolean
}

/** Notification delivery を止める quiet hours です。 */
export type NotificationQuietHours = {
  /** Quiet hours を有効にするかどうかです。 */
  enabled: boolean
  /** Quiet hours の開始時刻を表す `HH:mm` です。 */
  start: string
  /** Quiet hours の終了時刻を表す `HH:mm` です。 */
  end: string
  /** Quiet hours を評価する IANA time zone です。 */
  timeZone: string
}

/** ユーザー別 notification preference です。 */
export type NotificationPreferences = {
  /** 保存済み preference の optimistic concurrency version です。 */
  version: number
  /** Channel ごとの有効状態です。 */
  channels: NotificationChannels
  /** Instant または digest の頻度です。 */
  frequency: NotificationFrequency
  /** Delivery を避ける時間帯です。 */
  quietHours: NotificationQuietHours
  /** The member's own reminder day overrides; omitted when they set none. */
  reminderDays?: PersonalNotificationReminderDays
  /** Channels the member turned off per notification category; omitted when none. */
  categoryChannels?: NotificationCategoryChannels
  /** Projects and Teams the member muted; omitted when they muted none. */
  mutes?: NotificationMutes
  /** 最終保存時刻です。未保存の default では省略します。 */
  updatedAt?: string
  /** Server-owned start of the current Slack opt-in period; omitted from HTTP preferences. */
  slackEnabledAt?: string
  /** Server-owned start of the current Email opt-in period; omitted from HTTP preferences. */
  emailEnabledAt?: string
  /** Server-owned start of the current push opt-in period; omitted from HTTP preferences. */
  pushEnabledAt?: string
}

/** Notification preference を置き換える入力です。 */
export type UpdateNotificationPreferencesInput = {
  /** 読み込み時点の preference version です。 */
  version: number
  /** 保存する channel 設定です。 */
  channels: NotificationChannels
  /** 保存する delivery frequency です。 */
  frequency: NotificationFrequency
  /** 保存する quiet hours です。 */
  quietHours: NotificationQuietHours
  /**
   * Replacement reminder day overrides. Omitted keeps the saved overrides, so a client that does
   * not know the field cannot clear them; an empty object clears them.
   */
  reminderDays?: PersonalNotificationReminderDays
  /**
   * Replacement category channel settings. Omitted keeps the saved settings, and an empty
   * object clears them.
   */
  categoryChannels?: NotificationCategoryChannels
  /** Replacement mutes. Omitted keeps the saved mutes. */
  mutes?: NotificationMutes
}

/** Inbox API が返す render-ready notification です。 */
export type NotificationItem = {
  /** Recipient と sort key に束縛された opaque ID です。 */
  id: string
  /** 元になった immutable audit event ID です。 */
  eventId: string
  /** `comment.replied` などの event type です。 */
  eventType: string
  /** Notification の認可対象を再解決する canonical entity ID です。 */
  entityId?: string
  /** Recipient が通知対象になった理由です。 */
  reasons: string[]
  /** Actor の安全な表示ラベルです。 */
  actorLabel?: string
  /** 対象 Work Item などの表示タイトルです。 */
  title?: string
  /** Short key such as `ABC-123` of the target Work Item, when it has one. */
  workItemKey?: string
  /** Event の安全な短い概要です。 */
  summary?: string
  /** System が書いた概要の code と値です。読む人の言語で文にします。 */
  message?: NotificationMessage
  /** App 内で対象を開く相対 path です。 */
  deepLink?: string
  /** 対象 Team ID です。 */
  teamId?: string
  /** 現在の assigned Project ID です。 */
  projectId?: string
  /** 対象 Work Item ID です。 */
  issueId?: string
  /** Team Triage queue の対象 Entry ID です。 */
  triageEntryId?: string
  /** 対象 comment ID です。 */
  commentId?: string
  /** Reply が属する root comment ID です。 */
  rootCommentId?: string
  /** Scheduled health update の Project / Team / Initiative target type です。 */
  planningTargetType?: 'project' | 'initiative' | 'team'
  /** Scheduled health update の canonical target ID です。 */
  planningTargetId?: string
  /** Current Planning target を再検証する record key です。 */
  planningTargetRecordKey?: string
  /**
   * Member whose overloaded workload a Team workload notification names. It is persistence-only:
   * the Inbox rechecks that the recipient can still read one of this member's Projects, and the
   * API removes it before the notification is serialized.
   */
  workloadMemberKey?: string
  /** Scheduled health update が対象にした cadence deadline です。 */
  planningNextDueAt?: string
  /** Scheduled health update の notification stage です。 */
  planningNotificationKind?: 'reminder' | 'overdue' | 'escalation'
  /** Event 発生日時です。 */
  occurredAt: string
  /** 現在の Inbox state です。 */
  state: NotificationState
  /** Read にした日時です。 */
  readAt?: string
  /** Archive にした日時です。 */
  archivedAt?: string
  /** Snooze が終了する日時です。 */
  snoozedUntil?: string
}

/** Notification page の取得条件です。 */
export type ListNotificationsInput = {
  /** Canonical Workspace ID です。 */
  workspaceId: string
  /** 認証済み Workspace member key です。 */
  memberKey: string
  /** Timeline state filter です。 */
  filter?: NotificationFilter
  /** Event type の追加 filter です。 */
  eventType?: string
  /** 1 page の最大件数です。 */
  limit?: number
  /** 前 page が返した opaque cursor です。 */
  cursor?: string
  /** Snooze expiry を評価する時刻です。 */
  now?: Date
  /** 現在の権限で notification を表示できるか判定します。 */
  isVisible?: NotificationVisibilityFilter
}

/** Notification timeline の1 pageです。 */
export type NotificationPage = {
  /** 現在の権限で表示できる notification です。 */
  notifications: NotificationItem[]
  /** 次 page がある場合の opaque cursor です。 */
  nextCursor?: string
}

/** Notification state mutation の入力です。 */
export type UpdateNotificationInput = {
  /** Canonical Workspace ID です。 */
  workspaceId: string
  /** 認証済み Workspace member key です。 */
  memberKey: string
  /** API が受け取った opaque notification ID です。 */
  notificationId: string
  /** 適用する state action です。 */
  action: NotificationAction
  /** Snooze action の終了日時です。 */
  snoozedUntil?: string
  /** Mutation timestamp です。 */
  now?: Date
  /** 現在の権限で notification を変更できるか判定します。 */
  isVisible?: NotificationVisibilityFilter
}

/** Mark-all-read の入力です。 */
export type MarkAllNotificationsReadInput = {
  /** Canonical Workspace ID です。 */
  workspaceId: string
  /** 認証済み Workspace member key です。 */
  memberKey: string
  /** Mutation timestamp です。 */
  now?: Date
  /** 現在の権限で notification を変更できるか判定します。 */
  isVisible?: NotificationVisibilityFilter
}

/** Notification の unread count 取得入力です。 */
export type CountUnreadNotificationsInput = {
  /** Canonical Workspace ID です。 */
  workspaceId: string
  /** 認証済み Workspace member key です。 */
  memberKey: string
  /** Snooze expiry を評価する時刻です。 */
  now?: Date
  /** 現在の権限で notification を表示できるか判定します。 */
  isVisible?: NotificationVisibilityFilter
}

/** Notification preference の recipient 入力です。 */
export type NotificationRecipientInput = {
  /** Canonical Workspace ID です。 */
  workspaceId: string
  /** 認証済み Workspace member key です。 */
  memberKey: string
}

/** Notification preference 更新入力です。 */
export type SaveNotificationPreferencesInput = NotificationRecipientInput & {
  /** 保存する preference です。 */
  preferences: UpdateNotificationPreferencesInput
  /** Mutation timestamp です。 */
  now?: Date
}

/** Notification の現在権限 filter です。 */
export type NotificationVisibilityFilter = (
  notification: NotificationItem,
) => boolean | Promise<boolean>

/** Notification delivery plan です。 */
export type NotificationDeliveryPlan = {
  /** 有効な channel 一覧です。 */
  channels: Array<keyof NotificationChannels>
  /** Email/push digest を配送可能になる時刻です。 */
  deliveryAfter: string
  /** Plan を作成した frequency です。 */
  frequency: NotificationFrequency
}

/** API handler が利用する notification store 契約です。 */
export type NotificationClient = {
  /** Recipient の notification timeline を page 取得します。 */
  list(input: ListNotificationsInput): Promise<NotificationPage>
  /** Recipient の現在表示可能な unread 件数を返します。 */
  countUnread(input: CountUnreadNotificationsInput): Promise<number>
  /** Notification の read/archive/snooze state を更新します。 */
  update(input: UpdateNotificationInput): Promise<NotificationItem>
  /** 現在表示可能な unread notification をすべて read にします。 */
  markAllRead(input: MarkAllNotificationsReadInput): Promise<number>
  /** Recipient の preference または default を返します。 */
  getPreferences(input: NotificationRecipientInput): Promise<NotificationPreferences>
  /** Recipient の preference を version 条件付きで置き換えます。 */
  savePreferences(input: SaveNotificationPreferencesInput): Promise<NotificationPreferences>
}

/** NotificationsTable 内で preference を識別する sort key です。 */
export const NOTIFICATION_PREFERENCES_KEY = '!PREFERENCES'

/** 未保存ユーザーへ返す notification preference です。 */
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = Object.freeze({
  version: 0,
  channels: Object.freeze({ inApp: true, email: false, push: false }),
  frequency: 'instant',
  quietHours: Object.freeze({
    enabled: false,
    start: '22:00',
    end: '07:00',
    timeZone: 'UTC',
  }),
})

const defaultPageLimit = 20
const maximumPageLimit = 50
const maximumQueryPages = 100
const notificationIdVersion = 1
const notificationCursorVersion = 1
const snoozeMaximumMilliseconds = 365 * 24 * 60 * 60 * 1_000
const snoozeWakePageLimit = 250
const snoozeWakeMaximumPages = 4
const snoozeWakeMaximumRows = snoozeWakePageLimit * snoozeWakeMaximumPages

/** Opaque notification ID の署名対象 payload です。 */
type NotificationIdentifier = {
  /** Payload schema version です。 */
  version: 1
  /** ID を利用できる recipient partition です。 */
  recipientKey: string
  /** Notification row の sort key です。 */
  notificationKey: string
}

/** Opaque notification cursor の署名対象 payload です。 */
type NotificationCursor = {
  /** Payload schema version です。 */
  version: 1
  /** Cursor を利用できる recipient partition です。 */
  recipientKey: string
  /** Cursor を利用できる state filter です。 */
  filter: NotificationFilter
  /** Cursor を利用できる event type filter です。 */
  eventType?: string
  /** DynamoDB Query の再開 key です。 */
  lastEvaluatedKey: Record<string, unknown>
}

/** DynamoDB-backed durable notification store です。 */
export class DynamoDbNotificationsClient implements NotificationClient {
  /** Notification と preference を保存する table 名です。 */
  private readonly tableName: string
  /** State 別 query に使う GSI 名です。 */
  private readonly statusIndexName: string
  /** DynamoDB の document client です。 */
  private readonly documentClient: DynamoDBDocumentClient
  /** Local table bootstrap に使う low-level client です。 */
  private readonly dynamoDbClient: DynamoDBClient
  /** Local endpoint で table を自動作成するかどうかです。 */
  private readonly bootstrapLocalTable: boolean
  /** 同一 process 内の local table 初期化処理です。 */
  private tableReady?: Promise<void>

  constructor(
    tableName = getConfiguredNotificationsTableName(),
    documentClient?: DynamoDBDocumentClient,
    dynamoDbClient?: DynamoDBClient,
    bootstrapLocalTable = Boolean(getConfiguredDynamoDbEndpoint()),
    statusIndexName = loadServerConfig().environment.NOTIFICATIONS_STATUS_INDEX_NAME?.trim() || 'RecipientStatusIndex',
  ) {
    const environment = loadServerConfig().environment
    const endpoint = getConfiguredDynamoDbEndpoint()
    this.tableName = requireText(tableName, 'Notifications table name')
    this.statusIndexName = requireText(statusIndexName, 'Notifications status index name')
    this.dynamoDbClient = dynamoDbClient ?? createDynamoDbSdkClient({
      region: environment.AWS_REGION ?? environment.AWS_DEFAULT_REGION ?? 'us-east-1',
      ...(endpoint
        ? {
            endpoint,
            credentials: {
              accessKeyId: environment.AWS_ACCESS_KEY_ID ?? 'test',
              secretAccessKey: environment.AWS_SECRET_ACCESS_KEY ?? 'test',
            },
          }
        : {}),
    })
    this.documentClient = documentClient ?? wrapDynamoDbDocumentClient(this.dynamoDbClient, {
      marshallOptions: { removeUndefinedValues: true },
    })
    this.bootstrapLocalTable = bootstrapLocalTable
  }

  /** Recipient の notification timeline を取得します。 */
  async list(input: ListNotificationsInput): Promise<NotificationPage> {
    await this.ensureTable()
    const recipientKey = createNotificationRecipientKey(input.workspaceId, input.memberKey)
    const filter = normalizeNotificationFilter(input.filter)
    const eventType = normalizeOptionalText(input.eventType)
    const limit = normalizeLimit(input.limit)
    const now = normalizeDate(input.now ?? new Date(), 'Notification list time')
    await this.wakeExpiredSnoozes(recipientKey, now)
    let exclusiveStartKey = input.cursor
      ? decodeNotificationCursor(input.cursor, recipientKey, filter, eventType)
      : undefined
    const notifications: NotificationItem[] = []
    let pages = 0

    while (notifications.length < limit && pages < maximumQueryPages) {
      pages += 1
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        ...(filter === 'all'
          ? {
              KeyConditionExpression: 'recipientKey = :recipientKey',
              ExpressionAttributeValues: { ':recipientKey': recipientKey },
              ConsistentRead: true,
            }
          : {
              IndexName: this.statusIndexName,
              KeyConditionExpression: 'recipientStatusKey = :recipientStatusKey',
              ExpressionAttributeValues: {
                ':recipientStatusKey': createRecipientStatusKey(recipientKey, filter),
              },
            }),
        Limit: Math.max(1, limit - notifications.length),
        ScanIndexForward: false,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))

      for (const row of response.Items ?? []) {
        const notification = toNotificationItem(row, recipientKey, now)
        if (!notification || !matchesNotificationFilter(notification, filter, eventType)) {
          continue
        }
        if (input.isVisible && !await input.isVisible(notification)) {
          continue
        }
        notifications.push(notification)
      }

      exclusiveStartKey = response.LastEvaluatedKey
      if (!exclusiveStartKey) {
        break
      }
    }

    return {
      notifications,
      ...(exclusiveStartKey
        ? { nextCursor: encodeNotificationCursor(recipientKey, filter, eventType, exclusiveStartKey) }
        : {}),
    }
  }

  /** Recipient の現在表示可能な unread 件数を返します。 */
  async countUnread(input: CountUnreadNotificationsInput) {
    await this.ensureTable()
    const recipientKey = createNotificationRecipientKey(input.workspaceId, input.memberKey)
    const now = normalizeDate(input.now ?? new Date(), 'Notification count time')
    await this.wakeExpiredSnoozes(recipientKey, now)
    let exclusiveStartKey: Record<string, unknown> | undefined
    let count = 0

    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: this.statusIndexName,
        KeyConditionExpression: 'recipientStatusKey = :recipientStatusKey',
        ExpressionAttributeValues: {
          ':recipientStatusKey': createRecipientStatusKey(recipientKey, 'unread'),
        },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const row of response.Items ?? []) {
        const notification = toNotificationItem(row, recipientKey, now)
        if (notification?.state !== 'unread') {
          continue
        }
        if (!input.isVisible || await input.isVisible(notification)) {
          count += 1
        }
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)

    return count
  }

  /** Notification state を version 条件付きで更新します。 */
  async update(input: UpdateNotificationInput) {
    await this.ensureTable()
    const recipientKey = createNotificationRecipientKey(input.workspaceId, input.memberKey)
    const now = normalizeDate(input.now ?? new Date(), 'Notification update time')
    return this.updateNotification(input, recipientKey, now)
  }

  /** Updates a notification state with a compare-and-set on the stored version. */
  private async updateNotification(
    input: UpdateNotificationInput,
    recipientKey: string,
    now: Date,
  ) {
    const identifier = decodeNotificationIdentifier(input.notificationId, recipientKey)
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        recipientKey,
        notificationKey: identifier.notificationKey,
      },
      ConsistentRead: true,
    }))
    const current = toNotificationItem(response.Item, recipientKey, now)

    if (!response.Item || !current || (input.isVisible && !await input.isVisible(current))) {
      throw new NotificationError(404, 'NotificationNotFound', 'Notification was not found.')
    }

    const currentRow = { ...response.Item }
    if (current.projectId) {
      currentRow.projectId = current.projectId
    } else if (current.teamId && current.issueId) {
      delete currentRow.projectId
    }
    const currentVersion = readPositiveInteger(response.Item.version)
    if (currentVersion === undefined) {
      throw new NotificationError(404, 'NotificationNotFound', 'Notification was not found.')
    }
    const nextRow = applyNotificationAction(currentRow, input, recipientKey, now, currentVersion)

    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: nextRow,
        ConditionExpression:
          'attribute_exists(recipientKey) AND attribute_exists(notificationKey) AND ' +
          '#version = :version',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: {
          ':version': currentVersion,
        },
      }))
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) {
        throw new NotificationError(
          409,
          'NotificationVersionConflict',
          'Notification changed before this action was saved.',
        )
      }
      throw error
    }

    const updated = toNotificationItem(nextRow, recipientKey, now)
    if (!updated) {
      throw new NotificationError(500, 'InvalidNotification', 'Notification state is invalid.')
    }
    if (input.isVisible && !await input.isVisible(updated)) {
      throw new NotificationError(404, 'NotificationNotFound', 'Notification was not found.')
    }
    return updated
  }

  /** 現在表示可能な unread notification をすべて read にします。 */
  async markAllRead(input: MarkAllNotificationsReadInput) {
    await this.ensureTable()
    const recipientKey = createNotificationRecipientKey(input.workspaceId, input.memberKey)
    const now = normalizeDate(input.now ?? new Date(), 'Notification mark-all-read time')
    await this.wakeExpiredSnoozes(recipientKey, now)
    let exclusiveStartKey: Record<string, unknown> | undefined
    const notificationIds: string[] = []

    do {
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: this.statusIndexName,
        KeyConditionExpression: 'recipientStatusKey = :recipientStatusKey',
        ExpressionAttributeValues: {
          ':recipientStatusKey': createRecipientStatusKey(recipientKey, 'unread'),
        },
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      for (const row of response.Items ?? []) {
        const notification = toNotificationItem(row, recipientKey, now)
        if (
          notification?.state === 'unread' &&
          (!input.isVisible || await input.isVisible(notification))
        ) {
          notificationIds.push(notification.id)
        }
      }
      exclusiveStartKey = response.LastEvaluatedKey
    } while (exclusiveStartKey)

    let updatedCount = 0
    for (const notificationId of notificationIds) {
      try {
        await this.updateNotification({
          ...input,
          notificationId,
          action: 'mark-read',
        }, recipientKey, now)
        updatedCount += 1
      } catch (error) {
        if (!(error instanceof NotificationError && error.code === 'NotificationVersionConflict')) {
          throw error
        }
      }
    }
    return updatedCount
  }

  /** Recipient の保存済み preference または default を返します。 */
  async getPreferences(input: NotificationRecipientInput) {
    await this.ensureTable()
    const recipientKey = createNotificationRecipientKey(input.workspaceId, input.memberKey)
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: { recipientKey, notificationKey: NOTIFICATION_PREFERENCES_KEY },
      ConsistentRead: true,
    }))
    return parseStoredNotificationPreferences(response.Item)
  }

  /** Recipient の preference を version 条件付きで保存します。 */
  async savePreferences(input: SaveNotificationPreferencesInput) {
    await this.ensureTable()
    const recipientKey = createNotificationRecipientKey(input.workspaceId, input.memberKey)
    const preferences = normalizeNotificationPreferencesInput(input.preferences)
    const now = normalizeDate(input.now ?? new Date(), 'Notification preference update time')
    // Slack keeps its strict read; an Email- or push-only save over a corrupt row starts a new period.
    const current = preferences.version > 0 &&
      (preferences.channels.slack || preferences.channels.email || preferences.channels.push || preferences.reminderDays === undefined ||
        preferences.categoryChannels === undefined || preferences.mutes === undefined)
      ? parseStoredNotificationPreferences((await this.documentClient.send(new GetCommand({
          TableName: this.tableName, Key: { recipientKey, notificationKey: NOTIFICATION_PREFERENCES_KEY }, ConsistentRead: true,
        }))).Item, preferences.channels.slack === true)
      : undefined
    let slackEnabledAt: string | undefined
    let emailEnabledAt: string | undefined
    let pushEnabledAt: string | undefined
    if (preferences.channels.slack) {
      slackEnabledAt = current?.channels.slack ? current.slackEnabledAt : now.toISOString()
    }
    if (preferences.channels.email) {
      // Rows saved before Email transport existed keep their last save time as the opt-in boundary.
      emailEnabledAt = current?.channels.email
        ? current.emailEnabledAt ?? current.updatedAt ?? now.toISOString()
        : now.toISOString()
    }
    if (preferences.channels.push) {
      // Rows saved before push transport existed keep their last save time as the opt-in boundary.
      pushEnabledAt = current?.channels.push
        ? current.pushEnabledAt ?? current.updatedAt ?? now.toISOString()
        : now.toISOString()
    }
    // A client that does not send the field keeps the saved overrides of the version it read.
    const inherited = current?.version === preferences.version ? current : undefined
    const reminderDays = preferences.reminderDays ?? inherited?.reminderDays
    const categoryChannels = preferences.categoryChannels ?? inherited?.categoryChannels
    const mutes = preferences.mutes ?? inherited?.mutes
    const {
      reminderDays: _requestedReminderDays,
      categoryChannels: _requestedCategoryChannels,
      mutes: _requestedMutes,
      ...preferenceFields
    } = preferences
    const next: NotificationPreferences = {
      ...preferenceFields,
      version: preferences.version + 1,
      updatedAt: now.toISOString(),
      ...(reminderDays && Object.keys(reminderDays).length > 0 ? { reminderDays } : {}),
      ...(categoryChannels && Object.keys(categoryChannels).length > 0 ? { categoryChannels } : {}),
      ...(hasNotificationMutes(mutes) ? { mutes } : {}),
      ...(slackEnabledAt ? { slackEnabledAt } : {}),
      ...(emailEnabledAt ? { emailEnabledAt } : {}),
      ...(pushEnabledAt ? { pushEnabledAt } : {}),
    }

    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          recipientKey,
          notificationKey: NOTIFICATION_PREFERENCES_KEY,
          itemType: 'preferences',
          ...next,
        },
        ...(preferences.version === 0
          ? {
              ConditionExpression:
                'attribute_not_exists(recipientKey) AND attribute_not_exists(notificationKey)',
            }
          : {
              ConditionExpression:
                'attribute_exists(recipientKey) AND attribute_exists(notificationKey) AND #version = :version',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':version': preferences.version },
            }),
      }))
    } catch (error) {
      if (isAwsNamedError(error, 'ConditionalCheckFailedException')) {
        const currentResponse = await this.documentClient.send(new GetCommand({
          TableName: this.tableName,
          Key: {
            recipientKey,
            notificationKey: NOTIFICATION_PREFERENCES_KEY,
          },
          ConsistentRead: true,
        }))
        const current = parseStoredNotificationPreferences(currentResponse.Item)
        if (
          current.version === preferences.version + 1 &&
          notificationPreferencesMatchUpdate(current, preferences)
        ) {
          return current
        }

        throw new NotificationError(
          409,
          'NotificationPreferencesConflict',
          'Notification preferences changed before this update was saved.',
        )
      }
      throw error
    }

    return next
  }

  private async wakeExpiredSnoozes(recipientKey: string, now: Date) {
    let exclusiveStartKey: Record<string, unknown> | undefined
    let pagesRead = 0
    let rowsRead = 0
    const visitedCursors = new Set<string>()

    do {
      const remainingRows = snoozeWakeMaximumRows - rowsRead
      if (remainingRows <= 0 || pagesRead >= snoozeWakeMaximumPages) {
        break
      }
      const response = await this.documentClient.send(new QueryCommand({
        TableName: this.tableName,
        IndexName: this.statusIndexName,
        KeyConditionExpression: 'recipientStatusKey = :recipientStatusKey',
        ExpressionAttributeValues: {
          ':recipientStatusKey': createRecipientStatusKey(recipientKey, 'snoozed'),
        },
        Limit: Math.min(snoozeWakePageLimit, remainingRows),
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }))
      pagesRead += 1
      const rows = (response.Items ?? []).slice(0, remainingRows)
      rowsRead += rows.length
      for (const row of rows) {
        const notification = toNotificationItem(row, recipientKey, now)
        const currentVersion = readPositiveInteger(row.version)
        const snoozedUntil = readTimestamp(row.snoozedUntil)
        if (
          !notification ||
          currentVersion === undefined ||
          !snoozedUntil ||
          Date.parse(snoozedUntil) > now.getTime()
        ) {
          continue
        }
        const next = { ...row }
        delete next.snoozedUntil
        const state: NotificationState = readTimestamp(next.readAt) ? 'read' : 'unread'
        next.inboxState = state
        next.recipientStatusKey = createRecipientStatusKey(recipientKey, state)
        next.version = incrementNotificationVersion(currentVersion)
        next.updatedAt = now.toISOString()
        try {
          await this.documentClient.send(new PutCommand({
            TableName: this.tableName,
            Item: next,
            ConditionExpression: '#version = :version',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':version': currentVersion },
          }))
        } catch (error) {
          if (!isAwsNamedError(error, 'ConditionalCheckFailedException')) {
            throw error
          }
        }
      }
      exclusiveStartKey = response.LastEvaluatedKey
      if (exclusiveStartKey !== undefined) {
        const cursor = createQueryCursorFingerprint(exclusiveStartKey)
        if (visitedCursors.has(cursor)) {
          throw new NotificationError(
            503,
            'NotificationSnoozeWakeCursorStalled',
            'Expired notification snoozes could not advance to the next page.',
          )
        }
        visitedCursors.add(cursor)
        if (pagesRead >= snoozeWakeMaximumPages || rowsRead >= snoozeWakeMaximumRows) {
          throw new NotificationError(
            503,
            'NotificationSnoozeWakeLimitExceeded',
            'Expired notification snoozes exceed the supported maintenance window.',
          )
        }
      }
    } while (exclusiveStartKey)
  }

  private async ensureTable() {
    if (!this.bootstrapLocalTable) {
      return
    }
    this.tableReady ??= this.ensureLocalTable()
    await this.tableReady
  }

  private async ensureLocalTable() {
    try {
      await this.dynamoDbClient.send(new DescribeTableCommand({ TableName: this.tableName }))
      return
    } catch (error) {
      if (!isAwsNamedError(error, 'ResourceNotFoundException')) {
        throw error
      }
    }

    try {
      await this.dynamoDbClient.send(new CreateTableCommand({
        TableName: this.tableName,
        AttributeDefinitions: [
          { AttributeName: 'recipientKey', AttributeType: 'S' },
          { AttributeName: 'notificationKey', AttributeType: 'S' },
          { AttributeName: 'recipientStatusKey', AttributeType: 'S' },
          { AttributeName: 'slackQueueShard', AttributeType: 'S' },
          { AttributeName: 'slackNextAttemptAt', AttributeType: 'S' },
          { AttributeName: 'emailQueueShard', AttributeType: 'S' },
          { AttributeName: 'emailNextAttemptAt', AttributeType: 'S' },
          { AttributeName: 'pushQueueShard', AttributeType: 'S' },
          { AttributeName: 'pushNextAttemptAt', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'recipientKey', KeyType: 'HASH' },
          { AttributeName: 'notificationKey', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [{
          IndexName: this.statusIndexName,
          KeySchema: [
            { AttributeName: 'recipientStatusKey', KeyType: 'HASH' },
            { AttributeName: 'notificationKey', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        }, {
          IndexName: 'SlackDeliveryIndex',
          KeySchema: [
            { AttributeName: 'slackQueueShard', KeyType: 'HASH' },
            { AttributeName: 'slackNextAttemptAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        }, {
          IndexName: 'EmailDeliveryIndex',
          KeySchema: [
            { AttributeName: 'emailQueueShard', KeyType: 'HASH' },
            { AttributeName: 'emailNextAttemptAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        }, {
          IndexName: 'PushDeliveryIndex',
          KeySchema: [
            { AttributeName: 'pushQueueShard', KeyType: 'HASH' },
            { AttributeName: 'pushNextAttemptAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'KEYS_ONLY' },
        }],
        BillingMode: 'PAY_PER_REQUEST',
      }))
    } catch (error) {
      if (!isAwsNamedError(error, 'ResourceInUseException')) {
        throw error
      }
    }

    await waitUntilTableExists(
      { client: this.dynamoDbClient, maxWaitTime: 30 },
      { TableName: this.tableName },
    )
  }
}

/** Process environment から Notifications table 名を解決します。 */
export function getConfiguredNotificationsTableName(
  environment: Readonly<Record<string, string | undefined>> = loadServerConfig().environment,
) {
  return environment.NOTIFICATIONS_TABLE_NAME?.trim() ||
    'mukuroji-notifications-local'
}

/** Reasons whose sole recipient must still be the current Work Item assignee. */
const currentAssigneeNotificationReasons = new Set([
  'assignee', 'assignment', 'baseline-slip', 'due', 'due-date-change', 'due-soon', 'overdue', 'schedule-change',
  'stale', 'status-change', ...AGENT_RUN_NOTIFICATION_REASONS,
])

/**
 * Identifies notifications that depend solely on current Work Item assignment.
 * @param notification - Recipient-specific reasons shared by Inbox and external delivery.
 * @returns Whether current assignment must still match the recipient.
 */
export function requiresCurrentWorkItemAssignee(notification: Pick<NotificationItem, 'reasons'>): boolean {
  return notification.reasons.length > 0 && notification.reasons.every(
    (reason) => currentAssigneeNotificationReasons.has(reason),
  )
}

/**
 * Identifies notifications that only tell a member they joined a Work Item as a contributor.
 *
 * Such a notification stops being shown or delivered once the member no longer holds a
 * contributor share of the Work Item, just as owner-only notifications follow the current owner.
 *
 * @param notification - Recipient-specific reasons shared by Inbox and external delivery.
 * @returns Whether the recipient must still be a current contributor.
 */
export function requiresCurrentWorkItemContributor(notification: Pick<NotificationItem, 'reasons'>): boolean {
  return notification.reasons.length > 0 && notification.reasons.every((reason) => reason === 'contributor')
}

/** Workspace/member を Notifications table の recipient partition key に変換します。 */
export function createNotificationRecipientKey(workspaceId: string, memberKey: string) {
  return `${requireText(workspaceId, 'Notification workspace ID')}#${normalizeMemberKey(memberKey)}`
}

/**
 * Parses stored preferences, falling back to defaults for an invalid row unless strict reads are requested.
 * Invalid stored reminder days always fail, even when the read is not strict.
 * @param value - Stored row; an absent row uses the default preferences.
 * @param strict - Rejects corrupt existing rows so external delivery can retry and alert.
 * @returns Validated notification preferences.
 * @throws Error for a corrupt row in strict mode, for invalid stored reminder days, or for a
 *   corrupt row that holds routing settings.
 */
export function parseStoredNotificationPreferences(
  value: Record<string, unknown> | undefined,
  strict = false,
): NotificationPreferences {
  if (!value) return cloneDefaultPreferences()
  // Reminder days are newer than the lenient legacy fallback below: a corrupt value is never
  // replaced with defaults, which a later inheriting save would otherwise write back.
  if (value.reminderDays !== undefined) {
    try {
      normalizePersonalReminderDays(value.reminderDays)
    } catch {
      throw new Error('Invalid stored notification preferences.')
    }
  }
  // Routing settings follow the same rule: a corrupt value must not be replaced by defaults,
  // which would deliver notifications the member muted.
  try {
    if (value.categoryChannels !== undefined) normalizeNotificationCategoryChannels(value.categoryChannels)
    if (value.mutes !== undefined) normalizeNotificationMutes(value.mutes)
  } catch {
    throw new Error('Invalid stored notification preferences.')
  }
  try {
    if (value.itemType !== 'preferences') {
      throw new Error('Invalid stored notification preferences.')
    }
    const normalized = normalizeNotificationPreferencesInput({
      version: value.version,
      channels: value.channels,
      frequency: value.frequency,
      quietHours: value.quietHours,
      reminderDays: value.reminderDays,
      categoryChannels: value.categoryChannels,
      mutes: value.mutes,
    })
    if (value.slackEnabledAt !== undefined && !readTimestamp(value.slackEnabledAt)) throw new Error('Invalid Slack activation time.')
    const slackEnabledAt = normalized.channels.slack
      ? readTimestamp(value.slackEnabledAt)
      : undefined
    if (normalized.channels.slack && !slackEnabledAt) throw new Error('Missing Slack activation time.')
    if (value.emailEnabledAt !== undefined && !readTimestamp(value.emailEnabledAt)) throw new Error('Invalid Email activation time.')
    // Email existed as a preference before its transport, so older rows may lack an activation time.
    const emailEnabledAt = normalized.channels.email ? readTimestamp(value.emailEnabledAt) : undefined
    if (value.pushEnabledAt !== undefined && !readTimestamp(value.pushEnabledAt)) throw new Error('Invalid push activation time.')
    // Push also existed as a preference before its transport.
    const pushEnabledAt = normalized.channels.push ? readTimestamp(value.pushEnabledAt) : undefined
    return {
      ...normalized,
      ...(slackEnabledAt ? { slackEnabledAt } : {}),
      ...(emailEnabledAt ? { emailEnabledAt } : {}),
      ...(pushEnabledAt ? { pushEnabledAt } : {}),
      ...(readTimestamp(value.updatedAt) ? { updatedAt: readTimestamp(value.updatedAt) } : {}),
    }
  } catch {
    // A row that holds routing settings never falls back to defaults, which would drop its mutes.
    if (strict || value.categoryChannels !== undefined || value.mutes !== undefined) {
      throw new Error('Invalid stored notification preferences.')
    }
    return cloneDefaultPreferences()
  }
}

/**
 * Binds Slack delivery to the server-recorded opt-in period, including delayed audit projection.
 * @param preferences - Current stored preferences and activation boundary.
 * @param occurredAt - Original notification event time, not its projection or retry time.
 * @returns Whether the event occurred during the current Slack opt-in period.
 */
export function isSlackNotificationEligible(preferences: NotificationPreferences, occurredAt: string): boolean {
  const enabledAt = Date.parse(preferences.slackEnabledAt ?? '')
  return preferences.channels.slack === true && Number.isFinite(enabledAt) && Date.parse(occurredAt) >= enabledAt
}

/**
 * Binds Email delivery to the server-recorded opt-in period, including delayed audit projection.
 * Preferences saved before Email transport existed have no activation time, so their last save
 * time is the boundary: the member chose Email then, and older events are never sent.
 * @param preferences - Current stored preferences and activation boundary.
 * @param occurredAt - Original notification event time, not its projection or retry time.
 * @returns Whether the event occurred during the current Email opt-in period.
 */
export function isEmailNotificationEligible(preferences: NotificationPreferences, occurredAt: string): boolean {
  const enabledAt = Date.parse(preferences.emailEnabledAt ?? preferences.updatedAt ?? '')
  return preferences.channels.email && Number.isFinite(enabledAt) && Date.parse(occurredAt) >= enabledAt
}

/**
 * Binds push delivery to the server-recorded opt-in period, with the same rule as Email: rows
 * saved before push transport existed use their last save time as the boundary.
 * @param preferences - Current stored preferences and activation boundary.
 * @param occurredAt - Original notification event time, not its projection or retry time.
 * @returns Whether the event occurred during the current push opt-in period.
 */
export function isPushNotificationEligible(preferences: NotificationPreferences, occurredAt: string): boolean {
  const enabledAt = Date.parse(preferences.pushEnabledAt ?? preferences.updatedAt ?? '')
  return preferences.channels.push && Number.isFinite(enabledAt) && Date.parse(occurredAt) >= enabledAt
}

/**
 * Applies the member's category channels and mutes to one notification and channel. The
 * channel switch itself is part of the decision, so a category never turns a channel on.
 * @param preferences - Current stored preferences.
 * @param notification - Event type, recipient reasons, Project, and Team of the notification.
 * @param channel - Channel about to receive the notification.
 * @returns Whether that channel should receive the notification.
 */
export function isNotificationRoutedToChannel(
  preferences: NotificationPreferences,
  notification: NotificationRoutingSubject,
  channel: keyof NotificationChannels,
): boolean {
  return resolveNotificationRouting(preferences, notification).channels[channel]
}

/** Frequency と quiet hours から channel delivery plan を作成します。 */
export function createNotificationDeliveryPlan(
  preferences: NotificationPreferences,
  occurredAt: string,
): NotificationDeliveryPlan {
  const normalized = normalizeNotificationPreferencesInput(preferences)
  const occurredTime = Date.parse(requireText(occurredAt, 'Notification occurredAt'))
  if (!Number.isFinite(occurredTime)) {
    throw new TypeError('Notification occurredAt must be an ISO 8601 timestamp.')
  }
  const channels = (['inApp', 'email', 'push', 'slack'] as const).filter(
    (channel) => normalized.channels[channel],
  )
  const frequencyDelay = normalized.frequency === 'hourly'
    ? 60 * 60 * 1_000
    : normalized.frequency === 'daily'
      ? 24 * 60 * 60 * 1_000
      : normalized.frequency === 'weekly'
        ? 7 * 24 * 60 * 60 * 1_000
        : 0
  let deliveryTime = new Date(occurredTime + frequencyDelay)

  if (normalized.quietHours.enabled) {
    for (let minute = 0; minute <= 48 * 60; minute += 1) {
      if (!isInsideQuietHours(deliveryTime, normalized.quietHours)) {
        break
      }
      deliveryTime = new Date(deliveryTime.getTime() + 60 * 1_000)
    }
  }

  return {
    channels,
    deliveryAfter: deliveryTime.toISOString(),
    frequency: normalized.frequency,
  }
}

function applyNotificationAction(
  row: Record<string, unknown>,
  input: UpdateNotificationInput,
  recipientKey: string,
  now: Date,
  currentVersion: number,
) {
  const next = { ...row }
  const timestamp = now.toISOString()
  const action = normalizeNotificationAction(input.action)

  if (action === 'mark-read') {
    next.readAt = timestamp
  } else if (action === 'mark-unread') {
    delete next.readAt
  } else if (action === 'archive') {
    next.archivedAt = timestamp
    delete next.snoozedUntil
  } else if (action === 'restore') {
    delete next.archivedAt
    delete next.snoozedUntil
  } else {
    const snoozedUntil = readNotificationInputTimestamp(input.snoozedUntil)
    if (!snoozedUntil) {
      throw new NotificationError(400, 'InvalidNotificationSnooze', 'A valid snooze time is required.')
    }
    const snoozeTime = Date.parse(snoozedUntil)
    if (snoozeTime <= now.getTime() || snoozeTime > now.getTime() + snoozeMaximumMilliseconds) {
      throw new NotificationError(
        400,
        'InvalidNotificationSnooze',
        'Snooze time must be in the next 365 days.',
      )
    }
    next.snoozedUntil = snoozedUntil
    delete next.archivedAt
  }

  const state = resolveNotificationState(next, now)
  next.itemType = 'notification'
  next.inboxState = state
  next.recipientStatusKey = createRecipientStatusKey(recipientKey, state)
  next.version = incrementNotificationVersion(currentVersion)
  next.updatedAt = timestamp
  return next
}

/**
 * Validates a stored notification for Inbox or external delivery.
 * @param value - Untrusted stored row.
 * @param recipientKey - Expected recipient partition.
 * @param now - State evaluation time.
 * @param includeExternalOnly - Includes notifications whose Inbox channel is disabled.
 * @returns Validated notification, or undefined for non-notification rows.
 */
export function toNotificationItem(
  value: Record<string, unknown> | undefined,
  recipientKey: string,
  now: Date,
  includeExternalOnly = false,
): NotificationItem | undefined {
  if (!value) {
    return undefined
  }
  if (value.recipientKey !== recipientKey) {
    throw invalidNotificationData()
  }
  if (value.itemType === 'preferences') {
    if (value.notificationKey === NOTIFICATION_PREFERENCES_KEY) {
      return undefined
    }
    throw invalidNotificationData()
  }
  // The recipient's Email suppression row shares the partition but is never a notification.
  if (value.itemType === EMAIL_SUPPRESSION_ITEM_TYPE) {
    if (value.notificationKey === EMAIL_SUPPRESSION_KEY) return undefined
    throw invalidNotificationData()
  }
  const recipientStatusKey = readText(value.recipientStatusKey)
  if (
    value.itemType !== 'notification' ||
    !recipientStatusKey ||
    value.recipientStatusKey !== recipientStatusKey ||
    readPositiveInteger(value.version) === undefined
  ) {
    throw invalidNotificationData()
  }
  if (
    isInvalidStoredTimestamp(value.archivedAt) ||
    isInvalidStoredTimestamp(value.readAt) ||
    isInvalidStoredTimestamp(value.snoozedUntil) ||
    isInvalidStoredTimestamp(value.planningNextDueAt) ||
    isInvalidStoredTimestamp(value.updatedAt) ||
    isInvalidStoredScopeText(value.entityId) ||
    isInvalidStoredScopeText(value.teamId) ||
    isInvalidStoredScopeText(value.projectId) ||
    isInvalidStoredScopeText(value.issueId) ||
    isInvalidStoredScopeText(value.triageEntryId) ||
    isInvalidStoredScopeText(value.planningTargetId) ||
    isInvalidStoredScopeText(value.planningTargetRecordKey) ||
    isInvalidStoredScopeText(value.workloadMemberKey) ||
    isInvalidStoredReasons(value.reasons) ||
    (value.planningTargetType !== undefined &&
      readPlanningTargetType(value.planningTargetType) === undefined) ||
    (value.planningNotificationKind !== undefined &&
      readPlanningNotificationKind(value.planningNotificationKind) === undefined)
  ) {
    throw invalidNotificationData()
  }
  const teamId = readText(value.teamId)
  const issueId = readText(value.issueId)
  const triageEntryId = readText(value.triageEntryId)
  if ((issueId || triageEntryId) && !teamId) {
    throw invalidNotificationData()
  }
  const state = resolveNotificationState(value, now)
  const snoozedUntil = readTimestamp(value.snoozedUntil)
  const isExpiredSnoozePendingWake =
    (state === 'read' || state === 'unread') &&
    snoozedUntil !== undefined &&
    Date.parse(snoozedUntil) <= now.getTime() &&
    recipientStatusKey === createRecipientStatusKey(recipientKey, 'snoozed')
  if (
    recipientStatusKey !== createRecipientStatusKey(recipientKey, state) &&
    !isExpiredSnoozePendingWake
  ) {
    throw invalidNotificationData()
  }
  const notificationKey = readText(value.notificationKey)
  const eventId = readText(value.eventId)
  const eventType = readText(value.eventType)
  const storedOccurredAt = readText(value.occurredAt)
  const occurredAt = readTimestamp(storedOccurredAt)
  if (
    !notificationKey ||
    value.notificationKey !== notificationKey ||
    !eventId ||
    value.eventId !== eventId ||
    !eventType ||
    value.eventType !== eventType ||
    !storedOccurredAt ||
    value.occurredAt !== storedOccurredAt ||
    !occurredAt ||
    occurredAt !== storedOccurredAt ||
    notificationKey !== `${storedOccurredAt}#${eventId}`
  ) {
    throw invalidNotificationData()
  }
  if (value.inAppVisible !== undefined && typeof value.inAppVisible !== 'boolean') {
    throw invalidNotificationData()
  }
  if (value.inAppVisible === false && !includeExternalOnly) {
    return undefined
  }
  const deepLink = readText(value.deepLink)
  const message = parseNotificationMessage(value.message)
  return {
    id: encodeNotificationIdentifier(recipientKey, notificationKey),
    eventId,
    eventType,
    ...(readText(value.entityId) ? { entityId: readText(value.entityId) } : {}),
    reasons: readStringArray(value.reasons),
    ...(readText(value.actorLabel) ?? readText(value.actorMemberKey) ?? readText(value.actorUserId)
      ? { actorLabel: readText(value.actorLabel) ?? readText(value.actorMemberKey) ?? readText(value.actorUserId) }
      : {}),
    ...(readText(value.title) ? { title: readText(value.title) } : {}),
    ...(isCanonicalWorkItemKey(value.workItemKey) ? { workItemKey: value.workItemKey } : {}),
    ...(readText(value.summary) ? { summary: readText(value.summary) } : {}),
    ...(message ? { message } : {}),
    ...(deepLink?.startsWith('/') && !deepLink.startsWith('//') ? { deepLink } : {}),
    ...(readText(value.teamId) ? { teamId: readText(value.teamId) } : {}),
    ...(readText(value.projectId) ? { projectId: readText(value.projectId) } : {}),
    ...(readText(value.issueId) ? { issueId: readText(value.issueId) } : {}),
    ...(readText(value.triageEntryId)
      ? { triageEntryId: readText(value.triageEntryId) }
      : {}),
    ...(readText(value.commentId) ? { commentId: readText(value.commentId) } : {}),
    ...(readText(value.rootCommentId) ? { rootCommentId: readText(value.rootCommentId) } : {}),
    ...(readPlanningTargetType(value.planningTargetType)
      ? { planningTargetType: readPlanningTargetType(value.planningTargetType) }
      : {}),
    ...(readText(value.planningTargetId)
      ? { planningTargetId: readText(value.planningTargetId) }
      : {}),
    ...(readText(value.planningTargetRecordKey)
      ? { planningTargetRecordKey: readText(value.planningTargetRecordKey) }
      : {}),
    ...(readText(value.workloadMemberKey)
      ? { workloadMemberKey: readText(value.workloadMemberKey) }
      : {}),
    ...(readTimestamp(value.planningNextDueAt)
      ? { planningNextDueAt: readTimestamp(value.planningNextDueAt) }
      : {}),
    ...(readPlanningNotificationKind(value.planningNotificationKind)
      ? { planningNotificationKind: readPlanningNotificationKind(value.planningNotificationKind) }
      : {}),
    occurredAt,
    state,
    ...(readTimestamp(value.readAt) ? { readAt: readTimestamp(value.readAt) } : {}),
    ...(readTimestamp(value.archivedAt) ? { archivedAt: readTimestamp(value.archivedAt) } : {}),
    ...(snoozedUntil ? { snoozedUntil } : {}),
  }
}

/** Creates the stable error for malformed persisted notification data. */
function invalidNotificationData() {
  return new NotificationError(503, 'InvalidNotificationData', 'Stored notification data is invalid.')
}

/** Returns the next notification version while rejecting unsafe integer overflow. */
function incrementNotificationVersion(currentVersion: number) {
  if (currentVersion >= Number.MAX_SAFE_INTEGER) {
    throw invalidNotificationData()
  }
  return currentVersion + 1
}

/** Returns whether a persisted optional notification timestamp is present but invalid. */
function isInvalidStoredTimestamp(value: unknown) {
  const normalized = readTimestamp(value)
  return value !== undefined && (
    typeof value !== 'string' ||
    value !== value.trim() ||
    normalized === undefined ||
    normalized !== value
  )
}

function matchesNotificationFilter(
  notification: NotificationItem,
  filter: NotificationFilter,
  eventType: string | undefined,
) {
  if (filter === 'all' && (notification.state === 'archived' || notification.state === 'snoozed')) {
    return false
  }
  return (filter === 'all' || notification.state === filter) &&
    (!eventType || notification.eventType === eventType)
}

function resolveNotificationState(row: Record<string, unknown>, now: Date): NotificationState {
  if (readTimestamp(row.archivedAt)) {
    return 'archived'
  }
  const snoozedUntil = readTimestamp(row.snoozedUntil)
  if (snoozedUntil && Date.parse(snoozedUntil) > now.getTime()) {
    return 'snoozed'
  }
  return readTimestamp(row.readAt) ? 'read' : 'unread'
}

/** Untrusted preference fields from API or persistence inputs. */
type NotificationPreferenceFields = {
  /** Optimistic revision. */
  version: unknown
  /** The member's own reminder day overrides; absent when not supplied. */
  reminderDays?: unknown
  /** Channels turned off per category; absent when not supplied. */
  categoryChannels?: unknown
  /** Muted Projects and Teams; absent when not supplied. */
  mutes?: unknown
  /** Channel values. */
  channels: unknown
  /** Delivery frequency. */
  frequency: unknown
  /** Quiet-hour values. */
  quietHours: unknown
}

/** Validates preference values at both API and persistence boundaries. */
function normalizeNotificationPreferencesInput(
  value: NotificationPreferenceFields,
): UpdateNotificationPreferencesInput {
  const version = readNonNegativeInteger(value.version)
  if (version === undefined) {
    throw new NotificationError(400, 'InvalidNotificationPreferences', 'Preference version is invalid.')
  }
  const channels = value.channels
  if (
    !isRecord(channels) ||
    typeof channels.inApp !== 'boolean' ||
    typeof channels.email !== 'boolean' ||
    typeof channels.push !== 'boolean' ||
    (channels.slack !== undefined && typeof channels.slack !== 'boolean')
  ) {
    throw new NotificationError(400, 'InvalidNotificationPreferences', 'Notification channels are invalid.')
  }
  if (value.frequency !== 'instant' && value.frequency !== 'hourly' && value.frequency !== 'daily' && value.frequency !== 'weekly') {
    throw new NotificationError(400, 'InvalidNotificationPreferences', 'Notification frequency is invalid.')
  }
  const quietHours = value.quietHours
  if (
    !isRecord(quietHours) ||
    typeof quietHours.enabled !== 'boolean' ||
    typeof quietHours.start !== 'string' || typeof quietHours.end !== 'string' || typeof quietHours.timeZone !== 'string' ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(quietHours.start) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(quietHours.end) ||
    !isValidTimeZone(quietHours.timeZone)
  ) {
    throw new NotificationError(400, 'InvalidNotificationPreferences', 'Quiet hours are invalid.')
  }
  return {
    version,
    channels: { inApp: channels.inApp, email: channels.email, push: channels.push,
      ...(typeof channels.slack === 'boolean' ? { slack: channels.slack } : {}) },
    frequency: value.frequency,
    quietHours: { enabled: quietHours.enabled, start: quietHours.start, end: quietHours.end, timeZone: quietHours.timeZone },
    ...(value.reminderDays === undefined
      ? {}
      : { reminderDays: normalizePersonalReminderDays(value.reminderDays) }),
    ...(value.categoryChannels === undefined
      ? {}
      : { categoryChannels: normalizeNotificationCategoryChannels(value.categoryChannels) }),
    ...(value.mutes === undefined ? {} : { mutes: normalizeNotificationMutes(value.mutes) }),
  }
}

function notificationPreferencesMatchUpdate(
  current: NotificationPreferences,
  expected: UpdateNotificationPreferencesInput,
) {
  return current.channels.inApp === expected.channels.inApp &&
    current.channels.email === expected.channels.email &&
    current.channels.push === expected.channels.push &&
    Boolean(current.channels.slack) === Boolean(expected.channels.slack) &&
    current.frequency === expected.frequency &&
    current.quietHours.enabled === expected.quietHours.enabled &&
    current.quietHours.start === expected.quietHours.start &&
    current.quietHours.end === expected.quietHours.end &&
    current.quietHours.timeZone === expected.quietHours.timeZone &&
    (expected.reminderDays === undefined || reminderDaysEqual(current.reminderDays, expected.reminderDays)) &&
    (expected.categoryChannels === undefined || categoryChannelsEqual(current.categoryChannels, expected.categoryChannels)) &&
    (expected.mutes === undefined || notificationMutesEqual(current.mutes, expected.mutes))
}

function isInsideQuietHours(date: Date, quietHours: NotificationQuietHours) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: quietHours.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const hour = Number(parts.find((part) => part.type === 'hour')?.value)
  const minute = Number(parts.find((part) => part.type === 'minute')?.value)
  const current = hour * 60 + minute
  const start = toMinuteOfDay(quietHours.start)
  const end = toMinuteOfDay(quietHours.end)
  if (start === end) {
    return false
  }
  return start < end ? current >= start && current < end : current >= start || current < end
}

function toMinuteOfDay(value: string) {
  const [hour, minute] = value.split(':').map(Number)
  return hour * 60 + minute
}

function isValidTimeZone(value: unknown) {
  if (!readText(value)) {
    return false
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: String(value) }).format()
    return true
  } catch {
    return false
  }
}

function normalizeNotificationFilter(value: NotificationFilter | undefined): NotificationFilter {
  if (value === undefined) {
    return 'all'
  }
  if (!['all', 'unread', 'read', 'archived', 'snoozed'].includes(value)) {
    throw new NotificationError(400, 'InvalidNotificationFilter', 'Notification filter is invalid.')
  }
  return value
}

function normalizeNotificationAction(value: NotificationAction) {
  if (!['mark-read', 'mark-unread', 'archive', 'restore', 'snooze'].includes(value)) {
    throw new NotificationError(400, 'InvalidNotificationAction', 'Notification action is invalid.')
  }
  return value
}

function normalizeLimit(value: number | undefined) {
  const limit = value ?? defaultPageLimit
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > maximumPageLimit) {
    throw new NotificationError(
      400,
      'InvalidNotificationLimit',
      `Notification limit must be between 1 and ${maximumPageLimit}.`,
    )
  }
  return limit
}

function encodeNotificationIdentifier(recipientKey: string, notificationKey: string) {
  return encodeOpaque({
    version: notificationIdVersion,
    recipientKey,
    notificationKey,
  } satisfies NotificationIdentifier)
}

function decodeNotificationIdentifier(value: string, recipientKey: string) {
  try {
    const decoded = decodeOpaque(value) as Partial<NotificationIdentifier>
    if (
      decoded.version !== notificationIdVersion ||
      decoded.recipientKey !== recipientKey ||
      !readText(decoded.notificationKey)
    ) {
      throw new Error('Invalid notification identifier')
    }
    return decoded as NotificationIdentifier
  } catch {
    throw new NotificationError(400, 'InvalidNotificationId', 'Notification ID is invalid.')
  }
}

function encodeNotificationCursor(
  recipientKey: string,
  filter: NotificationFilter,
  eventType: string | undefined,
  lastEvaluatedKey: Record<string, unknown>,
) {
  return encodeOpaque({
    version: notificationCursorVersion,
    recipientKey,
    filter,
    ...(eventType ? { eventType } : {}),
    lastEvaluatedKey,
  } satisfies NotificationCursor)
}

function decodeNotificationCursor(
  value: string,
  recipientKey: string,
  filter: NotificationFilter,
  eventType: string | undefined,
) {
  try {
    const decoded = decodeOpaque(value) as Partial<NotificationCursor>
    if (
      decoded.version !== notificationCursorVersion ||
      decoded.recipientKey !== recipientKey ||
      decoded.filter !== filter ||
      decoded.eventType !== eventType ||
      !isRecord(decoded.lastEvaluatedKey)
    ) {
      throw new Error('Invalid notification cursor')
    }
    return decoded.lastEvaluatedKey
  } catch {
    throw new NotificationError(400, 'InvalidNotificationCursor', 'Notification cursor is invalid.')
  }
}

/**
 * Creates a deterministic identity for one DynamoDB continuation key.
 *
 * @param key - Last evaluated key returned by DynamoDB.
 * @returns Stable cursor identity independent of object property order.
 */
function createQueryCursorFingerprint(key: Record<string, unknown>): string {
  return JSON.stringify(
    Object.entries(key).sort(([left], [right]) => left.localeCompare(right)),
  )
}

function encodeOpaque(value: unknown) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeOpaque(value: string) {
  return JSON.parse(Buffer.from(requireText(value, 'Opaque value'), 'base64url').toString('utf8')) as unknown
}

function createRecipientStatusKey(recipientKey: string, state: NotificationState) {
  return `${recipientKey}#${state}`
}

function normalizeMemberKey(value: string) {
  return requireText(value, 'Notification member key').toLowerCase()
}

function normalizeDate(value: Date, label: string) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(`${label} must be a valid date.`)
  }
  return new Date(value.getTime())
}

function cloneDefaultPreferences(): NotificationPreferences {
  return {
    version: DEFAULT_NOTIFICATION_PREFERENCES.version,
    channels: { ...DEFAULT_NOTIFICATION_PREFERENCES.channels },
    frequency: DEFAULT_NOTIFICATION_PREFERENCES.frequency,
    quietHours: { ...DEFAULT_NOTIFICATION_PREFERENCES.quietHours },
  }
}

function readStringArray(value: unknown) {
  return Array.isArray(value)
    ? [...new Set(value.map(readText).filter((item): item is string => Boolean(item)))].sort()
    : []
}

/** Reads a validated Planning health update target type. */
function readPlanningTargetType(value: unknown): 'project' | 'initiative' | 'team' | undefined {
  return value === 'project' || value === 'initiative' || value === 'team' ? value : undefined
}

/** Reads a validated Planning health update notification kind. */
function readPlanningNotificationKind(
  value: unknown,
): 'reminder' | 'overdue' | 'escalation' | undefined {
  return value === 'reminder' || value === 'overdue' || value === 'escalation'
    ? value
    : undefined
}

/**
 * Reads an ISO-compatible persisted timestamp while rejecting normalized date or time components.
 *
 * @param value - Persisted timestamp value to validate.
 * @returns The canonical UTC timestamp, or undefined for invalid values.
 */
function readTimestamp(value: unknown) {
  const text = readText(value)
  return text &&
    hasValidTimestampComponents(text) &&
    Number.isFinite(Date.parse(text))
    ? new Date(text).toISOString()
    : undefined
}

/**
 * Reads a client-provided ISO timestamp and normalizes it before persistence.
 *
 * @param value - Client-provided timestamp value to validate.
 * @returns The canonical UTC timestamp, or undefined for invalid values.
 */
function readNotificationInputTimestamp(value: unknown) {
  const text = readText(value)
  return text && Number.isFinite(Date.parse(text)) ? new Date(text).toISOString() : undefined
}

/**
 * Returns whether a timestamp has valid ISO calendar and clock components.
 *
 * @param value - Timestamp value to validate.
 */
function hasValidTimestampComponents(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.exec(value)
  if (!match) {
    return false
  }
  const parsed = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z`)
  return parsed.getUTCFullYear() === Number(match[1]) &&
    parsed.getUTCMonth() + 1 === Number(match[2]) &&
    parsed.getUTCDate() === Number(match[3]) &&
    Number(match[4]) <= 23 &&
    Number(match[5]) <= 59 &&
    Number(match[6] ?? 0) <= 59
}

function readPositiveInteger(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : undefined
}

/**
 * Returns whether an optional persisted authorization scope value is malformed.
 *
 * @param value - Persisted scope value to validate.
 */
function isInvalidStoredScopeText(value: unknown) {
  return value !== undefined && (
    typeof value !== 'string' ||
    !value.trim() ||
    value !== value.trim()
  )
}

/**
 * Returns whether an optional persisted notification reason list is malformed.
 *
 * @param value - Persisted reason list to validate.
 */
function isInvalidStoredReasons(value: unknown) {
  return value !== undefined && (
    !Array.isArray(value) ||
    value.some((reason) =>
      typeof reason !== 'string' ||
      !reason.trim() ||
      reason !== reason.trim()
    )
  )
}

function readNonNegativeInteger(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined
}

function readText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeOptionalText(value: unknown) {
  return readText(value)
}

function requireText(value: unknown, label: string) {
  const text = readText(value)
  if (!text) {
    throw new TypeError(`${label} is required.`)
  }
  return text
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isAwsNamedError(error: unknown, name: string) {
  return error instanceof Error && error.name === name
}
