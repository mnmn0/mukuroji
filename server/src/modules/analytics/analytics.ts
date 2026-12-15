import { createHash } from 'node:crypto'
import {
  BatchGetCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb'
import {
  ANALYTICS_SCHEMA_VERSION,
  DEFAULT_WORK_ITEM_TYPE_ID,
  analyticsEpochDayToDate,
  createSearchWorkItemTypeKey,
  deriveWorkItemRemainingEffortMinutes,
  isWorkItemEffortMinutes,
  isWorkspaceCalendarPeriodPreset,
  isWorkspaceWeekStartDay,
  readSearchWorkItemTypeKey,
  resolveAnalyticsGroupLabel,
  resolveWorkspaceCalendarPeriod,
  toWorkspaceLocalDate,
  type AnalyticsAggregation,
  type AnalyticsCustomFieldFilter,
  type AnalyticsDateRange,
  type AnalyticsEvidenceInput,
  type AnalyticsEvidenceItem,
  type AnalyticsEvidenceResponse,
  type AnalyticsExportLocale,
  type AnalyticsFilter,
  type AnalyticsForecast,
  type AnalyticsGroup,
  type AnalyticsGroupBy,
  type AnalyticsGroupLabelLookup,
  type AnalyticsMetricDefinition,
  type AnalyticsMetricKey,
  type AnalyticsQueryInput,
  type AnalyticsReport,
  type AnalyticsSchedule,
  type AnalyticsSeriesPoint,
  type AnalyticsSeriesSegment,
  type AnalyticsSnapshot,
  type AnalyticsSnapshotRecord,
  type AnalyticsTableRow,
  type AnalyticsVisualization,
  type AnalyticsWeighting,
  type AnalyticsWidget,
  type AnalyticsWidgetResult,
  type AnalyticsWorkItemReference,
  type CanonicalWorkItem,
  type CreateAnalyticsReportInput,
  type UpdateAnalyticsReportInput,
  type WorkspaceCalendarSettings,
  type WorkspaceWeekStartDay,
} from '@mukuroji/contracts'
import type { AuditFieldChange, AuditValue } from '../audit'
import {
  ANALYTICS_WORK_ITEM_HISTORY_RECORD_PREFIX,
  createAnalyticsWorkItemHistoryRecordKey,
  measureAnalyticsWorkItemHistoryRow,
  normalizeAnalyticsFieldPath,
  parseStoredAnalyticsWorkItemHistoryRow,
  type AnalyticsHistoryEvent,
  type AnalyticsWorkItemHistoryKey,
  type AnalyticsWorkItemHistoryRow,
} from './analytics-work-item-history'
import { analyticsPdfFont } from './analytics-pdf-font'
import {
  ANALYTICS_WORKFLOW_STATUSES_UNAVAILABLE_WARNING,
  createAnalyticsStatusSegments,
  groupAnalyticsStatusHours,
  sumAnalyticsStatusHours,
  type AnalyticsStatusSegment,
  type AnalyticsWorkflowStatusCatalog,
} from './analytics-status-time'
import {
  ANALYTICS_MILESTONE_HISTORY_UNAVAILABLE_WARNING,
  createAnalyticsMilestoneScopeKey,
  createAnalyticsMilestoneTrend,
  type AnalyticsMilestoneHistory,
} from './analytics-milestone-trend'
import {
  ANALYTICS_AGENT_USAGE_UNAVAILABLE_WARNING,
  analyticsQueryReadsCostScope,
  isAnalyticsAgentOutcomeMetric,
  isAnalyticsAgentTelemetryMetric,
  isAnalyticsAgentUsageMetric,
  type AnalyticsAgentOutcomeMetric,
  type AnalyticsAgentRunOutcome,
  type AnalyticsAgentUsage,
  type AnalyticsAgentUsageRun,
} from './analytics-agent-usage'
import {
  ANALYTICS_WORK_ITEM_COST_UNAVAILABLE_WARNING,
  isAnalyticsWorkItemCostMetric,
  type AnalyticsWorkItemCostMetric,
  type AnalyticsWorkItemCosts,
} from './analytics-work-item-cost'
import {
  ANALYTICS_EARNED_VALUE_UNAVAILABLE_WARNING,
  analyticsQueryReadsEarnedValue,
  createAnalyticsEarnedValueWidgetParts,
  isAnalyticsEarnedValueMetric,
  type AnalyticsEarnedValue,
} from './analytics-earned-value'
import {
  ANALYTICS_INVESTMENT_UNAVAILABLE_WARNING,
  createAnalyticsInvestmentWidgetParts,
  analyticsQueryReadsInvestment,
  isAnalyticsInvestmentMetric,
  type AnalyticsInvestment,
} from './analytics-investment'

const REPORT_RECORD_PREFIX = 'REPORT#'
const SNAPSHOT_RECORD_PREFIX = 'SNAPSHOT#'
const SNAPSHOT_ID_RECORD_PREFIX = 'SNAPSHOT_ID#'
const DELIVERY_RECORD_PREFIX = 'DELIVERY#'
/** Per-recipient delivery index rows (ADR 0064). */
const DELIVERY_RECIPIENT_RECORD_PREFIX = 'DELIVERY_RECIPIENT#'
/** Largest page of a recipient's delivery list. */
export const MAX_ANALYTICS_RECIPIENT_DELIVERY_PAGE = 50
const DEFAULT_EVIDENCE_LIMIT = 50
const MAX_EVIDENCE_LIMIT = 200
const MAX_EVIDENCE_CURSOR_LENGTH = 1_024
const DEFAULT_REPORT_LIST_LIMIT = 100
const MAX_REPORT_LIST_LIMIT = 200
const MAX_SNAPSHOT_LIST_LIMIT = 100
const MAX_STORAGE_CURSOR_LENGTH = 16_384
const MAX_DUE_CURSOR_BOUNDARY_LENGTH = 2_048
const REPORT_COUNT_RECORD_KEY = 'META#REPORT_COUNT'
const DEFAULT_SLA_TARGET_HOURS = 72
const MILLISECONDS_PER_HOUR = 60 * 60 * 1_000
const MILLISECONDS_PER_DAY = 24 * MILLISECONDS_PER_HOUR
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u
const ISO_INSTANT_PATTERN = /T.*(?:Z|[+-]\d{2}:\d{2})$/u
const LOCAL_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/u
const ROUTE_SAFE_REPORT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u
const localDateFormatterCache = new Map<string, Intl.DateTimeFormat>()
/** Day week buckets start on when a query does not say: Monday, as before week starts existed. */
const DEFAULT_ANALYTICS_WEEK_START_DAY: WorkspaceWeekStartDay = 1
const PDF_LINES_PER_PAGE = 36
const PDF_JAPANESE_FONT_NAME =
  `${createPdfFontSubsetTag(analyticsPdfFont.bytes)}+NotoSansJP-Thin`

/** 一つの Workspace に保存できる Analytics report の最大件数です。 */
export const MAX_ANALYTICS_REPORTS_PER_WORKSPACE = 1_000

/** Analytics query が対象にできる実効期間の最大日数です。 */
export const MAX_ANALYTICS_QUERY_PERIOD_DAYS = 366

/** 一つの Analytics query が生成できる calendar point の最大総数です。 */
export const MAX_ANALYTICS_GENERATED_POINTS = 10_000

/** Table widget の snapshot に含める evidence preview 行の最大件数です。 */
export const MAX_ANALYTICS_TABLE_PREVIEW_ROWS = 50

/** Live Analytics snapshot の UTF-8 JSON byte 上限です。 */
export const MAX_ANALYTICS_SNAPSHOT_SERIALIZED_BYTES = 256 * 1_024

/** DynamoDBへ保存する snapshot row の安全な UTF-8 JSON byte 上限です。 */
export const MAX_ANALYTICS_SNAPSHOT_RECORD_SERIALIZED_BYTES = 350 * 1_024

const ANALYTICS_EXPORT_MESSAGES = Object.freeze({
  en: Object.freeze({
    csvHeaders: Object.freeze([
      'Widget ID',
      'Metric key',
      'Metric',
      'Value',
      'Sample size',
      'Record type',
      'Dimension value',
      'Period from',
      'Period to',
      'Row ID',
      'Row label',
      'Team ID',
      'Work Item ID',
      'Project ID',
      'Occurred at',
      'Dimension key',
      'Team',
      'Project',
    ]),
    recordTypes: Object.freeze({
      total: 'Total',
      group: 'Group',
      series: 'Series',
      seriesSegment: 'Series segment',
      tableRow: 'Table row',
    }),
    metricLabels: Object.freeze({
      throughput: 'Throughput',
      'cycle-time': 'Cycle time',
      'lead-time': 'Lead time',
      wip: 'Work in progress',
      overdue: 'Overdue',
      'scope-change': 'Scope change',
      velocity: 'Velocity',
      sla: 'SLA attainment',
      'remaining-scope': 'Remaining scope',
      'cumulative-flow': 'Cumulative flow',
      'milestone-trend': 'Milestone trend',
      'agent-tokens': 'Agent tokens',
      'agent-cost': 'Agent estimated cost',
      'agent-run-failure-rate': 'Agent Run failure rate',
      'agent-rework-rate': 'Agent rework rate',
      'agent-intervention-rate': 'Agent intervention rate',
      'agent-autonomy-rate': 'Agent autonomous completion rate',
      'work-item-unit-cost': 'Work Item unit cost',
      'work-item-agent-cost': 'Work Item AI cost',
      'evm-spi': 'Schedule performance index (SPI)',
      'evm-cpi': 'Cost performance index (CPI)',
      'evm-eac': 'Estimate at completion (EAC)',
      'status-time': 'Time in status',
      'investment-person-months': 'Person-months by investment category',
      'investment-share': 'Share by investment category',
      'investment-cost': 'Cost by investment category',
    }),
    unitLabels: Object.freeze({
      count: 'items',
      hours: 'hours',
      'items-per-week': 'items/week',
      'hours-per-week': 'hours/week',
      percent: '%',
      tokens: 'tokens',
      usd: 'USD',
      money: '',
      index: '',
      'person-months': 'person-months',
    }),
    riskLabels: Object.freeze({
      unknown: 'Unknown',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
    }),
    asOf: 'As of',
    timeZone: 'Time zone',
    forecastP85: 'Forecast P85',
    risk: 'Risk',
    unavailable: 'N/A',
    unset: 'Unassigned',
    statusLabels: Object.freeze({
      backlog: 'Backlog',
      unstarted: 'Not started',
      started: 'In progress',
      completed: 'Completed',
      canceled: 'Canceled',
    }),
    priorityLabels: Object.freeze({
      high: 'High',
      medium: 'Medium',
      low: 'Low',
    }),
    investmentLabels: Object.freeze({
      'new-development': 'New development',
      enhancement: 'Enhancement',
      maintenance: 'Maintenance',
      operations: 'Operations',
      management: 'Management and other',
      unclassified: 'Unclassified',
      capex: 'Development (Capex)',
      opex: 'Operations (Opex)',
    }),
    defaultTitle: 'mukuroji analytics',
    period: 'Period',
    filters: 'Filters',
    noFilters: 'None',
    filterLabels: Object.freeze({
      teams: 'Teams',
      projects: 'Projects',
      assignees: 'Assignees',
      statuses: 'Status',
      workItemTypes: 'Work item types',
      customFields: 'Custom fields',
      workItems: 'Work items',
      includeArchived: 'Includes archived items',
    }),
    customFieldOperators: Object.freeze({
      equals: '=',
      'not-equals': '!=',
      contains: 'contains',
      'greater-than': '>',
      'greater-than-or-equal': '>=',
      'less-than': '<',
      'less-than-or-equal': '<=',
      'is-empty': 'is empty',
      'is-not-empty': 'is not empty',
    }),
    moreGroups: (count: number) => `... and ${count} more`,
    dayShift: (days: number) => `${days > 0 ? '+' : ''}${days} days`,
    workItemCount: (count: number) => `${count} items`,
  }),
  ja: Object.freeze({
    csvHeaders: Object.freeze([
      'ウィジェットID',
      '指標キー',
      '指標',
      '値',
      'サンプル数',
      'レコード種別',
      'ディメンション値',
      '期間開始',
      '期間終了',
      '行ID',
      '行ラベル',
      'チームID',
      '作業項目ID',
      'プロジェクトID',
      '発生日時',
      'ディメンションキー',
      'チーム',
      'プロジェクト',
    ]),
    recordTypes: Object.freeze({
      total: '合計',
      group: 'グループ',
      series: '時系列',
      seriesSegment: '時系列の内訳',
      tableRow: 'テーブル行',
    }),
    metricLabels: Object.freeze({
      throughput: 'スループット',
      'cycle-time': 'サイクルタイム',
      'lead-time': 'リードタイム',
      wip: '進行中',
      overdue: '期限超過',
      'scope-change': 'スコープ変更',
      velocity: 'ベロシティ',
      sla: 'SLA達成率',
      // The embedded Japanese PDF font subset has no glyphs for 残 / 累 / 積 / フ, so these
      // labels stay in Latin script to keep Japanese PDF exports renderable.
      'remaining-scope': 'Remaining scope',
      'cumulative-flow': 'Cumulative flow',
      'milestone-trend': 'Milestone trend',
      'agent-tokens': 'エージェントのトークン',
      'agent-cost': 'エージェントの推定費用',
      // The embedded Japanese PDF font subset lacks most glyphs of these labels, so they stay in Latin script.
      'agent-run-failure-rate': 'Agent Run failure rate',
      'agent-rework-rate': 'Agent rework rate',
      'agent-intervention-rate': 'Agent intervention rate',
      'agent-autonomy-rate': 'Agent autonomous completion rate',
      'work-item-unit-cost': 'Work Item unit cost',
      'work-item-agent-cost': 'Work Item AI cost',
      'evm-spi': 'スケジュール効率指数（SPI）',
      'evm-cpi': 'コスト効率指数（CPI）',
      'evm-eac': '完了時総見積（EAC）',
      'status-time': 'ステータス滞在時間',
      'investment-person-months': '投資区分ごとの人月',
      'investment-share': '投資区分ごとの割合',
      'investment-cost': '投資区分ごとの金額',
    }),
    unitLabels: Object.freeze({
      count: '件',
      hours: '時間',
      'items-per-week': '件/週',
      'hours-per-week': '時間/週',
      percent: '%',
      tokens: 'トークン',
      usd: 'USD',
      money: '',
      index: '',
      'person-months': '人月',
    }),
    riskLabels: Object.freeze({
      unknown: '不明',
      low: '低',
      medium: '中',
      high: '高',
    }),
    asOf: '基準日時',
    timeZone: 'タイムゾーン',
    forecastP85: '予測 P85',
    risk: 'リスク',
    unavailable: '利用不可',
    unset: '未設定',
    statusLabels: Object.freeze({
      backlog: 'バックログ',
      unstarted: '未着手',
      started: '進行中',
      completed: '完了',
      canceled: 'キャンセル',
    }),
    priorityLabels: Object.freeze({
      high: '高',
      medium: '中',
      low: '低',
    }),
    investmentLabels: Object.freeze({
      'new-development': '新規開発',
      enhancement: 'エンハンス開発',
      maintenance: '保守開発',
      operations: '運用',
      management: '管理業務・その他',
      unclassified: '区分なし',
      capex: '開発（Capex）',
      opex: '運用（Opex）',
    }),
    defaultTitle: 'mukuroji analytics',
    period: '期間',
    filters: '絞り込み',
    noFilters: 'なし',
    filterLabels: Object.freeze({
      teams: 'チーム',
      projects: 'プロジェクト',
      assignees: '担当者',
      statuses: '状態',
      workItemTypes: '種類',
      customFields: 'カスタム項目',
      workItems: '作業項目',
      includeArchived: 'アーカイブ済みを含む',
    }),
    customFieldOperators: Object.freeze({
      equals: '=',
      'not-equals': '!=',
      contains: 'を含む',
      'greater-than': '>',
      'greater-than-or-equal': '>=',
      'less-than': '<',
      'less-than-or-equal': '<=',
      'is-empty': 'が空',
      'is-not-empty': 'が空でない',
    }),
    moreGroups: (count: number) => `...ほか ${count} 件`,
    dayShift: (days: number) => `${days > 0 ? '+' : ''}${days} 日`,
    workItemCount: (count: number) => `${count} 件`,
  }),
})

/** Analytics schedule GSI を分散する固定 shard 数です。 */
export const ANALYTICS_SCHEDULE_SHARD_COUNT = 16

/** 一つの Analytics schedule に保存できる recipient 数の上限です。 */
export const ANALYTICS_SCHEDULE_RECIPIENT_LIMIT = 100

/** Analytics schedule の due report query に使う既定 GSI 名です。 */
export const ANALYTICS_SCHEDULE_DUE_INDEX_NAME = 'ScheduleDueIndex'

/**
 * Workspace/report を ScheduleDueIndex の安定した shard へ割り当てます。
 *
 * @param workspaceId - Workspace ID です。
 * @param reportId - Analytics report ID です。
 * @returns `schedule-00` から `schedule-15` の shard key です。
 */
export function createAnalyticsScheduleShard(
  workspaceId: string,
  reportId: string,
) {
  const digest = createHash('sha256')
    .update(
      `${readIdentifier(workspaceId, 'Workspace ID')}\0${
        readIdentifier(reportId, 'Analytics report ID')
      }`,
    )
    .digest()
  return `schedule-${
    String(digest[0]! % ANALYTICS_SCHEDULE_SHARD_COUNT).padStart(2, '0')
  }`
}

/**
 * DynamoDB String sort key と同じ UTF-8 byte order で文字列を比較します。
 *
 * @param left - 左辺の sort key です。
 * @param right - 右辺の sort key です。
 * @returns 左辺が先なら負、同一なら0、後なら正の値です。
 */
export function compareDynamoDbStringSortKeys(left: string, right: string) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

/** Analytics domain と persistence の stable error です。 */
export class AnalyticsError extends Error {
  /** API response に変換する HTTP status です。 */
  readonly status: number
  /** Client と worker が分岐する stable error code です。 */
  readonly code: string

  /**
   * Analytics error を作成します。
   *
   * @param status - HTTP status です。
   * @param code - Stable error code です。
   * @param message - 安全に公開できる message です。
   */
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'AnalyticsError'
    this.status = status
    this.code = code
  }
}

/** Analytics engine へ渡す認可済み data と query です。 */
export type AnalyticsEngineInput = {
  /** Current viewer の認可を通過した canonical Work Item だけを渡します。 */
  workItems: readonly CanonicalWorkItem[]
  /** `workItems` と同じ認可 scope に絞った immutable event だけを渡します。 */
  events: readonly AnalyticsHistoryEvent[]
  /** Current viewer が参照できる Project ID の server-side allowlist です。 */
  authorizedProjectIds: ReadonlySet<string>
  /**
   * Current viewer の Planning ACL で見える live Milestone と、その予定日の記録です。
   * `milestone-trend` widget を含む query で渡します。省略時、その widget は warning だけを返します。
   */
  milestones?: readonly AnalyticsMilestoneHistory[]
  /**
   * Current viewer が読める Cycle / Milestone への Work Item の所属です。
   * `cycle` / `milestone` で分ける widget を含む query で渡します。省略時、その widget は warning
   * だけを返します。
   */
  planningGroups?: AnalyticsPlanningGroups
  /**
   * Telemetry usage of the Agent Runs that finished on `workItems` in the query period.
   * `agent-tokens` / `agent-cost` widget を含む query で渡します。省略時、その widget は warning
   * だけを返します。
   */
  agentUsage?: AnalyticsAgentUsage
  /**
   * Costs of the Work Items completed in the query period, read for the Teams whose costs the viewer
   * may see (ADR 0126). Work Item cost widget を含む query で渡します。省略時、その widget は warning
   * だけを返します。
   */
  workItemCosts?: AnalyticsWorkItemCosts
  /**
   * Earned value of the Projects in the query scope that the viewer manages (ADR 0110).
   * Earned value widget を含む query で渡します。省略時、その widget は warning だけを返します。
   */
  earnedValue?: AnalyticsEarnedValue
  /**
   * Time by investment category of the Teams the viewer manages as a whole (ADR 0150). Investment
   * widget を含む query で渡します。省略時、その widget は warning だけを返します。
   */
  investment?: AnalyticsInvestment
  /**
   * Workflow statuses of the Teams in the query (ADR 0115). `status-time` widget を含む query で渡します。
   * 省略時、status で分けた group は status ID を label にし、phase で分けた widget は warning を返します。
   */
  workflowStatuses?: AnalyticsWorkflowStatusCatalog
  /** Snapshot を再現する query です。 */
  query: AnalyticsQueryInput
}

/** A Cycle or Milestone that a Work Item belongs to, as the viewer may read it. */
export type AnalyticsPlanningGroupEntity = {
  /** Planning entity ID. */
  id: string
  /** Planning entity title, used as the group label. */
  title: string
}

/** Current Cycle and Milestone membership of the authorized Work Items. */
export type AnalyticsPlanningGroups = {
  /** Membership keyed by Team-qualified Work Item key (`teamId\0workItemId`). */
  links: ReadonlyMap<string, {
    /** Readable Cycle the Work Item belongs to. */
    cycle?: AnalyticsPlanningGroupEntity
    /** Readable Milestone the Work Item contributes to. */
    milestone?: AnalyticsPlanningGroupEntity
  }>
  /**
   * Scope keys (`createAnalyticsMilestoneScopeKey`) of every Cycle and Milestone the viewer may
   * read, fixed in the snapshot permission scope.
   */
  entityScopeKeys: readonly string[]
}

/** Warning of a Cycle or Milestone grouped widget computed by a run that cannot read Planning. */
export const ANALYTICS_PLANNING_GROUPS_UNAVAILABLE_WARNING =
  'Cycle and Milestone membership is not available for this run.'

/** Evidence engine へ渡す認可済み data と drill-down 条件です。 */
export type AnalyticsEvidenceEngineInput = {
  /** Current viewer の認可を通過した canonical Work Item だけを渡します。 */
  workItems: readonly CanonicalWorkItem[]
  /** `workItems` と同じ認可 scope に絞った immutable event だけを渡します。 */
  events: readonly AnalyticsHistoryEvent[]
  /** Current viewer が参照できる Project ID の server-side allowlist です。 */
  authorizedProjectIds: ReadonlySet<string>
  /** Agent Run usage for an `agent-tokens` / `agent-cost` drill-down; without it those metrics have no evidence. */
  agentUsage?: AnalyticsAgentUsage
  /** Work Item costs for a Work Item cost drill-down; without them those metrics have no evidence. */
  workItemCosts?: AnalyticsWorkItemCosts
  /** Scope-bound cursor を含む evidence query です。 */
  evidence: AnalyticsEvidenceInput
}

/** Scheduled delivery の idempotent receipt です。 */
export type AnalyticsDeliveryReceipt = {
  /** Receipt を所有する Workspace ID です。 */
  workspaceId: string
  /** 配信元 report ID です。 */
  reportId: string
  /** Schedule occurrence を一意に識別する key です。 */
  occurrenceKey: string
  /** 配信時に固定した report revision です。 */
  reportRevision: number
  /** 配信 artifact の形式です。 */
  format: 'csv' | 'pdf'
  /** 配信 snapshot ID です。 */
  snapshotId: string
  /** 配信対象 member key 一覧です。 */
  recipientMemberKeys: string[]
  /** Receipt 作成日時です。 */
  createdAt: string
}

/** Due report を強整合 read するための最小参照です。 */
export type AnalyticsDueReportReference = {
  /** Report を所有する Workspace ID です。 */
  workspaceId: string
  /** Workspace 内の report ID です。 */
  id: string
}

/** Due report query の page です。 */
export type AnalyticsDueReportPage = {
  /** `asOf` 以前に実行期限を迎えた report です。 */
  reports: AnalyticsDueReportReference[]
  /** 返却済み report が due 集合から消えても継続できる exclusive keyset cursor です。 */
  nextCursor?: string
}

/** Analytics report repository list の cursor page です。 */
export type AnalyticsReportPage = {
  /** Stable DynamoDB sort key 順の report です。 */
  reports: AnalyticsReport[]
  /** 続きがある場合の scope-bound opaque cursor です。 */
  nextCursor?: string
}

/** Analytics snapshot repository list の cursor page です。 */
export type AnalyticsSnapshotPage = {
  /** Stable DynamoDB sort key の降順で返す immutable snapshot です。 */
  snapshots: AnalyticsSnapshotRecord[]
  /** 続きがある場合の Workspace/report-bound opaque cursor です。 */
  nextCursor?: string
}

/** One recipient-scoped scheduled delivery that the recipient is told about. */
export type AnalyticsDeliveryNotification = {
  /** Current report revision that produced the delivery. */
  report: AnalyticsReport
  /** Snapshot that the committed receipt points to. */
  snapshotId: string
  /** Committed receipt that completes this recipient's occurrence. */
  receipt: AnalyticsDeliveryReceipt
  /** Recipient who passed the current ACL check for this occurrence. */
  recipientMemberKey: string
  /** Wall-clock time of the schedule invocation that delivered the snapshot. */
  deliveredAt: string
}

/**
 * Tells one authorized recipient that a scheduled snapshot is ready.
 *
 * @remarks Called after the receipt is committed, and again for already completed recipients when
 * an occurrence is retried. Implementations must be idempotent per receipt occurrence key.
 */
export type AnalyticsDeliveryNotifier = (
  notification: AnalyticsDeliveryNotification,
) => Promise<void>

/** Delivery receipt の idempotent put result です。 */
export type AnalyticsDeliveryReceiptResult = {
  /** この呼び出しが新しい receipt を作成したかどうかです。 */
  created: boolean
  /** 作成済みまたは既存の receipt です。 */
  receipt: AnalyticsDeliveryReceipt
}

/** One scheduled delivery to one recipient, indexed by the recipient (ADR 0064). */
export type AnalyticsRecipientDelivery = {
  /** Workspace that owns the delivery. */
  workspaceId: string
  /** Member key of the recipient. */
  recipientMemberKey: string
  /** Delivered report ID. */
  reportId: string
  /** Snapshot created for the recipient. */
  snapshotId: string
  /** Artifact format of the delivery. */
  format: 'csv' | 'pdf'
  /** Scheduled occurrence instant of the delivery. */
  deliveredAt: string
}

/** One page of a recipient's deliveries, newest first. */
export type AnalyticsRecipientDeliveryPage = {
  /** Deliveries on this page. */
  deliveries: AnalyticsRecipientDelivery[]
  /** Cursor of the next page, bound to the Workspace and recipient. */
  nextCursor?: string
}

/** Analytics report と immutable snapshot を保存する repository です。 */
export type AnalyticsRepository = {
  /** Workspace report 一覧を cursor page で返します。ACL は API 境界で別途適用します。 */
  listReports(
    workspaceId: string,
    limit?: number,
    cursor?: string,
  ): Promise<AnalyticsReportPage>
  /** Workspace 内の report を返します。 */
  getReport(workspaceId: string, reportId: string): Promise<AnalyticsReport | undefined>
  /** 新しい report を revision 1 で保存します。 */
  createReport(
    workspaceId: string,
    ownerMemberKey: string,
    input: CreateAnalyticsReportInput,
  ): Promise<AnalyticsReport>
  /** Expected revision を満たす report を更新します。 */
  updateReport(
    workspaceId: string,
    reportId: string,
    input: UpdateAnalyticsReportInput,
  ): Promise<AnalyticsReport>
  /** Expected revision を満たす report を削除します。 */
  deleteReport(workspaceId: string, reportId: string, expectedRevision: number): Promise<void>
  /** Immutable snapshot を一度だけ保存します。 */
  putSnapshot(record: AnalyticsSnapshotRecord): Promise<AnalyticsSnapshotRecord>
  /** 保存済み immutable snapshot を返します。 */
  getSnapshot(workspaceId: string, snapshotId: string): Promise<AnalyticsSnapshotRecord | undefined>
  /** Report に紐づく immutable snapshot を作成日時の降順で cursor page 化します。 */
  listSnapshots(
    workspaceId: string,
    reportId: string,
    limit?: number,
    cursor?: string,
  ): Promise<AnalyticsSnapshotPage>
  /** 指定 shard で実行期限を迎えた schedule 付き report を keyset page で返します。 */
  listDueReports(
    scheduleShard: string,
    asOf: string,
    limit: number,
    cursor?: string,
  ): Promise<AnalyticsDueReportPage>
  /** Schedule occurrence ごとの delivery receipt を idempotent に保存します。 */
  putDeliveryReceipt(record: AnalyticsDeliveryReceipt): Promise<AnalyticsDeliveryReceiptResult>
  /** Schedule occurrence ごとの delivery receipt を強整合 read で返します。 */
  getDeliveryReceipt(
    workspaceId: string,
    reportId: string,
    occurrenceKey: string,
  ): Promise<AnalyticsDeliveryReceipt | undefined>
  /** Saves the recipient index row of a committed delivery; writing it again changes nothing. */
  putRecipientDelivery(delivery: AnalyticsRecipientDelivery): Promise<void>
  /** Lists a recipient's deliveries, newest first. */
  listRecipientDeliveries(
    workspaceId: string,
    recipientMemberKey: string,
    limit: number,
    cursor?: string,
  ): Promise<AnalyticsRecipientDeliveryPage>
  /**
   * Reads the per-Work-Item Analytics history rows that exist for the given Work Items.
   *
   * Optional: repositories without history rows make readers fall back to the audit timeline.
   */
  getWorkItemHistoryRows?(
    workspaceId: string,
    workItems: readonly Pick<AnalyticsWorkItemHistoryKey, 'teamId' | 'workItemId'>[],
  ): Promise<AnalyticsWorkItemHistoryRow[]>
}

/** Number of keys DynamoDB accepts in one BatchGetItem request. */
const ANALYTICS_HISTORY_BATCH_GET_SIZE = 100

/** BatchGetItem requests issued at the same time when reading history rows. */
const ANALYTICS_HISTORY_BATCH_GET_CONCURRENCY = 4

/** Consecutive BatchGetItem calls without progress before failing the read. */
const ANALYTICS_HISTORY_BATCH_GET_MAX_ATTEMPTS = 5

/**
 * Serialized bytes of history rows one Analytics read may hold.
 *
 * The API Lambda has 512 MiB of memory, and rows are parsed and cloned after they are read, so
 * the budget stays well below it. Reports past it get the same 413 as the event-count limit.
 */
const ANALYTICS_HISTORY_ROW_BYTE_LIMIT = 64 * 1024 * 1024

/** DynamoDB Analytics repository の設定です。 */
export type DynamoDbAnalyticsRepositoryOptions = {
  /** Timestamp を生成する注入可能な clock です。 */
  now?: () => Date
  /** Schedule due query に使う GSI 名です。 */
  scheduleDueIndexName?: string
}

/** Metric key ごとの versioned calculation definition です。 */
export const ANALYTICS_METRIC_DEFINITIONS: Readonly<Record<
  AnalyticsMetricKey,
  AnalyticsMetricDefinition
>> = Object.freeze({
  throughput: Object.freeze({
    key: 'throughput',
    version: 1,
    label: 'Throughput',
    unit: 'count',
    description:
      'Counts Work Items whose effective completion occurred in the period. Reopened Items count only at their latest effective completion.',
  }),
  'cycle-time': Object.freeze({
    key: 'cycle-time',
    version: 1,
    label: 'Cycle time',
    unit: 'hours',
    description:
      'Averages elapsed hours from the latest transition into started work to the effective completion.',
  }),
  'lead-time': Object.freeze({
    key: 'lead-time',
    version: 1,
    label: 'Lead time',
    unit: 'hours',
    description:
      'Averages elapsed hours from Work Item creation to the effective completion.',
  }),
  wip: Object.freeze({
    key: 'wip',
    version: 1,
    label: 'Work in progress',
    unit: 'count',
    description: 'Counts Work Items in the started status category at the evaluated instant.',
  }),
  overdue: Object.freeze({
    key: 'overdue',
    version: 1,
    label: 'Overdue',
    unit: 'count',
    description:
      'Counts non-terminal Work Items whose date-only due date is before the evaluated local calendar date.',
  }),
  'scope-change': Object.freeze({
    key: 'scope-change',
    version: 1,
    label: 'Scope change',
    unit: 'count',
    description: 'Counts assigned Project changes recorded during the period.',
  }),
  velocity: Object.freeze({
    key: 'velocity',
    version: 1,
    label: 'Velocity',
    unit: 'items-per-week',
    description: 'Normalizes effective completions in the period to a seven-calendar-day rate.',
  }),
  sla: Object.freeze({
    key: 'sla',
    version: 1,
    label: 'SLA attainment',
    unit: 'percent',
    description:
      'Calculates the percentage of effectively completed Work Items whose lead time is within the configured target.',
  }),
  'remaining-scope': Object.freeze({
    key: 'remaining-scope',
    version: 1,
    label: 'Remaining scope',
    unit: 'count',
    description:
      'Counts non-archived Work Items that are not completed or canceled at the evaluated instant. Chart points also report the total non-canceled scope and the completed part for burnup; with effort weighting both use the estimate.',
  }),
  'cumulative-flow': Object.freeze({
    key: 'cumulative-flow',
    version: 1,
    label: 'Cumulative flow',
    unit: 'count',
    description:
      'Counts non-archived Work Items at the evaluated instant. Chart points split the count by status category.',
  }),
  'milestone-trend': Object.freeze({
    key: 'milestone-trend',
    version: 1,
    label: 'Milestone trend',
    unit: 'count',
    description:
      'Counts Milestones whose forecast end date changed in the period. Chart points report each Milestone\'s forecast end date at the bucket end as days since 1970-01-01, from its recorded Planning history.',
  }),
  'agent-tokens': Object.freeze({
    key: 'agent-tokens',
    version: 1,
    label: 'Agent tokens',
    unit: 'tokens',
    description:
      'Adds up the input, output, and prompt cache tokens of the Agent Runs that finished in the period on the Work Items, from the telemetry attributed to each run.',
  }),
  'agent-cost': Object.freeze({
    key: 'agent-cost',
    version: 1,
    label: 'Agent estimated cost',
    unit: 'usd',
    description:
      'Adds up the estimated cost in US dollars that the agent runtime reported for the Agent Runs that finished in the period, counting only runs whose cost the viewer may see: every run for a Workspace administrator or Team manager, the runs of a Project for its manager, and the viewer\'s own runs.',
  }),
  'agent-run-failure-rate': Object.freeze({
    key: 'agent-run-failure-rate',
    version: 1,
    label: 'Agent Run failure rate',
    unit: 'percent',
    description:
      'Percentage of the Agent Runs that finished in the period as failed, among the runs that did not stop as paused. A paused run hands the Work Item to a person on purpose and is neither a success nor a failure.',
  }),
  'agent-rework-rate': Object.freeze({
    key: 'agent-rework-rate',
    version: 1,
    label: 'Agent rework rate',
    unit: 'percent',
    description:
      'Percentage of the Agent Runs that finished in the period that were rework: the previous run of the Work Item had finished as failed or completed. Runs whose previous run was not read are left out.',
  }),
  'agent-intervention-rate': Object.freeze({
    key: 'agent-intervention-rate',
    version: 1,
    label: 'Agent intervention rate',
    unit: 'percent',
    description:
      'Percentage of the Agent Runs that finished in the period that a person released or another agent instance took over.',
  }),
  'agent-autonomy-rate': Object.freeze({
    key: 'agent-autonomy-rate',
    version: 1,
    label: 'Agent autonomous completion rate',
    unit: 'percent',
    description:
      'Percentage of the Agent Runs that finished in the period that completed without a person: the run finished as completed, reported no blocker or handoff, and did not resume a paused run. Completed runs whose reports were not all read are left out.',
  }),
  'work-item-unit-cost': Object.freeze({
    key: 'work-item-unit-cost',
    version: 1,
    label: 'Work Item unit cost',
    unit: 'money',
    description:
      'Averages, or with the median aggregation takes the median of, what each Work Item effectively completed in the period cost through the as-of time: the billable cost of its time entries in the Workspace currency, plus the estimated cost of its Agent Runs when that currency is USD. Only Work Items of Teams the viewer manages as a whole, the same access as the rate card, count.',
  }),
  'work-item-agent-cost': Object.freeze({
    key: 'work-item-agent-cost',
    version: 1,
    label: 'Work Item AI cost',
    unit: 'usd',
    description:
      'Averages, or with the median aggregation takes the median of, the estimated cost in US dollars of the Agent Runs of each Work Item effectively completed in the period, through the as-of time. Only Work Items of Teams the viewer manages as a whole, the same access as the rate card, count.',
  }),
  'evm-spi': Object.freeze({
    key: 'evm-spi',
    version: 1,
    label: 'Schedule performance index (SPI)',
    unit: 'index',
    description:
      'Earned value divided by planned value at the as-of date, in baseline effort, over the Projects the viewer manages that have a baseline with planned effort.',
  }),
  'evm-cpi': Object.freeze({
    key: 'evm-cpi',
    version: 1,
    label: 'Cost performance index (CPI)',
    unit: 'index',
    description:
      'Earned value divided by the minutes recorded on the Project through the as-of date, over the Projects the viewer manages that have a baseline with planned effort.',
  }),
  'evm-eac': Object.freeze({
    key: 'evm-eac',
    version: 1,
    label: 'Estimate at completion (EAC)',
    unit: 'hours',
    description:
      'Baseline effort divided by the cost performance index, in hours, over the Projects the viewer manages that have a baseline with planned effort.',
  }),
  'status-time': Object.freeze({
    key: 'status-time',
    version: 1,
    label: 'Time in status',
    unit: 'hours',
    description:
      'Adds up the hours Work Items spent in unstarted and started workflow statuses within the period. Grouped by status or phase, the hours are split by the status they were spent in and its work phase.',
  }),
  'investment-person-months': Object.freeze({
    key: 'investment-person-months',
    version: 1,
    label: 'Person-months by investment category',
    unit: 'person-months',
    description:
      'Hours recorded in the period divided by the Workspace hours per person-month, split by the investment category of each entry\'s Work Item or else its Project. Only time of Teams the viewer manages as a whole counts.',
  }),
  'investment-share': Object.freeze({
    key: 'investment-share',
    version: 1,
    label: 'Share by investment category',
    unit: 'percent',
    description:
      'Percentage of the hours recorded in the period that each investment category or accounting group took; without a grouping, the share of Capex. Only time of Teams the viewer manages as a whole counts.',
  }),
  'investment-cost': Object.freeze({
    key: 'investment-cost',
    version: 1,
    label: 'Cost by investment category',
    unit: 'money',
    description:
      'Billable cost of the time recorded in the period in the Workspace currency, split by investment category. Cost in other currencies is left out. Only time of Teams the viewer manages as a whole counts.',
  }),
})

/** Status category order of cumulative flow segments, from the bottom of the stack. */
const CUMULATIVE_FLOW_STATUS_CATEGORIES = Object.freeze([
  'completed',
  'started',
  'unstarted',
  'backlog',
  'canceled',
])

/** Maximum number of Work Items one Analytics filter can list. */
const MAX_ANALYTICS_FILTER_WORK_ITEMS = 500

/** Analytics engine が Work Item ごとに再構成する state です。 */
type AnalyticsWorkItemState = {
  /** Work Item ID です。 */
  id: string
  /** Owning Team ID です。 */
  teamId: string
  /** Display title です。 */
  title: string
  /** Assigned Project ID です。 */
  assignedProjectId?: string
  /** Assignee user ID です。 */
  assigneeUserId: string
  /** Stable Work Item Type identifier です。 */
  workItemTypeId: string
  /** Workflow status category です。 */
  statusCategory: string
  /** Workflow status ID です。 */
  workflowStatusId: string
  /** Work Item priority です。 */
  priority: string
  /** Readable Cycle of the current Planning link. */
  cycle?: AnalyticsPlanningGroupEntity
  /** Readable Milestone of the current Planning link. */
  milestone?: AnalyticsPlanningGroupEntity
  /** Custom field values です。 */
  customFieldValues: Record<string, string | number | boolean | string[]>
  /** Date-only due date です。 */
  dueDate: string
  /** Canonical estimate (`schedule.plannedEffortMinutes`) です。 */
  plannedEffortMinutes?: number
  /** Remaining effort recorded on the Work Item (not derived), rewound with its audit history です。 */
  recordedRemainingEffortMinutes?: number
  /** Work Item creation instant です。 */
  createdAt: string
  /** Work Item update instant です。 */
  updatedAt: string
  /** Archive instant です。 */
  archivedAt?: string
}

/** Status category の一つの immutable transition です。 */
type AnalyticsStatusTransition = {
  /** Transition event です。 */
  event: AnalyticsHistoryEvent
  /** Transition 前の category です。 */
  before?: string
  /** Transition 後の category です。 */
  after?: string
  /** Transition instant の epoch milliseconds です。 */
  occurredAt: number
}

/** Assigned Project の一つの immutable change です。 */
type AnalyticsScopeChange = {
  /** Change event です。 */
  event: AnalyticsHistoryEvent
  /** Change instant の epoch milliseconds です。 */
  occurredAt: number
  /** Change 前の Project ID です。 */
  before?: string
  /** Change 後の Project ID です。 */
  after?: string
}

/** Metric 計算用に再構成した Work Item fact です。 */
type AnalyticsWorkItemFact = {
  /** `asOf` 時点の state です。 */
  state: AnalyticsWorkItemState
  /** Instant the state was rebuilt at, in epoch milliseconds; a bucket may reuse facts of a later `asOf`. */
  stateAsOf: number
  /** Work Item に対応する event です。 */
  events: AnalyticsHistoryEvent[]
  /** Creation instant の epoch milliseconds です。 */
  createdAt: number
  /** 有効な最終 completion instant です。 */
  completionAt?: number
  /** 有効な cycle time です。 */
  cycleHours?: number
  /** 有効な lead time です。 */
  leadHours?: number
  /** Period filter 前の Project scope changes です。 */
  scopeChanges: AnalyticsScopeChange[]
}

/** 正規化済み query と epoch boundary です。 */
type NormalizedAnalyticsQuery = {
  /** Clone 済み query です。 */
  query: AnalyticsQueryInput
  /** Period start epoch milliseconds です。 */
  periodFrom: number
  /** Period end epoch milliseconds です。 */
  periodTo: number
  /** As-of epoch milliseconds です。 */
  asOf: number
  /** Authorized Agent Run usage the `agent-tokens` / `agent-cost` metrics add up. */
  agentUsage?: AnalyticsAgentUsage
  /** Costs of the completed Work Items that the Work Item cost metrics summarize (ADR 0126). */
  workItemCosts?: AnalyticsWorkItemCosts
  /** Workflow statuses that name and phase the `status-time` groups. */
  workflowStatuses?: AnalyticsWorkflowStatusCatalog
}

/** Metric の scalar result と evidence です。 */
type MetricComputation = {
  /** Metric scalar value です。 */
  value: number | null
  /** Scalar value の sample 数です。 */
  sampleSize: number
  /** Scalar value の根拠です。 */
  evidence: AnalyticsEvidenceItem[]
  /** 非致命的 warning です。 */
  warnings: string[]
}

/** Calendar chart の内部 bucket です。 */
type AnalyticsBucket = {
  /** Bucket start epoch milliseconds です。 */
  from: number
  /** Bucket end epoch milliseconds です。 */
  to: number
}

/** Evidence cursor の payload です。 */
type AnalyticsEvidenceCursorPayload = {
  /** Cursor schema version です。 */
  version: 1
  /** Filter と metric を束ねる scope hash です。 */
  scopeHash: string
  /** 次 page の zero-based offset です。 */
  offset: number
}

/** DynamoDB pagination cursor の payload です。 */
type AnalyticsStorageCursorPayload = {
  /** Cursor schema version です。 */
  version: 1
  /** Cursor を現在 query に束ねる hash です。 */
  scopeHash: string
  /** DynamoDB の opaque continuation key です。 */
  key: Record<string, unknown>
}

/** DynamoDB に保存する report row です。 */
type StoredAnalyticsReport = AnalyticsReport & {
  /** Row discriminator です。 */
  entryType: 'analytics-report'
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Enabled schedule の GSI partition です。 */
  scheduleShard?: string
  /** Enabled schedule の GSI sort key です。 */
  nextDeliveryAtRecordKey?: string
}

/** DynamoDB に保存する snapshot row です。 */
type StoredAnalyticsSnapshot = AnalyticsSnapshotRecord & {
  /** Row discriminator です。 */
  entryType: 'analytics-snapshot'
  /** DynamoDB sort key です。 */
  recordKey: string
}

/** DynamoDB で snapshot ID の Workspace 一意性を確保する claim row です。 */
type StoredAnalyticsSnapshotIdClaim = {
  /** Claim を所有する Workspace ID です。 */
  workspaceId: string
  /** Row discriminator です。 */
  entryType: 'analytics-snapshot-id'
  /** DynamoDB sort key です。 */
  recordKey: string
  /** Workspace 内で一意な snapshot ID です。 */
  snapshotId: string
  /** Claim が参照する snapshot row の sort key です。 */
  snapshotRecordKey: string
}

/** DynamoDB に保存する delivery receipt row です。 */
type StoredAnalyticsDeliveryReceipt = AnalyticsDeliveryReceipt & {
  /** Row discriminator です。 */
  entryType: 'analytics-delivery'
  /** DynamoDB sort key です。 */
  recordKey: string
}

/**
 * Enabled schedule の GSI sort key を作成します。
 *
 * @param nextRunAt - Schedule の次回 UTC instant です。
 * @param workspaceId - Workspace ID です。
 * @param reportId - Report ID です。
 * @returns Lexicographically sortable schedule key です。
 */
export function createAnalyticsNextDeliveryAtRecordKey(
  nextRunAt: string,
  workspaceId: string,
  reportId: string,
) {
  return [
    normalizeIsoTimestamp(nextRunAt, 'Analytics next delivery time'),
    readIdentifier(workspaceId, 'Workspace ID'),
    readIdentifier(reportId, 'Report ID'),
  ].join('#')
}

/**
 * Delivery occurrence の DynamoDB record key を作成します。
 *
 * @param reportId - Report ID です。
 * @param occurrenceKey - Worker が決定した stable occurrence key です。
 * @returns Collision-resistant receipt record key です。
 */
export function createAnalyticsDeliveryRecordKey(reportId: string, occurrenceKey: string) {
  const normalizedReportId = readIdentifier(reportId, 'Report ID')
  const normalizedOccurrenceKey = readIdentifier(occurrenceKey, 'Analytics occurrence key')
  const digest = createHash('sha256').update(normalizedOccurrenceKey).digest('hex')
  return `${DELIVERY_RECORD_PREFIX}${normalizedReportId}#${digest}`
}

/**
 * Local wall-clock schedule から `after` より後の最初の UTC occurrence を計算します。
 *
 * @remarks
 * DST gap は同じ local date の最初の有効時刻へ繰り下げ、DST fold は `after`
 * より後の最初の occurrence を選びます。ただし `after` 自体が fold の一つの
 * occurrence の場合、同じ local date のもう一方は再実行せず次の recurrence へ進みます。
 * Monthly の存在しない日は月末へ丸めます。
 *
 * @param schedule - Frequency、local time、timezone を含む schedule です。
 * @param after - この UTC instant より厳密に後の occurrence を探します。
 * @returns 次回 occurrence の UTC ISO timestamp です。
 */
export function calculateAnalyticsNextRunAt(
  schedule: AnalyticsSchedule,
  after: string,
) {
  const normalizedSchedule = normalizeSchedule(schedule)
  const afterIso = normalizeIsoTimestamp(after, 'Analytics schedule cursor time')
  const afterMilliseconds = Date.parse(afterIso)
  const [hourText, minuteText] = normalizedSchedule.localTime.split(':')
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const localAfter = localDatePartsAt(afterMilliseconds, normalizedSchedule.timeZone)
  const cursor = toPseudoUtcDate(localAfter.year, localAfter.month, localAfter.day)
  const afterIsScheduledOccurrence = isScheduleLocalDate(normalizedSchedule, cursor) &&
    resolveLocalScheduleInstants(
      localAfter.year,
      localAfter.month,
      localAfter.day,
      hour,
      minute,
      normalizedSchedule.timeZone,
    ).includes(afterMilliseconds)

  for (let offset = 0; offset < 800; offset += 1) {
    const candidateDate = new Date(cursor)
    candidateDate.setUTCDate(candidateDate.getUTCDate() + offset)
    if (!isScheduleLocalDate(normalizedSchedule, candidateDate)) continue
    if (offset === 0 && afterIsScheduledOccurrence) continue
    const candidates = resolveLocalScheduleInstants(
      candidateDate.getUTCFullYear(),
      candidateDate.getUTCMonth() + 1,
      candidateDate.getUTCDate(),
      hour,
      minute,
      normalizedSchedule.timeZone,
    )
    const next = candidates.find((candidate) => candidate > afterMilliseconds)
    if (next !== undefined) return new Date(next).toISOString()
  }
  throw new AnalyticsError(
    500,
    'AnalyticsScheduleUnresolvable',
    'Analytics schedule did not produce a future occurrence.',
  )
}

/**
 * Filter binding 済み evidence cursor を作成します。
 *
 * @param scopeHash - Query/filter scope の deterministic hash です。
 * @param offset - 次 page の offset です。
 * @returns Opaque base64url cursor です。
 */
export function createAnalyticsEvidenceCursor(scopeHash: string, offset: number) {
  const normalizedScopeHash = readIdentifier(scopeHash, 'Analytics evidence scope hash')
  const normalizedOffset = readNonNegativeInteger(offset, 'Analytics evidence offset')
  const payload: AnalyticsEvidenceCursorPayload = {
    version: 1,
    scopeHash: normalizedScopeHash,
    offset: normalizedOffset,
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/**
 * Evidence cursor を decode し、現在 filter への binding を検証します。
 *
 * @param cursor - Client が返した opaque cursor です。
 * @param scopeHash - 現在 query の deterministic scope hash です。
 * @returns 次 page の offset です。
 */
export function parseAnalyticsEvidenceCursor(cursor: string, scopeHash: string) {
  const normalizedScopeHash = readIdentifier(scopeHash, 'Analytics evidence scope hash')
  let value: unknown
  try {
    value = JSON.parse(
      Buffer.from(readAnalyticsEvidenceCursor(cursor), 'base64url').toString('utf8'),
    )
  } catch {
    throw invalid('AnalyticsEvidenceCursorInvalid', 'Analytics evidence cursor is invalid.')
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.scopeHash !== normalizedScopeHash ||
    typeof value.offset !== 'number' ||
    !Number.isSafeInteger(value.offset) ||
    value.offset < 0
  ) {
    throw invalid('AnalyticsEvidenceCursorInvalid', 'Analytics evidence cursor does not match this query.')
  }
  return value.offset
}

/**
 * Analytics query をデータ読取なしで正規化し、計算量上限を検証します。
 *
 * @param query - Client または保存済み report から得た query です。
 * @returns ACL read と最終計算の両方で再利用する canonical query です。
 */
export function normalizeAnalyticsQueryInput(
  query: unknown,
): AnalyticsQueryInput {
  return structuredClone(normalizeAnalyticsQuery(query).query)
}

/**
 * Evidence input をデータ読取なしで正規化し、queryとpage上限を検証します。
 *
 * @remarks
 * Cursor の permission scope 整合性は、認可済み Work Item 集合が確定した後に
 * `queryAnalyticsEvidence` が検証します。
 *
 * @param evidence - Client から得た evidence query です。
 * @returns ACL read と最終計算の両方で再利用する canonical evidence input です。
 */
export function normalizeAnalyticsEvidenceInput(
  evidence: unknown,
): AnalyticsEvidenceInput {
  if (!isRecord(evidence)) {
    throw invalid('AnalyticsEvidenceInvalid', 'Analytics evidence input must be an object.')
  }
  const metric = readMetricKey(evidence.metric)
  const slaTargetHours = evidence.slaTargetHours === undefined
    ? undefined
    : readPositiveNumber(evidence.slaTargetHours, 'Analytics SLA target hours')
  const weighting = readWidgetWeighting(evidence.weighting, metric)
  const normalizedQuery = normalizeAnalyticsQueryInput({
    filter: evidence.filter,
    widgets: [{
      id: 'evidence',
      title: 'Evidence',
      type: 'table',
      metric,
      ...(slaTargetHours === undefined ? {} : { slaTargetHours }),
      ...(weighting === undefined ? {} : { weighting }),
    }],
    asOf: evidence.asOf,
    timeZone: evidence.timeZone,
  })
  const limit = evidence.limit === undefined
    ? DEFAULT_EVIDENCE_LIMIT
    : readPositiveInteger(
        evidence.limit,
        'Analytics evidence limit',
        MAX_EVIDENCE_LIMIT,
      )
  const cursor = evidence.cursor === undefined
    ? undefined
    : readAnalyticsEvidenceCursor(evidence.cursor)
  return {
    metric,
    filter: normalizedQuery.filter,
    asOf: normalizedQuery.asOf,
    timeZone: normalizedQuery.timeZone,
    ...(slaTargetHours === undefined ? {} : { slaTargetHours }),
    ...(weighting === undefined ? {} : { weighting }),
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  }
}

/**
 * 認可済み Work Item/event から deterministic analytics snapshot を作成します。
 *
 * @remarks
 * この関数は権限を拡張しません。API handler は必ず current viewer が参照できる
 * Work Item と、それらに対応する event だけを渡してください。
 *
 * @param input - 認可済み data と query です。
 * @returns Query の `asOf` に固定した snapshot です。
 */
export function createAnalyticsSnapshot(input: AnalyticsEngineInput): AnalyticsSnapshot {
  const withUsage = withAnalyticsAgentUsage(normalizeAnalyticsQuery(input.query), input.agentUsage)
  const normalized = withAnalyticsWorkflowStatuses(
    input.workItemCosts === undefined ? withUsage : { ...withUsage, workItemCosts: input.workItemCosts },
    input.workflowStatuses,
  )
  const authorizedProjectIds = normalizeAuthorizedProjectIds(input.authorizedProjectIds)
  const eventsByWorkItem = indexAuthorizedEvents(input.workItems, input.events)
  const facts = createFilteredFacts(
    input.workItems,
    eventsByWorkItem,
    normalized,
    authorizedProjectIds,
  )
  if (input.planningGroups !== undefined) {
    for (const fact of facts) {
      const link = input.planningGroups.links.get(workItemKey(fact.state.teamId, fact.state.id))
      if (link?.cycle !== undefined) fact.state.cycle = link.cycle
      if (link?.milestone !== undefined) fact.state.milestone = link.milestone
    }
  }
  const widgets = normalized.query.widgets.map((widget) =>
    widget.metric === 'milestone-trend'
      ? createMilestoneTrendWidgetResult(widget, input.milestones, normalized)
      : isAnalyticsEarnedValueMetric(widget.metric)
        ? createEarnedValueWidgetResult(widget, input.earnedValue)
      : isAnalyticsInvestmentMetric(widget.metric)
        ? createInvestmentWidgetResult(widget, input.investment)
      // Checked before the Planning groups so every Agent usage widget of a run without usage carries
      // the warning that tells the snapshot permission check its hash has no cost Teams. A widget
      // that also misses its Planning groups keeps that warning too, for the same reason.
      : input.agentUsage === undefined && isAnalyticsAgentUsageMetric(widget.metric)
        ? createAgentUsageUnavailableWidgetResult(
            widget,
            input.planningGroups === undefined && analyticsWidgetReadsPlanningGroups(widget),
          )
      : input.workItemCosts === undefined && isAnalyticsWorkItemCostMetric(widget.metric)
        ? createAgentUsageUnavailableWidgetResult(
            widget,
            input.planningGroups === undefined && analyticsWidgetReadsPlanningGroups(widget),
            ANALYTICS_WORK_ITEM_COST_UNAVAILABLE_WARNING,
          )
        : input.planningGroups === undefined && analyticsWidgetReadsPlanningGroups(widget)
          ? createPlanningGroupsUnavailableWidgetResult(widget)
          : createWidgetResult(
            widget,
            facts,
            input.workItems,
            eventsByWorkItem,
            normalized,
            authorizedProjectIds,
          )
  )
  const evidenceCount = dedupeEvidence(
    normalized.query.widgets.flatMap((widget) =>
      calculateMetric(
        widget.metric,
        facts,
        normalized,
        normalized.periodFrom,
        normalized.periodTo,
        normalized.asOf,
        widget.slaTargetHours,
        widget.weighting,
        widget.aggregation,
      ).evidence
    ),
  ).length
  const queryHash = hashCanonical(normalized.query)
  const permissionScopeHash = createAnalyticsPermissionScopeHash(
    input.workItems,
    normalized.asOf,
    authorizedProjectIds,
    input.milestones !== undefined && analyticsQueryReadsMilestones(normalized.query)
      ? input.milestones.map(createAnalyticsMilestoneScopeKey)
      : undefined,
    input.planningGroups !== undefined && analyticsQueryReadsPlanningGroups(normalized.query)
      ? input.planningGroups.entityScopeKeys
      : undefined,
    analyticsQueryReadsCostScope(normalized.query) &&
      (input.agentUsage !== undefined || input.workItemCosts !== undefined)
      ? input.agentUsage?.costScopeKeys ?? input.workItemCosts?.costScopeKeys ?? []
      : undefined,
    input.earnedValue !== undefined && analyticsQueryReadsEarnedValue(normalized.query)
      ? input.earnedValue.managedProjectKeys
      : undefined,
    input.investment !== undefined && analyticsQueryReadsInvestment(normalized.query)
      ? input.investment.teamScopeKeys
      : undefined,
  )

  const snapshot: AnalyticsSnapshot = {
    schemaVersion: ANALYTICS_SCHEMA_VERSION,
    asOf: normalized.query.asOf,
    timeZone: normalized.query.timeZone,
    queryHash,
    permissionScopeHash,
    filter: structuredClone(normalized.query.filter),
    widgets,
    evidenceCount,
    forecast: createForecast(facts, normalized),
    generatedAt: normalized.query.asOf,
  }
  validateAnalyticsSnapshotSize(snapshot)
  return snapshot
}

/**
 * 認可済み data から metric evidence を cursor page で返します。
 *
 * @param input - 認可済み data と evidence query です。
 * @returns Stable order の evidence page です。
 */
export function queryAnalyticsEvidence(
  input: AnalyticsEvidenceEngineInput,
): AnalyticsEvidenceResponse {
  const evidence = normalizeAnalyticsEvidenceInput(input.evidence)
  const query: AnalyticsQueryInput = {
    filter: evidence.filter,
    widgets: [{
      id: 'evidence',
      title: 'Evidence',
      type: 'table',
      metric: evidence.metric,
      ...(evidence.slaTargetHours === undefined
        ? {}
        : { slaTargetHours: evidence.slaTargetHours }),
      ...(evidence.weighting === undefined ? {} : { weighting: evidence.weighting }),
    }],
    asOf: evidence.asOf,
    timeZone: evidence.timeZone,
  }
  const withUsage = withAnalyticsAgentUsage(normalizeAnalyticsQuery(query), input.agentUsage)
  const normalized = input.workItemCosts === undefined ? withUsage : { ...withUsage, workItemCosts: input.workItemCosts }
  const authorizedProjectIds = normalizeAuthorizedProjectIds(input.authorizedProjectIds)
  const eventsByWorkItem = indexAuthorizedEvents(input.workItems, input.events)
  const facts = createFilteredFacts(
    input.workItems,
    eventsByWorkItem,
    normalized,
    authorizedProjectIds,
  )
  const computation = calculateMetric(
    evidence.metric,
    facts,
    normalized,
    normalized.periodFrom,
    normalized.periodTo,
    normalized.asOf,
    evidence.slaTargetHours,
    evidence.weighting,
  )
  const items = dedupeEvidence(computation.evidence)
    .sort(compareEvidence)
  const scopeHash = hashCanonical({
    metric: evidence.metric,
    filter: normalized.query.filter,
    asOf: normalized.query.asOf,
    timeZone: normalized.query.timeZone,
    slaTargetHours: evidence.slaTargetHours,
    weighting: evidence.weighting,
    permissionScopeHash: createAnalyticsPermissionScopeHash(
      input.workItems,
      normalized.asOf,
      authorizedProjectIds,
      undefined,
      undefined,
      evidence.metric === 'agent-cost'
        ? input.agentUsage?.costScopeKeys ?? []
        : isAnalyticsWorkItemCostMetric(evidence.metric)
          ? input.workItemCosts?.costScopeKeys ?? []
          : undefined,
    ),
  })
  const offset = evidence.cursor
    ? parseAnalyticsEvidenceCursor(evidence.cursor, scopeHash)
    : 0
  const limit = evidence.limit ?? DEFAULT_EVIDENCE_LIMIT
  const page = items.slice(offset, offset + limit)
  const nextOffset = offset + page.length

  return {
    items: page,
    ...(nextOffset < items.length
      ? { nextCursor: createAnalyticsEvidenceCursor(scopeHash, nextOffset) }
      : {}),
  }
}

/**
 * Client locale を analytics export が対応する primary language へ正規化します。
 *
 * @param locale - 任意の locale tag です。
 * @returns `ja` / `ja-*` の場合は `ja`、それ以外は安全なfallbackである `en` です。
 */
export function normalizeAnalyticsExportLocale(
  locale: string | undefined,
): AnalyticsExportLocale {
  if (typeof locale !== 'string') return 'en'
  const primaryLanguage = locale.trim().replaceAll('_', '-').split('-', 1)[0]?.toLowerCase()
  return primaryLanguage === 'ja' ? 'ja' : 'en'
}

/** Display names keyed by the internal IDs an Analytics export would otherwise print. */
export type AnalyticsExportNames = {
  /** Team names keyed by Team ID. */
  teams?: ReadonlyMap<string, string>
  /** Project names keyed by Project ID; see `createAnalyticsProjectNames` for shared IDs. */
  projects?: ReadonlyMap<string, string>
  /** Project names keyed by Team-qualified Project key (`teamId\0projectId`). */
  teamProjects?: ReadonlyMap<string, string>
  /** Member display names keyed by Workspace member key. */
  members?: ReadonlyMap<string, string>
  /** Work Item Type names keyed by Team-qualified key (`teamId\0workItemTypeId`). */
  workItemTypes?: ReadonlyMap<string, string>
  /** Custom field names keyed by custom field definition ID. */
  customFields?: ReadonlyMap<string, string>
}

/** Report context that an Analytics export prints next to the snapshot values. */
export type AnalyticsExportContext = {
  /** Report name printed as the PDF title; omitted for ad-hoc queries. */
  title?: string
  /** Widgets of the query that produced the snapshot, for widget titles and group dimensions. */
  widgets?: readonly AnalyticsWidget[]
  /** Display names that replace internal IDs. */
  names?: AnalyticsExportNames
}

/** Localized export messages of one locale. */
type AnalyticsExportMessages = (typeof ANALYTICS_EXPORT_MESSAGES)[AnalyticsExportLocale]

/**
 * Creates the group label lookup an export uses, backed by the export's display names.
 *
 * @param messages - Localized export messages.
 * @param names - Display names keyed by internal ID.
 * @returns The lookup for `resolveAnalyticsGroupLabel`.
 */
function createAnalyticsExportLabelLookup(
  messages: AnalyticsExportMessages,
  names: AnalyticsExportNames | undefined,
): AnalyticsGroupLabelLookup {
  return {
    team: (teamId) => names?.teams?.get(teamId),
    project: (projectId, teamId) =>
      (teamId === undefined ? undefined : names?.teamProjects?.get(`${teamId}\0${projectId}`)) ??
      names?.projects?.get(projectId),
    member: (memberKey) => names?.members?.get(memberKey),
    workItemType: (key) => names?.workItemTypes?.get(key),
    statusCategory: (category) => readAnalyticsStatusLabel(messages, category),
    priority: (priority) => {
      const labels: Readonly<Record<string, string>> = messages.priorityLabels
      return Object.hasOwn(labels, priority) ? labels[priority] : undefined
    },
    // Built-in investment categories and accounting groups; a Workspace name is kept as the row label.
    investment: (key) => {
      const labels: Readonly<Record<string, string>> = messages.investmentLabels
      return Object.hasOwn(labels, key) ? labels[key] : undefined
    },
    unset: messages.unset,
  }
}

/**
 * Returns the localized label of a workflow status category.
 *
 * @param messages - Localized export messages.
 * @param category - Status category key.
 * @returns The label, or undefined for an unknown category.
 */
function readAnalyticsStatusLabel(messages: AnalyticsExportMessages, category: string) {
  const labels: Readonly<Record<string, string>> = messages.statusLabels
  return Object.hasOwn(labels, category) ? labels[category] : undefined
}

/**
 * Snapshot を fixed-column、formula-safe UTF-8 CSV text へ変換します。
 *
 * Group 行の「Dimension value」は Team・Project・member などの名前で書き、元の key は
 * 「Dimension key」列に残します。Table 行は Team と Project の名前も書きます。
 *
 * @param snapshot - Export 対象 snapshot です。
 * @param locale - Header と label に利用する locale tag です。未対応時は英語へfallbackします。
 * @param context - Widget の dimension と、内部 ID の代わりに書く表示名です。
 * @returns CRLF 区切りの CSV text です。
 */
export function createAnalyticsCsv(
  snapshot: AnalyticsSnapshot,
  locale?: string,
  context: AnalyticsExportContext = {},
) {
  const normalized = normalizeSnapshot(snapshot)
  const messages = ANALYTICS_EXPORT_MESSAGES[normalizeAnalyticsExportLocale(locale)]
  const lookup = createAnalyticsExportLabelLookup(messages, context.names)
  const widgetsById = new Map((context.widgets ?? []).map((widget) => [widget.id, widget]))
  const rows: Array<Array<string | number | boolean | null | undefined>> = [
    [...messages.csvHeaders],
  ]
  for (const widget of normalized.widgets) {
    // Effort-weighted throughput and velocity count hours, not the metric's usual unit, so their label
    // names the unit to keep them apart from count-weighted rows of the same metric.
    // A money value names the Workspace currency it is in (ADR 0126).
    const metricLabel = widget.definition.unit === 'money'
      ? `${messages.metricLabels[widget.metric]}${widget.currency === undefined ? '' : ` (${widget.currency})`}`
      : widget.definition.unit === ANALYTICS_METRIC_DEFINITIONS[widget.metric].unit
        ? messages.metricLabels[widget.metric]
        : `${messages.metricLabels[widget.metric]} (${messages.unitLabels[widget.definition.unit]})`
    rows.push([
      widget.widgetId,
      widget.metric,
      metricLabel,
      widget.value,
      widget.sampleSize,
      messages.recordTypes.total,
      '',
      normalized.filter.period.from,
      normalized.filter.period.to,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
    ])
    const groupBy = widgetsById.get(widget.widgetId)?.groupBy
    for (const group of widget.groups) {
      rows.push([
        widget.widgetId,
        widget.metric,
        metricLabel,
        group.value,
        group.sampleSize,
        messages.recordTypes.group,
        resolveAnalyticsGroupLabel(groupBy, group, lookup),
        normalized.filter.period.from,
        normalized.filter.period.to,
        '',
        '',
        '',
        '',
        '',
        '',
        group.key,
        '',
        '',
      ])
    }
    for (const point of widget.series) {
      rows.push([
        widget.widgetId,
        widget.metric,
        metricLabel,
        point.value,
        point.sampleSize,
        messages.recordTypes.series,
        '',
        point.from,
        point.to,
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      ])
      for (const segment of point.segments ?? []) {
        rows.push([
          widget.widgetId,
          widget.metric,
          metricLabel,
          // Milestone trend segments carry a date as a day number; export the date itself.
          widget.metric === 'milestone-trend'
            ? analyticsEpochDayToDate(segment.value) ?? segment.value
            : segment.value,
          '',
          messages.recordTypes.seriesSegment,
          segment.key,
          point.from,
          point.to,
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
        ])
      }
    }
    for (const row of widget.rows) {
      // Milestone rows carry dates, not Work Item fields; keep them in the dimension column.
      // Investment rows hold every figure of a category; the value column takes the widget's own metric.
      const milestoneRow = widget.metric === 'milestone-trend'
      const investmentRow = isAnalyticsInvestmentMetric(widget.metric)
      rows.push([
        widget.widgetId,
        widget.metric,
        metricLabel,
        milestoneRow
          ? row.values.shiftDays
          : investmentRow ? readInvestmentCsvValue(widget.metric, row) : row.values.value,
        milestoneRow ? row.values.changeCount : '',
        messages.recordTypes.tableRow,
        milestoneRow
          ? formatMilestoneCsvDates(row)
          : investmentRow ? formatInvestmentCsvFigures(row, widget.currency) : '',
        normalized.filter.period.from,
        normalized.filter.period.to,
        row.id,
        investmentRow
          ? resolveAnalyticsGroupLabel({ dimension: 'investment-category' }, { key: row.id, label: row.label }, lookup)
          : row.label,
        row.values.teamId,
        row.values.workItemId,
        row.values.projectId,
        row.values.occurredAt,
        '',
        readExportName(context.names?.teams, row.values.teamId),
        typeof row.values.projectId === 'string'
          ? lookup.project?.(
              row.values.projectId,
              typeof row.values.teamId === 'string' ? row.values.teamId : undefined,
            ) ?? ''
          : '',
      ])
    }
  }
  return rows.map((row) => row.map(escapeCsvValue).join(',')).join('\r\n')
}

/**
 * Reads the display name of a table row ID value.
 *
 * @param names - Display names keyed by ID.
 * @param value - Table row value that holds the ID.
 * @returns The name, or an empty string when the value is not a known ID.
 */
function readExportName(
  names: ReadonlyMap<string, string> | undefined,
  value: AnalyticsTableRow['values'][string] | undefined,
) {
  return typeof value === 'string' ? names?.get(value) ?? '' : ''
}

/**
 * Reads the figure of an investment table row that the widget's metric names.
 *
 * @param metric - Investment metric of the widget.
 * @param row - Investment table row.
 * @returns Person-months, share, or cost of the row's category.
 */
function readInvestmentCsvValue(metric: AnalyticsMetricKey, row: AnalyticsTableRow) {
  if (metric === 'investment-share') return row.values.share
  if (metric === 'investment-cost') return row.values.cost
  return row.values.personMonths
}

/**
 * Formats every figure of an investment table row for the CSV dimension column.
 *
 * @param row - Investment table row.
 * @param currency - Workspace currency of the cost figure, when known.
 * @returns `group=…; hours=…; personMonths=…; share=…; cost=… <currency>`, with an empty value for a missing figure.
 */
function formatInvestmentCsvFigures(row: AnalyticsTableRow, currency: string | undefined) {
  const text = (value: AnalyticsTableRow['values'][string] | undefined) =>
    value === null || value === undefined ? '' : String(value)
  const cost = text(row.values.cost)
  return [
    `group=${text(row.values.investmentGroup)}`,
    `hours=${text(row.values.hours)}`,
    `personMonths=${text(row.values.personMonths)}`,
    `share=${text(row.values.share)}`,
    `cost=${cost !== '' && currency !== undefined ? `${cost} ${currency}` : cost}`,
  ].join('; ')
}

/**
 * Formats the dates of a Milestone trend table row for the CSV dimension column.
 *
 * @param row - Milestone trend table row.
 * @returns `baseline=…; shiftFrom=…; forecast=…`, with an empty value for an unknown date.
 */
function formatMilestoneCsvDates(row: AnalyticsTableRow) {
  const text = (value: AnalyticsTableRow['values'][string] | undefined) =>
    typeof value === 'string' ? value : ''
  return [
    `baseline=${text(row.values.baselineEndDate)}`,
    `shiftFrom=${text(row.values.periodStartForecastEndDate)}`,
    `forecast=${text(row.values.forecastEndDate)}`,
  ].join('; ')
}

/**
 * Snapshot summary を localized、multi-page PDF document へ変換します。
 *
 * Report の title・期間・基準日時・絞り込み・widget ごとの値と group 別の内訳・forecast を、
 * 内部 ID の代わりに名前で書きます。埋め込み font にない文字（Team 名の漢字など）は
 * viewer の日本語 font で表示する非埋め込み CID font で書きます。
 *
 * @param snapshot - Export 対象 snapshot です。
 * @param locale - Label に利用する locale tag です。未対応時は英語へfallbackします。
 * @param context - Report の title、widget 定義、内部 ID の代わりに書く表示名です。
 * @returns `%PDF-1.4` から始まる PDF bytes です。
 */
export function createAnalyticsPdf(
  snapshot: AnalyticsSnapshot,
  locale?: string,
  context: AnalyticsExportContext = {},
) {
  const normalized = normalizeSnapshot(snapshot)
  const exportLocale = normalizeAnalyticsExportLocale(locale)
  return renderAnalyticsTextPdf(createAnalyticsPdfLines(normalized, exportLocale, context), exportLocale)
}

/**
 * Writes plain text lines as a multi-page PDF with the Analytics fonts.
 *
 * Other features, such as the Project status report, reuse the Analytics renderer through this
 * function so that every PDF export embeds the same Japanese font subset and falls back to the
 * viewer's Japanese font for characters outside it.
 *
 * @param lines - Unwrapped lines; leading spaces indent a line and its continuation lines.
 * @param locale - Label locale tag, which selects the primary font; English when unknown.
 * @param paper - Paper size; US Letter by default, as the Analytics exports use.
 * @returns PDF bytes starting with `%PDF-1.4`.
 */
export function createAnalyticsTextPdf(lines: readonly string[], locale?: string, paper: AnalyticsPdfPaper = 'letter') {
  return renderAnalyticsTextPdf(lines, normalizeAnalyticsExportLocale(locale), paper)
}

/** Paper size of a text PDF: US Letter, which Analytics uses, or ISO A4. */
type AnalyticsPdfPaper = 'letter' | 'a4'

/** Page width and height in points for each paper size. */
const PDF_PAPER_SIZES: Readonly<Record<AnalyticsPdfPaper, { width: number; height: number }>> = {
  letter: { width: 612, height: 792 },
  a4: { width: 595, height: 842 },
}

/**
 * Lays out text lines on pages and assembles the PDF objects.
 *
 * @param sourceLines - Unwrapped lines.
 * @param exportLocale - Normalized export locale.
 * @param paper - Paper size; US Letter by default.
 * @returns PDF bytes.
 */
function renderAnalyticsTextPdf(
  sourceLines: readonly string[],
  exportLocale: AnalyticsExportLocale,
  paper: AnalyticsPdfPaper = 'letter',
) {
  const pageSize = PDF_PAPER_SIZES[paper]
  const lines = sourceLines.flatMap((line) => wrapAnalyticsPdfLine(line, exportLocale))
  const pageLines = Array.from(
    { length: Math.ceil(lines.length / PDF_LINES_PER_PAGE) },
    (_, index) => lines.slice(
      index * PDF_LINES_PER_PAGE,
      (index + 1) * PDF_LINES_PER_PAGE,
    ),
  )
  const objects = ['', '']
  let fontObjectId: number
  if (exportLocale === 'ja') {
    const fontBytes = analyticsPdfFont.bytes.toString('latin1')
    const fontFileObjectId = objects.push(
      `<< /Length ${analyticsPdfFont.bytes.length} ` +
      `/Length1 ${analyticsPdfFont.bytes.length} >>\n` +
      `stream\n${fontBytes}\nendstream`,
    )
    const fontDescriptorObjectId = objects.push(
      `<< /Type /FontDescriptor /FontName /${PDF_JAPANESE_FONT_NAME} ` +
      '/Flags 32 /FontBBox [-44 -279 984 880] /ItalicAngle 0 ' +
      '/Ascent 880 /Descent -120 /CapHeight 733 /StemV 80 ' +
      `/FontFile2 ${fontFileObjectId} 0 R >>`,
    )
    const descendantFontObjectId = objects.push(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${PDF_JAPANESE_FONT_NAME} ` +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ' +
      `/FontDescriptor ${fontDescriptorObjectId} 0 R /CIDToGIDMap /Identity ` +
      `/DW 1000 /W [1 [${analyticsPdfFont.asciiWidths.join(' ')}]] >>`,
    )
    const toUnicode = createAnalyticsPdfToUnicodeCMap()
    const toUnicodeObjectId = objects.push(
      `<< /Length ${Buffer.byteLength(toUnicode, 'latin1')} >>\n` +
      `stream\n${toUnicode}\nendstream`,
    )
    fontObjectId = objects.push(
      `<< /Type /Font /Subtype /Type0 /BaseFont /${PDF_JAPANESE_FONT_NAME} ` +
      `/Encoding /Identity-H /DescendantFonts [${descendantFontObjectId} 0 R] ` +
      `/ToUnicode ${toUnicodeObjectId} 0 R >>`,
    )
  } else {
    fontObjectId = objects.push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    )
  }
  const fallbackCharacters = new Set(lines.flatMap((runs) =>
    runs.flatMap((run) => run.font === 'fallback' ? [...run.text] : [])
  ))
  const fallbackFontObjectId = fallbackCharacters.size === 0
    ? undefined
    : pushAnalyticsPdfFallbackFont(objects, fallbackCharacters)
  const fontResources = `/F1 ${fontObjectId} 0 R` +
    (fallbackFontObjectId === undefined ? '' : ` /F2 ${fallbackFontObjectId} 0 R`)
  const pageObjectIds: number[] = []
  for (const page of pageLines) {
    const content = createPdfPageContent(page, exportLocale, pageSize.height)
    const contentObjectId = objects.push(
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    )
    const pageObjectId = objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageSize.width} ${pageSize.height}] ` +
      `/Resources << /Font << ${fontResources} >> >> ` +
      `/Contents ${contentObjectId} 0 R >>`,
    )
    pageObjectIds.push(pageObjectId)
  }
  const documentLanguage = exportLocale === 'ja' ? 'ja-JP' : 'en-US'
  objects[0] = `<< /Type /Catalog /Pages 2 0 R /Lang (${documentLanguage}) >>`
  objects[1] = '<< /Type /Pages ' +
    `/Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] ` +
    `/Count ${pageObjectIds.length} >>`
  let source = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'
  const offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(source, 'latin1'))
    source += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(source, 'latin1')
  source += `xref\n0 ${objects.length + 1}\n`
  source += '0000000000 65535 f \n'
  source += offsets.slice(1).map((offset) =>
    `${String(offset).padStart(10, '0')} 00000 n \n`
  ).join('')
  source += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`
  source += `startxref\n${xrefOffset}\n%%EOF\n`
  return new Uint8Array(Buffer.from(source, 'latin1'))
}

/** Most groups of one widget that an Analytics PDF lists before summarizing the rest. */
const PDF_MAX_GROUPS_PER_WIDGET = 100

/** Indentation of the PDF lines that belong to the line above them. */
const PDF_INDENT = '    '

/**
 * Builds the text lines of an Analytics PDF: title, period, filters, widget values with their
 * group breakdown, and the forecast.
 *
 * @param snapshot - Normalized snapshot.
 * @param locale - Export locale.
 * @param context - Report title, widget definitions, and display names.
 * @returns Unwrapped text lines in reading order.
 */
function createAnalyticsPdfLines(
  snapshot: AnalyticsSnapshot,
  locale: AnalyticsExportLocale,
  context: AnalyticsExportContext,
) {
  const messages = ANALYTICS_EXPORT_MESSAGES[locale]
  const lookup = createAnalyticsExportLabelLookup(messages, context.names)
  const widgetsById = new Map((context.widgets ?? []).map((widget) => [widget.id, widget]))
  const lines = [
    context.title?.trim() || messages.defaultTitle,
    `${messages.period}: ${formatAnalyticsPdfPeriod(snapshot)}`,
    `${messages.asOf}: ${snapshot.asOf}`,
    `${messages.timeZone}: ${snapshot.timeZone}`,
    ...createAnalyticsPdfFilterLines(snapshot.filter, messages, lookup, context.names),
    '',
  ]
  for (const widget of snapshot.widgets) {
    const definition = widgetsById.get(widget.widgetId)
    // A money value is in the Workspace currency the result names (ADR 0126).
    const unit = widget.definition.unit === 'money' ? widget.currency ?? '' : messages.unitLabels[widget.definition.unit]
    const metricLabel = messages.metricLabels[widget.metric]
    const title = definition?.title.trim()
    const name = title && title !== metricLabel ? `${title} (${metricLabel})` : metricLabel
    const value = widget.value === null ? messages.unavailable : String(widget.value)
    lines.push(`${name}: ${value} ${unit}`)
    const groups = widget.groups.slice(0, PDF_MAX_GROUPS_PER_WIDGET)
    for (const group of groups) {
      const label = resolveAnalyticsGroupLabel(definition?.groupBy, group, lookup)
      const groupValue = group.value === null
        ? messages.unavailable
        : widget.metric === 'milestone-trend'
          ? messages.dayShift(group.value)
          : `${group.value} ${unit}`
      lines.push(`${PDF_INDENT}${label}: ${groupValue} (n=${group.sampleSize})`)
    }
    if (widget.groups.length > groups.length) {
      lines.push(`${PDF_INDENT}${messages.moreGroups(widget.groups.length - groups.length)}`)
    }
    // An investment table holds its category breakdown in rows, with every figure of each category.
    if (isAnalyticsInvestmentMetric(widget.metric)) {
      for (const row of widget.rows.slice(0, PDF_MAX_GROUPS_PER_WIDGET)) {
        lines.push(`${PDF_INDENT}${formatInvestmentPdfRow(row, messages, lookup, widget.currency)}`)
      }
    }
  }
  lines.push(
    '',
    `${messages.forecastP85}: ${snapshot.forecast.p85 ?? messages.unavailable}`,
    `${messages.risk}: ${messages.riskLabels[snapshot.forecast.risk]}`,
  )
  return lines
}

/**
 * Formats one category row of an investment table for the PDF.
 *
 * @param row - Investment table row.
 * @param messages - Localized export messages.
 * @param lookup - Group label lookup.
 * @param currency - Workspace currency of the cost figure, when known.
 * @returns `<category> (<group>): <hours> · <person-months> · <share> · <cost>`, with a missing figure shown as unavailable.
 */
function formatInvestmentPdfRow(
  row: AnalyticsTableRow,
  messages: AnalyticsExportMessages,
  lookup: AnalyticsGroupLabelLookup,
  currency: string | undefined,
) {
  const figure = (value: AnalyticsTableRow['values'][string] | undefined, unit: string) =>
    typeof value === 'number' ? `${value} ${unit}`.trim() : messages.unavailable
  const group = typeof row.values.investmentGroup === 'string' ? row.values.investmentGroup : ''
  const category = resolveAnalyticsGroupLabel({ dimension: 'investment-category' }, { key: row.id, label: row.label }, lookup)
  const groupLabel = resolveAnalyticsGroupLabel({ dimension: 'investment-group' }, { key: group, label: group }, lookup)
  return `${category} (${groupLabel}): ${[
    figure(row.values.hours, messages.unitLabels.hours),
    figure(row.values.personMonths, messages.unitLabels['person-months']),
    figure(row.values.share, messages.unitLabels.percent),
    figure(row.values.cost, currency ?? ''),
  ].join(' · ')}`
}

/**
 * Formats the snapshot period as local start and end dates in the snapshot time zone.
 *
 * @param snapshot - Normalized snapshot.
 * @returns `YYYY-MM-DD - YYYY-MM-DD` of the inclusive period start and end.
 */
function formatAnalyticsPdfPeriod(snapshot: AnalyticsSnapshot) {
  const from = Date.parse(snapshot.filter.period.from)
  const to = Math.max(from, Date.parse(snapshot.filter.period.to))
  return `${localDateAt(from, snapshot.timeZone)} - ${localDateAt(to, snapshot.timeZone)}`
}

/**
 * Describes the applied filter with names instead of internal IDs.
 *
 * @param filter - Applied snapshot filter.
 * @param messages - Localized export messages.
 * @param lookup - Group label lookup that holds Team, Project, member, and status names.
 * @param names - Display names, for custom field names.
 * @returns A heading line followed by one indented line per filter, or one line when none is set.
 */
function createAnalyticsPdfFilterLines(
  filter: AnalyticsFilter,
  messages: AnalyticsExportMessages,
  lookup: AnalyticsGroupLabelLookup,
  names: AnalyticsExportNames | undefined,
) {
  const labels = messages.filterLabels
  const describe = (values: readonly string[] | undefined, name: (value: string) => string) =>
    values === undefined || values.length === 0 ? undefined : values.map(name).join(', ')
  const workItemTypeName = (key: string) => {
    const parts = readSearchWorkItemTypeKey(key)
    return resolveAnalyticsGroupLabel(
      { dimension: 'work-item-type' },
      { key, label: parts ? `${parts.teamId} · ${parts.workItemTypeId}` : key },
      lookup,
    )
  }
  const entries: Array<[string, string | undefined]> = [
    [labels.teams, describe(filter.teamIds, (id) => lookup.team?.(id) ?? id)],
    [labels.projects, describe(filter.projectIds, (id) => lookup.project?.(id) ?? id)],
    [labels.assignees, describe(filter.assigneeUserIds, (key) =>
      key === '' ? messages.unset : lookup.member?.(key) ?? key)],
    [labels.statuses, describe(filter.statusCategories, (category) =>
      lookup.statusCategory?.(category) ?? category)],
    [labels.workItemTypes, describe(filter.workItemTypeIds, workItemTypeName)],
    [labels.customFields, describe(
      filter.customFields?.map((condition) => {
        const field = names?.customFields?.get(condition.fieldId) ?? condition.fieldId
        const operator = messages.customFieldOperators[condition.operator]
        return condition.value === undefined
          ? `${field} ${operator}`
          : `${field} ${operator} ${formatAnalyticsFilterValue(condition.value)}`
      }),
      (text) => text,
    )],
    [labels.workItems, filter.workItems === undefined || filter.workItems.length === 0
      ? undefined
      : messages.workItemCount(filter.workItems.length)],
  ]
  const lines = entries.flatMap(([label, value]) =>
    value === undefined ? [] : [`${PDF_INDENT}${label}: ${value}`]
  )
  if (filter.includeArchived) lines.push(`${PDF_INDENT}${labels.includeArchived}`)
  return lines.length === 0
    ? [`${messages.filters}: ${messages.noFilters}`]
    : [`${messages.filters}:`, ...lines]
}

/**
 * Formats a custom field filter value for the PDF.
 *
 * @param value - Filter comparison value.
 * @returns The value, with list values joined by commas.
 */
function formatAnalyticsFilterValue(value: string | number | boolean | readonly string[]) {
  return Array.isArray(value) ? value.join(', ') : String(value)
}

function normalizeAnalyticsQuery(query: unknown): NormalizedAnalyticsQuery {
  if (!isRecord(query)) {
    throw invalid('AnalyticsQueryInvalid', 'Analytics query must be an object.')
  }
  const asOf = normalizeIsoTimestamp(query.asOf, 'Analytics as-of time')
  const timeZone = normalizeTimeZone(query.timeZone, 'Analytics time zone')
  const filter = normalizeFilter(query.filter)
  const widgets = normalizeWidgets(query.widgets)
  const periodFrom = Date.parse(filter.period.from)
  const asOfMilliseconds = Date.parse(asOf)
  if (periodFrom > asOfMilliseconds) {
    throw invalid(
      'AnalyticsPeriodAfterAsOf',
      'Analytics period cannot start after the as-of time.',
    )
  }
  const periodTo = Math.min(Date.parse(filter.period.to), asOfMilliseconds)
  filter.period.to = new Date(periodTo).toISOString()
  const forecastBaseline = query.forecastBaseline === undefined
    ? undefined
    : normalizeDateRange(query.forecastBaseline, 'Analytics forecast baseline')
  const forecastWeighting = readForecastWeighting(query.forecastWeighting)
  // Monday is left out so a Monday query hashes the same as one saved before week starts existed.
  const weekStartDay = readAnalyticsWeekStartDay(query.weekStartDay)
  const normalized: NormalizedAnalyticsQuery = {
    query: {
      filter,
      widgets,
      asOf,
      timeZone,
      ...(weekStartDay === undefined || weekStartDay === DEFAULT_ANALYTICS_WEEK_START_DAY
        ? {}
        : { weekStartDay }),
      ...(forecastBaseline === undefined ? {} : { forecastBaseline }),
      ...(forecastWeighting === undefined ? {} : { forecastWeighting }),
    },
    periodFrom,
    periodTo,
    asOf: asOfMilliseconds,
  }
  validateAnalyticsQueryComplexity(normalized)
  return normalized
}

/** Query の実効期間と生成 calendar point 数をデータ読取前に検証します。 */
function validateAnalyticsQueryComplexity(normalized: NormalizedAnalyticsQuery) {
  const effectivePeriodMilliseconds = normalized.periodTo - normalized.periodFrom
  if (
    effectivePeriodMilliseconds >
      MAX_ANALYTICS_QUERY_PERIOD_DAYS * MILLISECONDS_PER_DAY
  ) {
    throw new AnalyticsError(
      413,
      'AnalyticsQueryPeriodLimitExceeded',
      `Analytics query period cannot exceed ${MAX_ANALYTICS_QUERY_PERIOD_DAYS} days.`,
    )
  }

  const bucketCounts = new Map<'day' | 'week' | 'month', number>()
  const countBuckets = (granularity: 'day' | 'week' | 'month') => {
    const current = bucketCounts.get(granularity)
    if (current !== undefined) return current
    const count = createCalendarBuckets(
      normalized.periodFrom,
      normalized.periodTo,
      normalized.query.timeZone,
      granularity,
      normalized.query.weekStartDay,
    ).length
    bucketCounts.set(granularity, count)
    return count
  }

  let generatedPoints = countBuckets('day')
  for (const widget of normalized.query.widgets) {
    const calendarGranularity =
      widget.groupBy?.dimension === 'week' ||
        widget.groupBy?.dimension === 'month'
        ? widget.groupBy.dimension
        : 'day'
    const calendarGroup = widget.groupBy === undefined ||
      widget.groupBy.dimension === 'day' ||
      widget.groupBy.dimension === 'week' ||
      widget.groupBy.dimension === 'month'
    if (widget.type === 'chart' && calendarGroup) {
      generatedPoints += countBuckets(calendarGranularity)
    }
    if (widget.groupBy !== undefined && calendarGroup) {
      generatedPoints += countBuckets(calendarGranularity)
    }
    if (generatedPoints > MAX_ANALYTICS_GENERATED_POINTS) {
      throw new AnalyticsError(
        413,
        'AnalyticsQueryPointLimitExceeded',
        `Analytics query cannot generate more than ${MAX_ANALYTICS_GENERATED_POINTS} calendar points.`,
      )
    }
  }
}

function normalizeFilter(filter: unknown): AnalyticsFilter {
  if (!isRecord(filter)) {
    throw invalid('AnalyticsFilterInvalid', 'Analytics filter must be an object.')
  }
  return {
    period: normalizeDateRange(filter.period, 'Analytics period'),
    ...normalizeAnalyticsPeriodPreset(filter.periodPreset),
    ...normalizeIdentifierListProperty(filter.teamIds, 'Analytics Team IDs', 'teamIds'),
    ...normalizeIdentifierListProperty(filter.projectIds, 'Analytics Project IDs', 'projectIds'),
    ...normalizeIdentifierListProperty(
      filter.assigneeUserIds,
      'Analytics assignee user IDs',
      'assigneeUserIds',
    ),
    ...normalizeIdentifierListProperty(
      filter.statusCategories,
      'Analytics status categories',
      'statusCategories',
    ),
    ...normalizeAnalyticsWorkItemTypeIds(filter.workItemTypeIds),
    ...(filter.customFields === undefined
      ? {}
      : { customFields: normalizeCustomFieldFilters(filter.customFields) }),
    ...(filter.includeArchived === undefined
      ? {}
      : { includeArchived: readBoolean(filter.includeArchived, 'Analytics includeArchived') }),
    ...normalizeAnalyticsFilterWorkItems(filter.workItems),
  }
}

/**
 * Validates the relative period an Analytics filter was chosen with.
 *
 * @param value - Untrusted `periodPreset` filter value.
 * @returns The property, or an empty object when omitted.
 * @throws AnalyticsError When the value names no period preset.
 */
function normalizeAnalyticsPeriodPreset(value: unknown): Pick<AnalyticsFilter, 'periodPreset'> {
  if (value === undefined) return {}
  if (!isWorkspaceCalendarPeriodPreset(value)) {
    throw invalid('AnalyticsPeriodPresetInvalid', 'Analytics period preset is not supported.')
  }
  return { periodPreset: value }
}

/**
 * Validates the day an Analytics query starts its week buckets on.
 *
 * @param value - Untrusted `weekStartDay` query value.
 * @returns The day, or undefined when omitted (Monday).
 * @throws AnalyticsError When the value is not an integer from 0 to 6.
 */
function readAnalyticsWeekStartDay(value: unknown): WorkspaceWeekStartDay | undefined {
  if (value === undefined) return undefined
  if (!isWorkspaceWeekStartDay(value)) {
    throw invalid('AnalyticsWeekStartDayInvalid', 'Analytics week start day must be an integer from 0 to 6.')
  }
  return value
}

/**
 * Re-resolves a saved report's relative period for one run.
 *
 * A filter without `periodPreset` keeps its fixed dates. Otherwise "today" is the `asOf` date in
 * the report time zone, the period follows the Workspace week start and fiscal year start, and it
 * covers whole local days from the first day's start to the last day's end. The query later clips
 * the end to `asOf`.
 *
 * @param filter - Saved report filter.
 * @param asOf - ISO instant the report runs at.
 * @param timeZone - IANA time zone of the report.
 * @param calendar - Workspace fiscal year start month and week start day.
 * @returns A copy of the filter whose `period` covers the preset on that day.
 * @throws AnalyticsError When `asOf` or the time zone is invalid.
 */
export function resolveAnalyticsReportFilterPeriod(
  filter: AnalyticsFilter,
  asOf: string,
  timeZone: string,
  calendar: Pick<WorkspaceCalendarSettings, 'fiscalYearStartMonth' | 'weekStartDay'>,
): AnalyticsFilter {
  const resolved = structuredClone(filter)
  if (resolved.periodPreset === undefined) return resolved
  const asOfInstant = normalizeIsoTimestamp(asOf, 'Analytics as-of time')
  const zone = normalizeTimeZone(timeZone, 'Analytics time zone')
  const range = resolveWorkspaceCalendarPeriod(
    resolved.periodPreset,
    toWorkspaceLocalDate(asOfInstant, zone),
    calendar,
  )
  resolved.period = {
    from: new Date(localCalendarDateStartAt(range.from, zone, 0)).toISOString(),
    to: new Date(localCalendarDateStartAt(range.to, zone, 1) - 1).toISOString(),
  }
  return resolved
}

/**
 * Finds the first instant of a local calendar date, or of a day some days after it.
 *
 * The day can start after midnight where clocks jump forward at midnight, so the first instant
 * whose local date is the target is searched for, the same boundary the Web presets use.
 *
 * @param date - Local `YYYY-MM-DD` date.
 * @param timeZone - IANA time zone the date is read in.
 * @param dayOffset - Days to move from the date before taking its start.
 * @returns Epoch milliseconds of the first instant of that local date.
 */
function localCalendarDateStartAt(date: string, timeZone: string, dayOffset: number) {
  const [year, month, day] = date.split('-').map(Number)
  const localDate = toPseudoUtcDate(year!, month!, day!)
  localDate.setUTCDate(localDate.getUTCDate() + dayOffset)
  const target = localDate.toISOString().slice(0, 10)
  // UTC offsets stay within ±18 hours, so the day starts inside this window.
  let before = localDate.getTime() - 18 * MILLISECONDS_PER_HOUR
  let atOrAfter = localDate.getTime() + 18 * MILLISECONDS_PER_HOUR
  while (atOrAfter - before > 1) {
    const middle = Math.floor((before + atOrAfter) / 2)
    if (localDateAt(middle, timeZone) < target) before = middle
    else atOrAfter = middle
  }
  return atOrAfter
}

/**
 * Normalizes the Work Item allowlist of an Analytics filter into a sorted, de-duplicated list.
 *
 * @param value - Untrusted `workItems` filter value.
 * @returns The normalized property, or an empty object when omitted.
 */
function normalizeAnalyticsFilterWorkItems(
  value: unknown,
): Partial<Pick<AnalyticsFilter, 'workItems'>> {
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw invalid('AnalyticsFilterInvalid', 'Analytics Work Items must be an array.')
  }
  if (value.length > MAX_ANALYTICS_FILTER_WORK_ITEMS) {
    throw invalid(
      'AnalyticsFilterInvalid',
      `Analytics Work Items cannot list more than ${MAX_ANALYTICS_FILTER_WORK_ITEMS} entries.`,
    )
  }
  const unique = new Map<string, AnalyticsWorkItemReference>()
  for (const candidate of value) {
    if (!isRecord(candidate)) {
      throw invalid('AnalyticsFilterInvalid', 'Analytics Work Item reference must be an object.')
    }
    const reference = {
      teamId: readIdentifier(candidate.teamId, 'Analytics Work Item Team ID'),
      workItemId: readIdentifier(candidate.workItemId, 'Analytics Work Item ID'),
    }
    unique.set(workItemKey(reference.teamId, reference.workItemId), reference)
  }
  return {
    workItems: [...unique.values()].sort((left, right) =>
      left.teamId.localeCompare(right.teamId) || left.workItemId.localeCompare(right.workItemId)
    ),
  }
}

/**
 * Returns whether a Work Item passes the optional Work Item allowlist of a filter.
 *
 * @param filter - Analytics filter.
 * @param teamId - Owning Team ID.
 * @param workItemId - Work Item ID.
 * @returns Whether the filter has no allowlist or lists the Work Item.
 */
export function analyticsFilterIncludesWorkItem(
  filter: Pick<AnalyticsFilter, 'workItems'>,
  teamId: string,
  workItemId: string,
) {
  if (filter.workItems === undefined) return true
  let keys = analyticsFilterWorkItemKeyCache.get(filter.workItems)
  if (!keys) {
    keys = new Set(filter.workItems.map((reference) =>
      workItemKey(reference.teamId, reference.workItemId)
    ))
    analyticsFilterWorkItemKeyCache.set(filter.workItems, keys)
  }
  return keys.has(workItemKey(teamId, workItemId))
}

/**
 * Selects the Work Items whose audit history can change an Analytics result for a period.
 *
 * Every canonical Work Item mutation writes its audit event in the same transaction and sets
 * `updatedAt` to the event time. A Work Item last updated before the period start therefore has
 * no completion, `started` transition, or Project scope change inside the period, and its state at
 * every evaluation point from the period start through `asOf` equals its current canonical row.
 * The engine gives the same metric values for it with or without its history, so callers only
 * need to read the entity timelines of the returned Work Items.
 *
 * @param workItems - Canonical Work Items that passed the current ACL.
 * @param periodFrom - Normalized ISO start of the query period.
 * @returns The Work Items updated at or after the period start, or all of them when either
 * instant cannot be parsed.
 */
export function selectAnalyticsWorkItemsRequiringHistory<
  T extends Pick<CanonicalWorkItem, 'updatedAt'>,
>(workItems: readonly T[], periodFrom: string): T[] {
  const historyFrom = Date.parse(periodFrom)
  if (!Number.isFinite(historyFrom)) return [...workItems]
  return workItems.filter((workItem) => {
    const updatedAt = Date.parse(workItem.updatedAt)
    return !Number.isFinite(updatedAt) || updatedAt >= historyFrom
  })
}

/** Work Item key sets of filter allowlists, so per-bucket filtering stays a set lookup. */
const analyticsFilterWorkItemKeyCache = new WeakMap<readonly AnalyticsWorkItemReference[], Set<string>>()

/** Normalizes Team-qualified Work Item Type keys used by Analytics filters. */
function normalizeAnalyticsWorkItemTypeIds(
  value: unknown,
): Partial<Pick<AnalyticsFilter, 'workItemTypeIds'>> {
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw invalid('AnalyticsFilterInvalid', 'Analytics Work Item Type IDs must be an array.')
  }
  const values = [...new Set(value.map((candidate) => {
    if (typeof candidate !== 'string') {
      throw invalid('AnalyticsFilterInvalid', 'Analytics Work Item Type ID is invalid.')
    }
    const normalized = candidate.trim()
    if (
      normalized.length === 0 ||
      normalized.length > 512 ||
      readSearchWorkItemTypeKey(normalized) === undefined
    ) {
      throw invalid(
        'AnalyticsFilterInvalid',
        'Analytics Work Item Type IDs must be Team-qualified.',
      )
    }
    return normalized
  }))].sort()
  return { workItemTypeIds: values }
}

function normalizeIdentifierListProperty(
  value: unknown,
  label: string,
  property: 'teamIds' | 'projectIds' | 'assigneeUserIds' | 'statusCategories' | 'workItemTypeIds',
): Partial<Pick<
  AnalyticsFilter,
  'teamIds' | 'projectIds' | 'assigneeUserIds' | 'statusCategories' | 'workItemTypeIds'
>> {
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw invalid('AnalyticsFilterInvalid', `${label} must be an array.`)
  }
  const values = [...new Set(value.map((item) => readIdentifier(item, label)))].sort()
  return { [property]: values }
}

function normalizeCustomFieldFilters(value: unknown): AnalyticsCustomFieldFilter[] {
  if (!Array.isArray(value)) {
    throw invalid('AnalyticsFilterInvalid', 'Analytics custom field filters must be an array.')
  }
  return value.map((candidate) => {
    if (!isRecord(candidate)) {
      throw invalid(
        'AnalyticsFilterInvalid',
        'Each Analytics custom field filter must be an object.',
      )
    }
    const operator = candidate.operator
    if (
      operator !== 'equals' &&
      operator !== 'not-equals' &&
      operator !== 'contains' &&
      operator !== 'greater-than' &&
      operator !== 'greater-than-or-equal' &&
      operator !== 'less-than' &&
      operator !== 'less-than-or-equal' &&
      operator !== 'is-empty' &&
      operator !== 'is-not-empty'
    ) {
      throw invalid(
        'AnalyticsFilterInvalid',
        'Analytics custom field filter operator is invalid.',
      )
    }
    const fieldId = readIdentifier(candidate.fieldId, 'Analytics custom field ID')
    if (operator !== 'is-empty' && operator !== 'is-not-empty' && candidate.value === undefined) {
      throw invalid(
        'AnalyticsFilterInvalid',
        'Analytics custom field filter value is required for this operator.',
      )
    }
    if (candidate.value !== undefined && !isCustomFieldFilterValue(candidate.value)) {
      throw invalid(
        'AnalyticsFilterInvalid',
        'Analytics custom field filter value is invalid.',
      )
    }
    return {
      fieldId,
      operator,
      ...(candidate.value === undefined ? {} : { value: structuredClone(candidate.value) }),
    }
  })
}

function normalizeWidgets(value: unknown): AnalyticsWidget[] {
  if (!Array.isArray(value)) {
    throw invalid('AnalyticsWidgetsInvalid', 'Analytics widgets must be an array.')
  }
  if (value.length > 50) {
    throw invalid('AnalyticsWidgetsInvalid', 'Analytics reports cannot contain more than 50 widgets.')
  }
  const ids = new Set<string>()
  return value.map((candidate) => {
    if (!isRecord(candidate)) {
      throw invalid('AnalyticsWidgetInvalid', 'Each Analytics widget must be an object.')
    }
    const id = readIdentifier(candidate.id, 'Analytics widget ID')
    if (ids.has(id)) {
      throw invalid('AnalyticsWidgetDuplicate', 'Analytics widget IDs must be unique.')
    }
    ids.add(id)
    const title = readText(candidate.title, 'Analytics widget title', 200)
    const type = candidate.type
    if (type !== 'metric' && type !== 'chart' && type !== 'table') {
      throw invalid('AnalyticsWidgetInvalid', 'Analytics widget type is invalid.')
    }
    const metric = readMetricKey(candidate.metric)
    const visualization = candidate.visualization
    if (visualization !== undefined && !isAnalyticsVisualization(visualization)) {
      throw invalid('AnalyticsWidgetInvalid', 'Analytics widget visualization is invalid.')
    }
    const size = candidate.size
    if (size !== undefined && size !== 'small' && size !== 'medium' && size !== 'large') {
      throw invalid('AnalyticsWidgetInvalid', 'Analytics widget size is invalid.')
    }
    const groupBy = candidate.groupBy === undefined
      ? undefined
      : normalizeGroupBy(candidate.groupBy)
    if (
      metric === 'milestone-trend' &&
      groupBy !== undefined &&
      groupBy.dimension !== 'day' &&
      groupBy.dimension !== 'week' &&
      groupBy.dimension !== 'month'
    ) {
      throw invalid(
        'AnalyticsGroupByInvalid',
        'Milestone trend widgets group by Milestone and accept only a day, week, or month bucket.',
      )
    }
    if (
      isAnalyticsEarnedValueMetric(metric) &&
      (
        (groupBy !== undefined && groupBy.dimension !== 'team' && groupBy.dimension !== 'project') ||
        (type === 'chart' && groupBy === undefined)
      )
    ) {
      throw invalid(
        'AnalyticsGroupByInvalid',
        'Earned value widgets are measured at the as-of date, so they group only by Team or Project and a chart must group by one of them.',
      )
    }
    if (
      isAnalyticsInvestmentMetric(metric) &&
      (
        (
          groupBy !== undefined &&
          groupBy.dimension !== 'investment-category' &&
          groupBy.dimension !== 'investment-group' &&
          (groupBy.dimension !== 'team' || metric === 'investment-share')
        ) ||
        (type === 'chart' && groupBy === undefined)
      )
    ) {
      throw invalid(
        'AnalyticsGroupByInvalid',
        'Investment widgets group only by investment category, accounting group, or (except the share) Team, and a chart must group by one of them.',
      )
    }
    if (
      (groupBy?.dimension === 'investment-category' || groupBy?.dimension === 'investment-group') &&
      !isAnalyticsInvestmentMetric(metric)
    ) {
      throw invalid(
        'AnalyticsGroupByInvalid',
        'Only investment widgets group by investment category or accounting group.',
      )
    }
    if (groupBy?.dimension === 'phase' && metric !== 'status-time') {
      throw invalid(
        'AnalyticsGroupByInvalid',
        'Only time in status widgets group by work phase.',
      )
    }
    if (groupBy?.dimension === 'model' && !isAnalyticsAgentTelemetryMetric(metric)) {
      throw invalid(
        'AnalyticsGroupByInvalid',
        'Only Agent tokens and Agent estimated cost widgets group by model.',
      )
    }
    const slaTargetHours = candidate.slaTargetHours === undefined
      ? undefined
      : readPositiveNumber(candidate.slaTargetHours, 'Analytics SLA target hours')
    const weighting = readWidgetWeighting(candidate.weighting, metric)
    const aggregation = readWidgetAggregation(candidate.aggregation, metric)
    return {
      id,
      type,
      title,
      metric,
      ...(visualization === undefined ? {} : { visualization }),
      ...(size === undefined ? {} : { size }),
      ...(groupBy === undefined ? {} : { groupBy }),
      ...(slaTargetHours === undefined ? {} : { slaTargetHours }),
      ...(weighting === undefined ? {} : { weighting }),
      ...(aggregation === undefined ? {} : { aggregation }),
    }
  })
}

/**
 * Reads the optional aggregation of a widget, which only the Work Item cost metrics accept (ADR 0126).
 *
 * @param value - Untrusted aggregation.
 * @param metric - Metric of the widget.
 * @returns The aggregation, or `undefined` when omitted.
 */
function readWidgetAggregation(value: unknown, metric: AnalyticsMetricKey): AnalyticsAggregation | undefined {
  if (value === undefined) return undefined
  if (value !== 'mean' && value !== 'median') {
    throw invalid('AnalyticsWidgetInvalid', 'Analytics widget aggregation must be mean or median.')
  }
  if (!isAnalyticsWorkItemCostMetric(metric)) {
    throw invalid('AnalyticsWidgetInvalid', 'Only Work Item cost widgets accept an aggregation.')
  }
  return value
}

/**
 * Returns whether a value is a supported chart visualization.
 *
 * @param value - Untrusted visualization.
 * @returns Whether the value is a supported visualization.
 */
function isAnalyticsVisualization(value: unknown): value is AnalyticsVisualization {
  return value === 'line' ||
    value === 'bar' ||
    value === 'area' ||
    value === 'burndown' ||
    value === 'burnup'
}

/**
 * Returns whether a metric is evaluated from the state at each bucket end.
 *
 * @param metric - Metric key.
 * @returns Whether chart buckets rebuild facts at their own evaluation instant.
 */
function isAnalyticsStateMetric(metric: AnalyticsMetricKey) {
  return metric === 'wip' ||
    metric === 'overdue' ||
    metric === 'remaining-scope' ||
    metric === 'cumulative-flow'
}

function normalizeGroupBy(value: unknown): AnalyticsGroupBy {
  if (!isRecord(value)) {
    throw invalid('AnalyticsGroupByInvalid', 'Analytics group-by must be an object.')
  }
  const dimension = value.dimension
  if (
    dimension !== 'day' &&
    dimension !== 'week' &&
    dimension !== 'month' &&
    dimension !== 'team' &&
    dimension !== 'project' &&
    dimension !== 'assignee' &&
    dimension !== 'status' &&
    dimension !== 'work-item-type' &&
    dimension !== 'priority' &&
    dimension !== 'cycle' &&
    dimension !== 'milestone' &&
    dimension !== 'phase' &&
    dimension !== 'model' &&
    dimension !== 'investment-category' &&
    dimension !== 'investment-group' &&
    dimension !== 'custom-field'
  ) {
    throw invalid('AnalyticsGroupByInvalid', 'Analytics group-by dimension is invalid.')
  }
  if (dimension === 'custom-field') {
    return {
      dimension,
      customFieldId: readIdentifier(value.customFieldId, 'Analytics custom field group ID'),
    }
  }
  return { dimension }
}

function normalizeDateRange(value: unknown, label: string): AnalyticsDateRange {
  if (!isRecord(value)) {
    throw invalid('AnalyticsDateRangeInvalid', `${label} must be an object.`)
  }
  const from = normalizeIsoTimestamp(value.from, `${label} start`)
  const to = normalizeIsoTimestamp(value.to, `${label} end`)
  if (Date.parse(from) > Date.parse(to)) {
    throw invalid('AnalyticsDateRangeInvalid', `${label} start cannot be after its end.`)
  }
  return { from, to }
}

/**
 * Indexes canonical audit events by the authorized Work Item key.
 *
 * @param workItems Canonical Work Items authorized for the Analytics query.
 * @param events Audit events read for the query.
 * @returns A mutable event list for every authorized Work Item key.
 * @throws When duplicate event IDs have conflicting payloads.
 */
function indexAuthorizedEvents(
  workItems: readonly CanonicalWorkItem[],
  events: readonly AnalyticsHistoryEvent[],
) {
  const byCanonicalEntityId = new Map<string, string>()
  const result = new Map<string, AnalyticsHistoryEvent[]>()
  for (const item of workItems) {
    const key = workItemKey(item.teamId, item.id)
    const entityId = `team/${item.teamId}/issue/${item.id}`
    byCanonicalEntityId.set(entityId, key)
    result.set(key, [])
  }

  for (const event of events) {
    if (
      event.entityType !== 'work-item' ||
      event.entity.type !== 'work-item' ||
      event.entityId !== event.entity.id ||
      !isWorkItemSelfTargetedEvent(event)
    ) continue
    const key = byCanonicalEntityId.get(event.entityId)
    if (key) result.get(key)?.push(event)
  }

  for (const itemEvents of result.values()) {
    itemEvents.sort(compareAuditEvents)
    const unique = new Map<string, AnalyticsHistoryEvent>()
    for (const event of itemEvents) {
      const current = unique.get(event.eventId)
      if (current && canonicalJson(current) !== canonicalJson(event)) {
        throw invalid(
          'AnalyticsEventConflict',
          'Analytics event input contains conflicting payloads for one event ID.',
        )
      }
      if (!current) unique.set(event.eventId, event)
    }
    itemEvents.splice(0, itemEvents.length, ...unique.values())
  }
  return result
}

/**
 * Checks whether an audit event describes the Work Item itself rather than an item attached to it.
 *
 * Context items, comments, files, and approvals share the Work Item entity timeline but target
 * their own records, and their `title` or `state` changes must not rewind the Work Item.
 *
 * @param event Audit event on a Work Item entity timeline.
 * @returns True when the event targets the same Work Item as its entity.
 */
function isWorkItemSelfTargetedEvent(event: AnalyticsHistoryEvent) {
  return event.targetType === 'work-item' &&
    event.target.type === 'work-item' &&
    event.targetId === event.target.id &&
    event.targetId === event.entityId
}

/**
 * Selects the authorized Work Items that match a query filter at its as-of instant, the same rule
 * the engine applies before it computes a metric. The API uses it to read Agent Run usage only for
 * the Work Items a report counts.
 *
 * @param input - Authorized Work Items and events, the readable Project IDs, and the normalized
 *   filter and as-of instant of the query.
 * @returns The matching Work Items in input order.
 */
export function selectAnalyticsWorkItemsMatchingFilter(input: {
  /** Authorized canonical Work Items. */
  workItems: readonly CanonicalWorkItem[]
  /** Events of those Work Items. */
  events: readonly AnalyticsHistoryEvent[]
  /** Project IDs the viewer may read. */
  authorizedProjectIds: ReadonlySet<string>
  /** Normalized query filter. */
  filter: AnalyticsFilter
  /** As-of instant, ISO 8601. */
  asOf: string
}): CanonicalWorkItem[] {
  const asOf = Date.parse(input.asOf)
  const authorizedProjectIds = normalizeAuthorizedProjectIds(input.authorizedProjectIds)
  const eventsByWorkItem = indexAuthorizedEvents(input.workItems, input.events)
  return input.workItems.filter((item) => {
    const fact = createFact(item, eventsByWorkItem.get(workItemKey(item.teamId, item.id)) ?? [], asOf)
    return fact !== undefined &&
      (fact.state.assignedProjectId === undefined || authorizedProjectIds.has(fact.state.assignedProjectId)) &&
      matchesAnalyticsFilter(fact.state, input.filter, asOf)
  })
}

/**
 * Selects the authorized Work Items that match a query filter and whose latest effective completion
 * falls in the query period, the Work Items whose costs the Work Item cost metrics summarize (ADR 0126).
 *
 * @param input - Authorized Work Items, their events, readable Projects, the normalized filter, and
 *   the as-of time.
 * @returns The Work Items completed in the period, in input order.
 */
export function selectAnalyticsWorkItemsCompletedInPeriod(input: {
  /** Authorized canonical Work Items. */
  workItems: readonly CanonicalWorkItem[]
  /** Events of those Work Items. */
  events: readonly AnalyticsHistoryEvent[]
  /** Project IDs the viewer may read. */
  authorizedProjectIds: ReadonlySet<string>
  /** Normalized query filter. */
  filter: AnalyticsFilter
  /** As-of instant, ISO 8601. */
  asOf: string
}): CanonicalWorkItem[] {
  const asOf = Date.parse(input.asOf)
  const from = Date.parse(input.filter.period.from)
  const to = Math.min(Date.parse(input.filter.period.to), asOf)
  const authorizedProjectIds = normalizeAuthorizedProjectIds(input.authorizedProjectIds)
  const eventsByWorkItem = indexAuthorizedEvents(input.workItems, input.events)
  return input.workItems.filter((item) => {
    const fact = createFact(item, eventsByWorkItem.get(workItemKey(item.teamId, item.id)) ?? [], asOf)
    return fact !== undefined &&
      fact.completionAt !== undefined &&
      fact.completionAt >= from &&
      fact.completionAt <= to &&
      (fact.state.assignedProjectId === undefined || authorizedProjectIds.has(fact.state.assignedProjectId)) &&
      matchesAnalyticsFilter(fact.state, input.filter, asOf)
  })
}

function createFilteredFacts(
  workItems: readonly CanonicalWorkItem[],
  eventsByWorkItem: ReadonlyMap<string, readonly AnalyticsHistoryEvent[]>,
  normalized: NormalizedAnalyticsQuery,
  authorizedProjectIds: ReadonlySet<string>,
) {
  const facts: AnalyticsWorkItemFact[] = []
  for (const item of workItems) {
    const events = eventsByWorkItem.get(workItemKey(item.teamId, item.id)) ?? []
    const fact = createFact(item, events, normalized.asOf)
    if (
      fact &&
      (
        fact.state.assignedProjectId === undefined ||
        authorizedProjectIds.has(fact.state.assignedProjectId)
      ) &&
      matchesAnalyticsFilter(fact.state, normalized.query.filter, normalized.asOf)
    ) {
      facts.push(fact)
    }
  }
  return facts.sort((left, right) =>
    left.state.teamId.localeCompare(right.state.teamId) ||
    left.state.id.localeCompare(right.state.id)
  )
}

function createFact(
  item: CanonicalWorkItem,
  events: readonly AnalyticsHistoryEvent[],
  asOf: number,
): AnalyticsWorkItemFact | undefined {
  const createdAt = Date.parse(item.createdAt)
  if (!Number.isFinite(createdAt) || createdAt > asOf) return undefined
  const state = createCurrentAnalyticsState(item)
  const laterEvents = events
    .filter((event) => Date.parse(event.occurredAt) > asOf)
    .sort((left, right) => compareAuditEvents(right, left))
  for (const event of laterEvents) {
    rewindStateChanges(state, event.changes)
  }
  if (Date.parse(state.createdAt) > asOf) return undefined

  const statusTransitions = events
    .flatMap((event) => createStatusTransitions(event))
    .filter((transition) => transition.occurredAt <= asOf)
    .sort((left, right) =>
      left.occurredAt - right.occurredAt ||
      left.event.eventId.localeCompare(right.event.eventId)
    )
  const scopeChanges = events
    .flatMap((event) => createScopeChanges(event))
    .filter((change) => change.occurredAt <= asOf)
    .sort((left, right) =>
      left.occurredAt - right.occurredAt ||
      left.event.eventId.localeCompare(right.event.eventId)
    )
  let completionAt: number | undefined
  let cycleHours: number | undefined
  let leadHours: number | undefined
  if (state.statusCategory === 'completed') {
    const completionTransitions = statusTransitions.filter(
      (transition) => transition.after === 'completed',
    )
    const completion = completionTransitions.at(-1)
    if (completion) {
      const effectiveCompletionAt = completion.occurredAt
      completionAt = effectiveCompletionAt
      leadHours = nonNegativeHours(effectiveCompletionAt - createdAt)
      const previousCompletionAt = completionTransitions.length > 1
        ? completionTransitions.at(-2)?.occurredAt
        : undefined
      const started = statusTransitions
        .filter((transition) =>
          transition.after === 'started' &&
          transition.occurredAt <= effectiveCompletionAt &&
          (previousCompletionAt === undefined || transition.occurredAt > previousCompletionAt)
        )
        .at(-1)
      if (started) {
        cycleHours = nonNegativeHours(effectiveCompletionAt - started.occurredAt)
      }
    }
  }
  return {
    state,
    stateAsOf: asOf,
    events: [...events],
    createdAt,
    ...(completionAt === undefined ? {} : { completionAt }),
    ...(cycleHours === undefined ? {} : { cycleHours }),
    ...(leadHours === undefined ? {} : { leadHours }),
    scopeChanges,
  }
}

function createCurrentAnalyticsState(item: CanonicalWorkItem): AnalyticsWorkItemState {
  return {
    id: item.id,
    teamId: item.teamId,
    title: item.title,
    ...(item.assignedProjectId === undefined
      ? {}
      : { assignedProjectId: item.assignedProjectId }),
    assigneeUserId: item.assigneeUserId,
    workItemTypeId: item.workItemTypeId ?? DEFAULT_WORK_ITEM_TYPE_ID,
    statusCategory: item.statusCategory,
    workflowStatusId: item.workflowStatusId,
    priority: item.priority,
    customFieldValues: structuredClone(item.customFieldValues),
    dueDate: item.dueDate,
    ...(item.schedule.plannedEffortMinutes === undefined
      ? {}
      : { plannedEffortMinutes: item.schedule.plannedEffortMinutes }),
    ...(item.remainingEffortMinutes === undefined
      ? {}
      : { recordedRemainingEffortMinutes: item.remainingEffortMinutes }),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.archivedAt === undefined ? {} : { archivedAt: item.archivedAt }),
  }
}

/**
 * Derives the remaining effort of a reconstructed analytics state.
 *
 * Derived after the state is rewound to `asOf`, so the status, estimate, and recorded remaining
 * effort all describe the same moment.
 *
 * @param state - Analytics state at `asOf`.
 * @returns Remaining minutes, when known.
 */
function deriveAnalyticsRemainingEffortMinutes(state: AnalyticsWorkItemState): number | undefined {
  return deriveWorkItemRemainingEffortMinutes({
    statusCategory: state.statusCategory,
    schedule: state.plannedEffortMinutes === undefined ? {} : { plannedEffortMinutes: state.plannedEffortMinutes },
    ...(state.recordedRemainingEffortMinutes === undefined
      ? {}
      : { remainingEffortMinutes: state.recordedRemainingEffortMinutes }),
  })
}

function rewindStateChanges(
  state: AnalyticsWorkItemState,
  changes: readonly AuditFieldChange[],
) {
  const hasCustomFieldChildChange = changes.some((change) =>
    normalizeAnalyticsFieldPath(change.field)?.startsWith('customFieldValues.') === true
  )
  for (const change of [...changes].reverse()) {
    if (
      normalizeAnalyticsFieldPath(change.field) === 'customFieldValues' &&
      change.before === undefined &&
      hasCustomFieldChildChange
    ) {
      continue
    }
    rewindStateChange(state, change)
  }
}

function rewindStateChange(state: AnalyticsWorkItemState, change: AuditFieldChange) {
  if (change.redacted) return
  const field = normalizeAnalyticsFieldPath(change.field)
  if (!field) return
  setAnalyticsStateField(state, field, change.before)
}

function setAnalyticsStateField(
  state: AnalyticsWorkItemState,
  field: string,
  value: AuditValue | undefined,
) {
  if (field.startsWith('customFieldValues.')) {
    const fieldId = field.slice('customFieldValues.'.length)
    if (!fieldId) return
    if (value === undefined || value === null) {
      delete state.customFieldValues[fieldId]
    } else if (isCanonicalCustomFieldValue(value)) {
      state.customFieldValues[fieldId] = structuredClone(value)
    }
    return
  }
  if (field === 'customFieldValues') {
    state.customFieldValues = readCustomFieldValues(value)
    return
  }
  if (field === 'assignedProjectId' || field === 'archivedAt') {
    if (typeof value === 'string' && value.length > 0) {
      state[field] = value
    } else {
      delete state[field]
    }
    return
  }
  if (field === 'schedule') {
    // Only the estimate of the schedule feeds analytics; dates come from `dueDate`.
    const plannedEffortMinutes = isRecord(value) ? value.plannedEffortMinutes : undefined
    if (isWorkItemEffortMinutes(plannedEffortMinutes)) {
      state.plannedEffortMinutes = plannedEffortMinutes
    } else {
      delete state.plannedEffortMinutes
    }
    return
  }
  if (field === 'remainingEffortMinutes') {
    if (isWorkItemEffortMinutes(value)) {
      state.recordedRemainingEffortMinutes = value
    } else {
      delete state.recordedRemainingEffortMinutes
    }
    return
  }
  if (field === 'workItemTypeId') {
    state.workItemTypeId = typeof value === 'string' && value.length > 0
      ? value
      : DEFAULT_WORK_ITEM_TYPE_ID
    return
  }
  if (
    field === 'title' ||
    field === 'assigneeUserId' ||
    field === 'statusCategory' ||
    field === 'workflowStatusId' ||
    field === 'priority' ||
    field === 'dueDate' ||
    field === 'createdAt' ||
    field === 'updatedAt'
  ) {
    if (typeof value === 'string') state[field] = value
  }
}

function createStatusTransitions(event: AnalyticsHistoryEvent): AnalyticsStatusTransition[] {
  const occurredAt = Date.parse(event.occurredAt)
  if (!Number.isFinite(occurredAt)) return []
  return event.changes.flatMap((change) => {
    if (change.redacted) return []
    if (normalizeAnalyticsFieldPath(change.field) !== 'statusCategory') return []
    const before = typeof change.before === 'string' ? change.before : undefined
    const after = typeof change.after === 'string' ? change.after : undefined
    if (before === after) return []
    return [{
      event,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
      occurredAt,
    }]
  })
}

function createScopeChanges(event: AnalyticsHistoryEvent): AnalyticsScopeChange[] {
  const occurredAt = Date.parse(event.occurredAt)
  if (!Number.isFinite(occurredAt)) return []
  return event.changes.flatMap((change) => {
    if (change.redacted) return []
    if (normalizeAnalyticsFieldPath(change.field) !== 'assignedProjectId') return []
    const before = typeof change.before === 'string' ? change.before : undefined
    const after = typeof change.after === 'string' ? change.after : undefined
    if (before === after) return []
    return [{
      event,
      occurredAt,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    }]
  })
}

function matchesAnalyticsFilter(
  state: AnalyticsWorkItemState,
  filter: AnalyticsFilter,
  asOf: number,
) {
  if (!filter.includeArchived && state.archivedAt !== undefined) {
    const archivedAt = Date.parse(state.archivedAt)
    if (!Number.isFinite(archivedAt) || archivedAt <= asOf) return false
  }
  if (filter.teamIds && !filter.teamIds.includes(state.teamId)) return false
  if (!analyticsFilterIncludesWorkItem(filter, state.teamId, state.id)) return false
  if (
    filter.projectIds &&
    (state.assignedProjectId === undefined || !filter.projectIds.includes(state.assignedProjectId))
  ) return false
  if (filter.assigneeUserIds && !filter.assigneeUserIds.includes(state.assigneeUserId)) return false
  if (filter.statusCategories && !filter.statusCategories.includes(state.statusCategory)) return false
  if (
    filter.workItemTypeIds &&
    !filter.workItemTypeIds.includes(createSearchWorkItemTypeKey(
      state.teamId,
      state.workItemTypeId,
    ))
  ) return false
  return (filter.customFields ?? []).every((customFilter) =>
    matchesCustomFieldFilter(state.customFieldValues[customFilter.fieldId], customFilter)
  )
}

function matchesCustomFieldFilter(
  actual: string | number | boolean | string[] | undefined,
  filter: AnalyticsCustomFieldFilter,
) {
  const empty = actual === undefined || actual === '' || (Array.isArray(actual) && actual.length === 0)
  if (filter.operator === 'is-empty') return empty
  if (filter.operator === 'is-not-empty') return !empty
  if (filter.operator === 'equals') return customValuesEqual(actual, filter.value)
  if (filter.operator === 'not-equals') return !customValuesEqual(actual, filter.value)
  if (filter.operator === 'contains') {
    if (Array.isArray(actual)) {
      return Array.isArray(filter.value)
        ? filter.value.every((value) => actual.includes(value))
        : typeof filter.value === 'string' && actual.includes(filter.value)
    }
    return typeof actual === 'string' &&
      typeof filter.value === 'string' &&
      actual.toLocaleLowerCase().includes(filter.value.toLocaleLowerCase())
  }
  if (typeof actual !== 'number' || typeof filter.value !== 'number') return false
  if (filter.operator === 'greater-than') return actual > filter.value
  if (filter.operator === 'greater-than-or-equal') return actual >= filter.value
  if (filter.operator === 'less-than') return actual < filter.value
  return actual <= filter.value
}

function customValuesEqual(
  actual: string | number | boolean | string[] | undefined,
  expected: AnalyticsCustomFieldFilter['value'],
) {
  if (Array.isArray(actual) && Array.isArray(expected)) {
    return actual.length === expected.length &&
      [...actual].sort().every((value, index) => value === [...expected].sort()[index])
  }
  return actual === expected
}

/**
 * Returns whether a query has a widget that reads Milestones.
 *
 * Only such queries read the Planning graph and fix the readable Milestones in the permission
 * scope hash, so the hash of every other snapshot stays as it was.
 *
 * @param query - Analytics query.
 * @returns Whether a `milestone-trend` widget is present.
 */
export function analyticsQueryReadsMilestones(query: Pick<AnalyticsQueryInput, 'widgets'>) {
  return query.widgets.some((widget) => widget.metric === 'milestone-trend')
}

/**
 * Returns whether a snapshot was computed from the viewer's Milestones.
 *
 * Such a snapshot fixed the readable Milestone IDs in its permission scope hash. A scheduled
 * delivery cannot read Milestones, so its Milestone trend widgets carry only the unavailable
 * warning and its hash leaves the Milestones out.
 *
 * @param snapshot - Stored snapshot.
 * @returns Whether the permission scope check must include the readable Milestones.
 */
export function analyticsSnapshotReadMilestones(snapshot: Pick<AnalyticsSnapshot, 'widgets'>) {
  return snapshot.widgets.some((widget) =>
    widget.metric === 'milestone-trend' &&
    !widget.warnings.includes(ANALYTICS_MILESTONE_HISTORY_UNAVAILABLE_WARNING)
  )
}

/**
 * Returns whether a widget groups Work Items by their Cycle or Milestone.
 *
 * @param widget - Report widget.
 * @returns Whether the widget needs the Planning membership.
 */
function analyticsWidgetReadsPlanningGroups(widget: Pick<AnalyticsWidget, 'groupBy' | 'metric'>) {
  return widget.metric !== 'milestone-trend' &&
    (widget.groupBy?.dimension === 'cycle' || widget.groupBy?.dimension === 'milestone')
}

/**
 * Returns whether a query has a widget that groups by Cycle or Milestone.
 *
 * Only such queries read the Planning graph and fix the readable Cycles and Milestones in the
 * permission scope.
 *
 * @param query - Analytics query.
 * @returns Whether the query needs the Planning membership.
 */
export function analyticsQueryReadsPlanningGroups(query: Pick<AnalyticsQueryInput, 'widgets'>) {
  return query.widgets.some(analyticsWidgetReadsPlanningGroups)
}

/**
 * Returns whether a stored snapshot fixed the readable Cycles and Milestones in its permission
 * scope, so its permission check must read them again.
 *
 * @param query - Stored snapshot query.
 * @param snapshot - Stored snapshot.
 * @returns Whether a Cycle or Milestone grouped widget was computed from the Planning membership.
 */
export function analyticsSnapshotReadPlanningGroups(
  query: Pick<AnalyticsQueryInput, 'widgets'>,
  snapshot: Pick<AnalyticsSnapshot, 'widgets'>,
) {
  const groupedWidgetIds = new Set(
    query.widgets.filter(analyticsWidgetReadsPlanningGroups).map((widget) => widget.id),
  )
  return snapshot.widgets.some((result) =>
    groupedWidgetIds.has(result.widgetId) &&
    !result.warnings.includes(ANALYTICS_PLANNING_GROUPS_UNAVAILABLE_WARNING)
  )
}

/**
 * Returns a normalized query that carries the Agent Run usage, when the API read it.
 *
 * @param normalized - Normalized query.
 * @param agentUsage - Authorized Agent Run usage, when read.
 * @returns The same query with the usage attached.
 */
function withAnalyticsAgentUsage(
  normalized: NormalizedAnalyticsQuery,
  agentUsage: AnalyticsAgentUsage | undefined,
): NormalizedAnalyticsQuery {
  return agentUsage === undefined ? normalized : { ...normalized, agentUsage }
}

/**
 * Creates the result of an Agent usage widget for a run that cannot read Agent Run usage, such as a
 * scheduled delivery.
 *
 * @param widget - `agent-tokens` or `agent-cost` widget.
 * @param planningGroupsUnavailable - Whether the widget groups by Cycle or Milestone and the run
 *   could not read them either.
 * @param warning - Warning that tells what the run could not read.
 * @returns A result with no value and the unavailable warnings.
 */
function createAgentUsageUnavailableWidgetResult(
  widget: AnalyticsWidget,
  planningGroupsUnavailable: boolean,
  warning = ANALYTICS_AGENT_USAGE_UNAVAILABLE_WARNING,
): AnalyticsWidgetResult {
  return {
    widgetId: widget.id,
    metric: widget.metric,
    definition: resolveAnalyticsMetricDefinition(widget.metric, widget.weighting),
    value: null,
    sampleSize: 0,
    series: [],
    groups: [],
    rows: [],
    warnings: [
      warning,
      ...(planningGroupsUnavailable ? [ANALYTICS_PLANNING_GROUPS_UNAVAILABLE_WARNING] : []),
    ],
  }
}

/**
 * Adds up the telemetry usage of the Agent Runs that finished between two instants on the given
 * Work Items. `agent-cost` counts only runs whose cost the viewer may see (ADR 0111).
 *
 * @param metric - `agent-tokens` or `agent-cost`.
 * @param facts - Filtered Work Item facts of the group or bucket.
 * @param agentUsage - Authorized Agent Run usage; undefined adds nothing.
 * @param from - First finish instant counted, inclusive.
 * @param to - Last finish instant counted, inclusive.
 * @returns Total, the number of runs counted, one evidence item per run, and warnings.
 */
function calculateAgentUsageMetric(
  metric: 'agent-tokens' | 'agent-cost',
  facts: readonly AnalyticsWorkItemFact[],
  agentUsage: AnalyticsAgentUsage | undefined,
  from: number,
  to: number,
): MetricComputation {
  const samples = facts.flatMap((fact) =>
    (agentUsage?.runs.get(workItemKey(fact.state.teamId, fact.state.id)) ?? [])
      .filter((run) => run.finishedAt >= from && run.finishedAt <= to)
      .map((run) => ({ fact, run }))
  )
  const counted = metric === 'agent-cost'
    ? samples.filter(({ run }) => run.costVisible)
    : samples
  const values = counted.map(({ run }) =>
    metric === 'agent-cost' ? (run.estimatedCostMicroUsd ?? 0) / 1_000_000 : run.tokens
  )
  const hidden = samples.length - counted.length
  const withoutCost = metric === 'agent-cost'
    ? counted.filter(({ run }) => run.estimatedCostMicroUsd === undefined).length
    : 0
  const truncated = counted.filter(({ run }) => run.hasMore).length
  return {
    // Cost the viewer may not see at all is unknown, not zero.
    value: counted.length === 0 && hidden > 0 ? null : roundMetric(values.reduce((sum, value) => sum + value, 0)),
    sampleSize: counted.length,
    evidence: counted.map(({ fact, run }, index) => {
      const item = createFactEvidence(fact, metric, run.finishedAt, values[index])
      // Runs of one Work Item can finish at the same instant, so the run tells their evidence apart.
      return { ...item, id: hashCanonical({ metric, teamId: fact.state.teamId, workItemId: fact.state.id, runId: run.runId }) }
    }),
    warnings: [
      ...(samples.length === 0 ? ['No Agent Runs with usage finished in this period.'] : []),
      ...(hidden === 0
        ? []
        : [`${hidden} Agent Run(s) whose cost you may not see were left out of the estimated cost.`]),
      ...(withoutCost === 0
        ? []
        : [`${withoutCost} Agent Run(s) reported no estimated cost and counted as zero.`]),
      ...(truncated === 0
        ? []
        : [`${truncated} Agent Run(s) had more usage than one read returns, so the total is a lower bound.`]),
    ],
  }
}

/**
 * Summarizes what each Work Item effectively completed between two instants cost (ADR 0126). Work
 * Items of Teams whose costs the viewer may not see are left out and counted in a warning.
 *
 * @param metric - Work Item cost metric.
 * @param facts - Filtered Work Item facts of the group or bucket.
 * @param costs - Costs the API read; without them nothing counts.
 * @param from - First completion instant counted, inclusive.
 * @param to - Last completion instant counted, inclusive.
 * @param aggregation - Mean or median of the Work Items' costs.
 * @returns Value in the Workspace currency or US dollars, evidence per Work Item, and warnings.
 */
function calculateWorkItemCostMetric(
  metric: AnalyticsWorkItemCostMetric,
  facts: readonly AnalyticsWorkItemFact[],
  costs: AnalyticsWorkItemCosts | undefined,
  from: number,
  to: number,
  aggregation: AnalyticsAggregation,
): MetricComputation {
  const completed = facts.filter((fact) => fact.completionAt !== undefined && fact.completionAt >= from && fact.completionAt <= to)
  const visible = completed.filter((fact) => costs?.managedTeamIds.has(fact.state.teamId) === true)
  const hidden = completed.length - visible.length
  const includeAgentCost = metric === 'work-item-agent-cost' || costs?.currency === 'USD'
  let otherCurrencyEntries = 0
  let lowerBound = 0
  const samples = visible.map((fact) => {
    const cost = costs?.workItems.get(workItemKey(fact.state.teamId, fact.state.id))
    otherCurrencyEntries += metric === 'work-item-unit-cost' ? cost?.otherCurrencyEntries ?? 0 : 0
    if (includeAgentCost && cost?.agentCostLowerBound === true) lowerBound += 1
    const agentMicroUsd = cost?.agentCostMicroUsd ?? 0
    const value = metric === 'work-item-agent-cost'
      ? agentMicroUsd / 1_000_000
      // Fractions of a cent stay until the summary is rounded, so the unit cost matches the AI cost.
      : ((cost?.laborCostMinor ?? 0) + (includeAgentCost ? agentMicroUsd / 10_000 : 0)) /
        10 ** (costs?.currencyFractionDigits ?? 2)
    return { fact, value }
  })
  // The summary uses the unrounded values; only the summary and each evidence value are rounded.
  const values = samples.map((sample) => sample.value)
  const summary = values.length === 0
    ? null
    : aggregation === 'median'
      ? roundMetric(medianOf(values))
      : roundMetric(values.reduce((sum, value) => sum + value, 0) / values.length)
  return {
    // Costs the viewer may not see at all are unknown, not zero.
    value: summary,
    sampleSize: samples.length,
    evidence: samples.map(({ fact, value }) => createFactEvidence(fact, metric, fact.completionAt ?? to, roundMetric(value))),
    warnings: [
      ...(completed.length === 0 ? ['No Work Items were completed in this period.'] : []),
      ...(hidden === 0 ? [] : [`${hidden} Work Item(s) of Teams whose costs you may not see were left out.`]),
      ...(otherCurrencyEntries === 0
        ? []
        : [`${otherCurrencyEntries} time entr(ies) recorded in another currency were left out.`]),
      ...(metric === 'work-item-unit-cost' && costs !== undefined && costs.currency !== 'USD' && costs.agentCostRead
        ? ['The AI cost is in US dollars and is not added to this currency; see the Work Item AI cost.']
        : []),
      ...(lowerBound === 0
        ? []
        : [`${lowerBound} Work Item(s) had more Agent Runs or usage than one read returns, so their AI cost is a lower bound.`]),
    ],
  }
}

/**
 * Takes the median of a non-empty list of numbers.
 *
 * @param values - Values in any order.
 * @returns The median.
 */
function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[middle] ?? 0
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/** Warning of an Agent Run outcome widget whose period has no finished run. */
const ANALYTICS_AGENT_OUTCOME_NO_RUNS_WARNING = 'No Agent Runs finished in this period.'

/**
 * Decides how one finished run counts toward an Agent Run outcome metric (ADR 0126).
 *
 * @param metric - Outcome metric.
 * @param run - Finished run.
 * @returns `true` for the numerator, `false` for the denominator only, or `undefined` when the run
 *   is left out: a paused run for the failure rate, and a run whose rework or autonomy is unknown.
 */
function classifyAgentRunOutcome(metric: AnalyticsAgentOutcomeMetric, run: AnalyticsAgentRunOutcome): boolean | undefined {
  if (metric === 'agent-run-failure-rate') return run.outcome === 'paused' ? undefined : run.outcome === 'failed'
  if (metric === 'agent-rework-rate') return run.rework
  if (metric === 'agent-intervention-rate') return run.outcome === 'released' || run.outcome === 'superseded'
  return run.outcome === 'completed' ? run.autonomous : false
}

/**
 * Rates the outcomes of the Agent Runs that finished between two instants on the given Work Items
 * (ADR 0126). Each counted run adds one evidence item whose value is 1 when it is in the
 * numerator and 0 otherwise.
 *
 * @param metric - Outcome metric.
 * @param facts - Filtered Work Item facts of the group or bucket.
 * @param agentUsage - Authorized Agent Run usage with outcomes; without outcomes nothing counts.
 * @param from - First finish instant counted, inclusive.
 * @param to - Last finish instant counted, inclusive.
 * @returns Percentage, the number of runs counted, evidence, and warnings.
 */
function calculateAgentOutcomeMetric(
  metric: AnalyticsAgentOutcomeMetric,
  facts: readonly AnalyticsWorkItemFact[],
  agentUsage: AnalyticsAgentUsage | undefined,
  from: number,
  to: number,
): MetricComputation {
  const samples = facts.flatMap((fact) =>
    (agentUsage?.outcomes?.get(workItemKey(fact.state.teamId, fact.state.id)) ?? [])
      .filter((run) => run.finishedAt >= from && run.finishedAt <= to)
      .map((run) => ({ fact, run, counted: classifyAgentRunOutcome(metric, run) }))
  )
  const counted = samples.flatMap((sample) => sample.counted === undefined ? [] : [{ ...sample, counted: sample.counted }])
  const unknown = samples.filter((sample) =>
    sample.counted === undefined && !(metric === 'agent-run-failure-rate' && sample.run.outcome === 'paused')
  ).length
  const hits = counted.filter((sample) => sample.counted).length
  return {
    value: counted.length === 0 ? null : roundMetric((hits / counted.length) * 100),
    sampleSize: counted.length,
    evidence: counted.map(({ fact, run, counted: hit }) => {
      const item = createFactEvidence(fact, metric, run.finishedAt, hit ? 1 : 0)
      // Runs of one Work Item can finish at the same instant, so the run tells their evidence apart.
      return { ...item, id: hashCanonical({ metric, teamId: fact.state.teamId, workItemId: fact.state.id, runId: run.runId }) }
    }),
    warnings: [
      ...(samples.length === 0 ? [ANALYTICS_AGENT_OUTCOME_NO_RUNS_WARNING] : []),
      ...(unknown === 0
        ? []
        : [`${unknown} Agent Run(s) were left out because their Work Item has more runs or reports than one read returns.`]),
    ],
  }
}

/**
 * Status stretches already built per fact. A fact never changes after it is built and carries its
 * own `stateAsOf`, so buckets that share a fact reuse one walk of its history.
 */
const factStatusSegments = new WeakMap<AnalyticsWorkItemFact, readonly AnalyticsStatusSegment[]>()

/**
 * Builds the workflow status stretches of a fact up to the instant its state was rebuilt at.
 *
 * The walk starts from the fact's own state, so it must start at the fact's own `asOf`; an earlier
 * bucket clips the stretches to its window instead of starting the walk earlier. The stretches are
 * built once per fact and must not be changed by callers.
 *
 * @param fact - Work Item fact.
 * @returns Stretches in time order.
 */
function createFactStatusSegments(fact: AnalyticsWorkItemFact) {
  const cached = factStatusSegments.get(fact)
  if (cached !== undefined) return cached
  const segments = createAnalyticsStatusSegments({
    createdAt: fact.createdAt,
    statusId: fact.state.workflowStatusId,
    statusCategory: fact.state.statusCategory,
    events: fact.events,
    asOf: fact.stateAsOf,
  })
  factStatusSegments.set(fact, segments)
  return segments
}

/**
 * Adds up the hours Work Items spent in unstarted and started statuses in a window (ADR 0115).
 * Hours keep full precision until the total, so many short stretches still add up.
 *
 * @param facts - Filtered Work Item facts of the group or bucket.
 * @param from - Window start, inclusive.
 * @param to - Window end, exclusive; no later than the bucket's evaluation instant.
 * @returns Total hours, the Work Items with time, and one evidence item per Work Item.
 */
function calculateStatusTimeMetric(
  facts: readonly AnalyticsWorkItemFact[],
  from: number,
  to: number,
): MetricComputation {
  const samples = facts.flatMap((fact) => {
    const hours = sumAnalyticsStatusHours(createFactStatusSegments(fact), from, to)
    return hours > 0 ? [{ fact, hours }] : []
  })
  return {
    value: roundMetric(samples.reduce((sum, sample) => sum + sample.hours, 0)),
    sampleSize: samples.length,
    evidence: samples.map(({ fact, hours }) => {
      const item = createFactEvidence(fact, 'status-time', Math.max(from, fact.createdAt), roundMetric(hours))
      return { ...item, id: hashCanonical({ metric: 'status-time', teamId: fact.state.teamId, workItemId: fact.state.id }) }
    }),
    warnings: samples.length === 0 ? ['No Work Items spent time in unstarted or started statuses in this period.'] : [],
  }
}

/**
 * Splits `status-time` by the workflow status or work phase the hours were spent in, instead of by
 * the Work Item's state at `asOf` like other groups.
 *
 * @param facts - Filtered Work Item facts.
 * @param dimension - `status` or `phase`.
 * @param normalized - Normalized query with the workflow status catalog, when the run read it.
 * @returns Groups by status ID or phase key.
 */
function createStatusTimeGroups(
  facts: readonly AnalyticsWorkItemFact[],
  dimension: 'status' | 'phase',
  normalized: NormalizedAnalyticsQuery,
): AnalyticsGroup[] {
  return groupAnalyticsStatusHours(
    facts.map((fact) => ({ teamId: fact.state.teamId, segments: createFactStatusSegments(fact) })),
    dimension,
    normalized.workflowStatuses,
    normalized.periodFrom,
    Math.min(normalized.periodTo, normalized.asOf),
  ).map((group) => ({
    key: group.key,
    label: group.label,
    value: roundMetric(group.hours),
    sampleSize: group.workItemCount,
  }))
}

/**
 * Creates the result of a Cycle or Milestone grouped widget for a run that cannot read Planning.
 *
 * @param widget - Widget that groups by Cycle or Milestone.
 * @returns A result with no value or groups and the unavailable warning.
 */
function createPlanningGroupsUnavailableWidgetResult(widget: AnalyticsWidget): AnalyticsWidgetResult {
  return {
    widgetId: widget.id,
    metric: widget.metric,
    definition: resolveAnalyticsMetricDefinition(widget.metric, widget.weighting),
    value: null,
    sampleSize: 0,
    series: [],
    groups: [],
    rows: [],
    warnings: [ANALYTICS_PLANNING_GROUPS_UNAVAILABLE_WARNING],
  }
}

/**
 * Computes an earned value widget from the Projects the API measured (ADR 0110).
 *
 * @param widget - `evm-spi`, `evm-cpi`, or `evm-eac` widget.
 * @param earnedValue - Earned value the API read, or `undefined` when the run cannot read it.
 * @returns The widget result; a run without earned value returns only the unavailable warning.
 */
function createEarnedValueWidgetResult(
  widget: AnalyticsWidget,
  earnedValue: AnalyticsEarnedValue | undefined,
): AnalyticsWidgetResult {
  const base = {
    widgetId: widget.id,
    metric: widget.metric,
    definition: resolveAnalyticsMetricDefinition(widget.metric, widget.weighting),
    series: [],
  }
  if (earnedValue === undefined || !isAnalyticsEarnedValueMetric(widget.metric)) {
    return { ...base, value: null, sampleSize: 0, groups: [], rows: [], warnings: [ANALYTICS_EARNED_VALUE_UNAVAILABLE_WARNING] }
  }
  return { ...base, ...createAnalyticsEarnedValueWidgetParts({ ...widget, metric: widget.metric }, earnedValue) }
}

/**
 * Computes an investment widget from the time the API read (ADR 0150).
 *
 * @param widget - Investment widget.
 * @param investment - Time by investment category, or `undefined` when the run cannot read it.
 * @returns The widget result; a run without the time returns only the unavailable warning.
 */
function createInvestmentWidgetResult(
  widget: AnalyticsWidget,
  investment: AnalyticsInvestment | undefined,
): AnalyticsWidgetResult {
  const base = {
    widgetId: widget.id,
    metric: widget.metric,
    definition: resolveAnalyticsMetricDefinition(widget.metric, widget.weighting),
    series: [],
  }
  if (investment === undefined || !isAnalyticsInvestmentMetric(widget.metric)) {
    return { ...base, value: null, sampleSize: 0, groups: [], rows: [], warnings: [ANALYTICS_INVESTMENT_UNAVAILABLE_WARNING] }
  }
  return { ...base, ...createAnalyticsInvestmentWidgetParts({ ...widget, metric: widget.metric }, investment) }
}

/**
 * Computes a `milestone-trend` widget from the authorized Milestones.
 *
 * @param widget - Milestone trend widget.
 * @param milestones - Authorized Milestones, or `undefined` when the run cannot read them.
 * @param normalized - Normalized query.
 * @returns The widget result.
 */
function createMilestoneTrendWidgetResult(
  widget: AnalyticsWidget,
  milestones: readonly AnalyticsMilestoneHistory[] | undefined,
  normalized: NormalizedAnalyticsQuery,
): AnalyticsWidgetResult {
  const granularity = widget.groupBy?.dimension === 'week' ||
      widget.groupBy?.dimension === 'month'
    ? widget.groupBy.dimension
    : 'day'
  const trend = createAnalyticsMilestoneTrend({
    milestones,
    buckets: widget.type === 'chart'
      ? createCalendarBuckets(
          normalized.periodFrom,
          normalized.periodTo,
          normalized.query.timeZone,
          granularity,
          normalized.query.weekStartDay,
        )
      : [],
    periodFrom: normalized.periodFrom,
    periodTo: normalized.periodTo,
    asOf: normalized.asOf,
    maxRows: MAX_ANALYTICS_TABLE_PREVIEW_ROWS,
  })
  return {
    widgetId: widget.id,
    metric: widget.metric,
    definition: resolveAnalyticsMetricDefinition(widget.metric, widget.weighting),
    value: trend.value,
    sampleSize: trend.sampleSize,
    series: trend.series,
    groups: trend.groups,
    rows: widget.type === 'table' ? trend.rows : [],
    warnings: trend.warnings,
  }
}

function createWidgetResult(
  widget: AnalyticsWidget,
  facts: readonly AnalyticsWorkItemFact[],
  workItems: readonly CanonicalWorkItem[],
  eventsByWorkItem: ReadonlyMap<string, readonly AnalyticsHistoryEvent[]>,
  normalized: NormalizedAnalyticsQuery,
  authorizedProjectIds: ReadonlySet<string>,
): AnalyticsWidgetResult {
  const total = calculateMetric(
    widget.metric,
    facts,
    normalized,
    normalized.periodFrom,
    normalized.periodTo,
    normalized.asOf,
    widget.slaTargetHours,
    widget.weighting,
    widget.aggregation,
  )
  const calendarGroup = widget.groupBy === undefined ||
    widget.groupBy.dimension === 'day' ||
    widget.groupBy.dimension === 'week' ||
    widget.groupBy.dimension === 'month'
  const series = widget.type === 'chart' && calendarGroup
    ? createMetricSeries(
        widget,
        workItems,
        eventsByWorkItem,
        normalized,
        authorizedProjectIds,
      )
    : []
  const groups = widget.groupBy === undefined
    ? []
    : createMetricGroups(
        widget,
        facts,
        workItems,
        eventsByWorkItem,
        normalized,
        authorizedProjectIds,
      )
  const evidence = dedupeEvidence(total.evidence).sort(compareEvidence)
  const rows: AnalyticsTableRow[] = widget.type === 'table'
    ? evidence.slice(0, MAX_ANALYTICS_TABLE_PREVIEW_ROWS).map((item) => ({
        id: item.id,
        label: item.title,
        values: {
          teamId: item.teamId,
          workItemId: item.workItemId,
          projectId: item.projectId ?? null,
          occurredAt: item.occurredAt,
          value: item.value ?? null,
        },
      }))
    : []
  const statusCatalogMissing = widget.metric === 'status-time' &&
    widget.groupBy?.dimension === 'phase' &&
    normalized.workflowStatuses === undefined
  return {
    widgetId: widget.id,
    metric: widget.metric,
    definition: resolveAnalyticsMetricDefinition(widget.metric, widget.weighting),
    value: total.value,
    sampleSize: total.sampleSize,
    series,
    groups: statusCatalogMissing ? [] : groups,
    rows,
    warnings: statusCatalogMissing
      ? [...total.warnings, ANALYTICS_WORKFLOW_STATUSES_UNAVAILABLE_WARNING]
      : total.warnings,
    ...(widget.metric === 'work-item-unit-cost' && normalized.workItemCosts !== undefined
      ? { currency: normalized.workItemCosts.currency }
      : {}),
  }
}

/**
 * Adds the workflow status catalog to a normalized query.
 *
 * @param normalized - Normalized query.
 * @param workflowStatuses - Catalog the API read, if any.
 * @returns The query with the catalog.
 */
function withAnalyticsWorkflowStatuses(
  normalized: NormalizedAnalyticsQuery,
  workflowStatuses: AnalyticsWorkflowStatusCatalog | undefined,
): NormalizedAnalyticsQuery {
  return workflowStatuses === undefined ? normalized : { ...normalized, workflowStatuses }
}

/**
 * Reports whether a query has a `status-time` widget, which reads the Teams' workflow statuses.
 *
 * @param query - Normalized query.
 * @returns True when a widget measures time in status.
 */
export function analyticsQueryReadsWorkflowStatuses(query: AnalyticsQueryInput): boolean {
  return query.widgets.some((widget) => widget.metric === 'status-time')
}

function createMetricSeries(
  widget: AnalyticsWidget,
  workItems: readonly CanonicalWorkItem[],
  eventsByWorkItem: ReadonlyMap<string, readonly AnalyticsHistoryEvent[]>,
  normalized: NormalizedAnalyticsQuery,
  authorizedProjectIds: ReadonlySet<string>,
) {
  const granularity = widget.groupBy?.dimension === 'week' ||
      widget.groupBy?.dimension === 'month'
    ? widget.groupBy.dimension
    : 'day'
  const buckets = createCalendarBuckets(
    normalized.periodFrom,
    normalized.periodTo,
    normalized.query.timeZone,
    granularity,
    normalized.query.weekStartDay,
  )
  // Facts of a non-state metric do not depend on the bucket, so they are built once; neither
  // calculateMetric nor createSeriesSegments changes them.
  const sharedFacts = isAnalyticsStateMetric(widget.metric)
    ? undefined
    : createFilteredFacts(workItems, eventsByWorkItem, normalized, authorizedProjectIds)
  return buckets.map((bucket): AnalyticsSeriesPoint => {
    const evaluationAt = Math.min(bucket.to, normalized.asOf)
    const bucketNormalized: NormalizedAnalyticsQuery = {
      query: {
        ...normalized.query,
        asOf: new Date(evaluationAt).toISOString(),
      },
      periodFrom: normalized.periodFrom,
      periodTo: normalized.periodTo,
      asOf: evaluationAt,
      ...(normalized.agentUsage === undefined ? {} : { agentUsage: normalized.agentUsage }),
      ...(normalized.workItemCosts === undefined ? {} : { workItemCosts: normalized.workItemCosts }),
    }
    const bucketFacts = sharedFacts ?? createFilteredFacts(
      workItems,
      eventsByWorkItem,
      bucketNormalized,
      authorizedProjectIds,
    )
    const computation = calculateMetric(
      widget.metric,
      bucketFacts,
      bucketNormalized,
      bucket.from,
      bucket.to,
      evaluationAt,
      widget.slaTargetHours,
      widget.weighting,
      widget.aggregation,
    )
    const segments = createSeriesSegments(widget, bucketFacts, evaluationAt)
    return {
      from: new Date(bucket.from).toISOString(),
      to: new Date(bucket.to).toISOString(),
      value: computation.value,
      sampleSize: computation.sampleSize,
      ...(segments === undefined ? {} : { segments }),
    }
  })
}

/**
 * Builds the per-bucket breakdown of flow metrics.
 *
 * @param widget - Widget being charted.
 * @param facts - Facts rebuilt at the bucket evaluation instant.
 * @param evaluationAt - Bucket evaluation instant.
 * @returns Segments for `remaining-scope` and `cumulative-flow`, otherwise `undefined`.
 */
function createSeriesSegments(
  widget: AnalyticsWidget,
  facts: readonly AnalyticsWorkItemFact[],
  evaluationAt: number,
): AnalyticsSeriesSegment[] | undefined {
  const present = facts.filter((fact) => fact.createdAt <= evaluationAt)
  if (widget.metric === 'cumulative-flow') {
    return CUMULATIVE_FLOW_STATUS_CATEGORIES.map((category) => ({
      key: category,
      value: present.filter((fact) => fact.state.statusCategory === category).length,
    }))
  }
  if (widget.metric === 'remaining-scope') {
    const inScope = present.filter((fact) => fact.state.statusCategory !== 'canceled')
    const completed = inScope.filter((fact) => fact.state.statusCategory === 'completed')
    // Effort burnup measures scope and completion by the estimate, so burning remaining effort
    // down never reads as scope removal.
    const measure = (facts: readonly AnalyticsWorkItemFact[]) => widget.weighting === 'effort'
      ? facts.reduce((sum, fact) => sum + effortHours(fact.state.plannedEffortMinutes), 0)
      : facts.length
    return [
      { key: 'scope', value: roundMetric(measure(inScope)) },
      { key: 'completed', value: roundMetric(measure(completed)) },
    ]
  }
  return undefined
}

function createMetricGroups(
  widget: AnalyticsWidget,
  facts: readonly AnalyticsWorkItemFact[],
  workItems: readonly CanonicalWorkItem[],
  eventsByWorkItem: ReadonlyMap<string, readonly AnalyticsHistoryEvent[]>,
  normalized: NormalizedAnalyticsQuery,
  authorizedProjectIds: ReadonlySet<string>,
) {
  const groupBy = widget.groupBy!
  if (
    groupBy.dimension === 'day' ||
    groupBy.dimension === 'week' ||
    groupBy.dimension === 'month'
  ) {
    return createCalendarBuckets(
      normalized.periodFrom,
      normalized.periodTo,
      normalized.query.timeZone,
      groupBy.dimension,
      normalized.query.weekStartDay,
    ).map((bucket): AnalyticsGroup => {
      const evaluationAt = Math.min(bucket.to, normalized.asOf)
      const bucketNormalized: NormalizedAnalyticsQuery = {
        query: {
          ...normalized.query,
          asOf: new Date(evaluationAt).toISOString(),
        },
        periodFrom: normalized.periodFrom,
        periodTo: normalized.periodTo,
        asOf: evaluationAt,
        ...(normalized.agentUsage === undefined ? {} : { agentUsage: normalized.agentUsage }),
        ...(normalized.workItemCosts === undefined ? {} : { workItemCosts: normalized.workItemCosts }),
      }
      const metricFacts = isAnalyticsStateMetric(widget.metric)
        ? createFilteredFacts(
            workItems,
            eventsByWorkItem,
            bucketNormalized,
            authorizedProjectIds,
          )
        : facts
      const result = calculateMetric(
        widget.metric,
        metricFacts,
        bucketNormalized,
        bucket.from,
        bucket.to,
        evaluationAt,
        widget.slaTargetHours,
        widget.weighting,
        widget.aggregation,
      )
      const label = localDateAt(bucket.from, normalized.query.timeZone)
      return {
        key: label,
        label,
        value: result.value,
        sampleSize: result.sampleSize,
      }
    })
  }
  if (widget.metric === 'status-time' && (groupBy.dimension === 'status' || groupBy.dimension === 'phase')) {
    return createStatusTimeGroups(facts, groupBy.dimension, normalized)
  }
  if (groupBy.dimension === 'model') return createModelGroups(widget, facts, normalized)
  const grouped = new Map<string, {
    label: string
    facts: AnalyticsWorkItemFact[]
  }>()
  for (const fact of facts) {
    const identity = analyticsGroupIdentity(fact.state, groupBy)
    const group = grouped.get(identity.key) ?? { label: identity.label, facts: [] }
    group.facts.push(fact)
    grouped.set(identity.key, group)
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, group]): AnalyticsGroup => {
      const result = calculateMetric(
        widget.metric,
        group.facts,
        normalized,
        normalized.periodFrom,
        normalized.periodTo,
        normalized.asOf,
        widget.slaTargetHours,
        widget.weighting,
        widget.aggregation,
      )
      return {
        key,
        label: group.label,
        value: result.value,
        sampleSize: result.sampleSize,
      }
    })
}

/**
 * Splits an Agent usage widget by the model of each request (ADR 0117). Each group counts the runs
 * that used the model, with only that model's tokens or estimated cost.
 *
 * @param widget - `agent-tokens` or `agent-cost` widget.
 * @param facts - Filtered Work Item facts.
 * @param normalized - Normalized query with the authorized Agent Run usage.
 * @returns One group per model, sorted by model name.
 */
function createModelGroups(
  widget: AnalyticsWidget,
  facts: readonly AnalyticsWorkItemFact[],
  normalized: NormalizedAnalyticsQuery,
): AnalyticsGroup[] {
  const usage = normalized.agentUsage
  if (usage === undefined) return []
  const keys = new Set(facts.map((fact) => workItemKey(fact.state.teamId, fact.state.id)))
  const models = new Set<string>()
  for (const [key, runs] of usage.runs) {
    if (!keys.has(key)) continue
    for (const run of runs) for (const entry of run.byModel) models.add(entry.model)
  }
  return [...models].sort((left, right) => left.localeCompare(right)).map((model): AnalyticsGroup => {
    const runs = new Map<string, AnalyticsAgentUsageRun[]>()
    for (const [key, list] of usage.runs) {
      const projected = list.flatMap((run) => {
        const entry = run.byModel.find((candidate) => candidate.model === model)
        if (entry === undefined) return []
        return [{
          ...run,
          tokens: entry.tokens,
          ...(run.estimatedCostMicroUsd === undefined ? {} : { estimatedCostMicroUsd: entry.estimatedCostMicroUsd ?? 0 }),
          byModel: [entry],
        }]
      })
      if (projected.length > 0) runs.set(key, projected)
    }
    const result = calculateMetric(
      widget.metric,
      facts,
      { ...normalized, agentUsage: { ...usage, runs } },
      normalized.periodFrom,
      normalized.periodTo,
      normalized.asOf,
      widget.slaTargetHours,
      widget.weighting,
      widget.aggregation,
    )
    return { key: model, label: model, value: result.value, sampleSize: result.sampleSize }
  })
}

function analyticsGroupIdentity(state: AnalyticsWorkItemState, groupBy: AnalyticsGroupBy) {
  if (groupBy.dimension === 'team') return { key: state.teamId, label: state.teamId }
  if (groupBy.dimension === 'project') {
    const value = state.assignedProjectId
    return value === undefined
      ? { key: '', label: 'Unassigned' }
      : { key: value, label: value }
  }
  if (groupBy.dimension === 'assignee') {
    return { key: state.assigneeUserId, label: state.assigneeUserId }
  }
  if (groupBy.dimension === 'status') {
    return { key: state.statusCategory, label: state.statusCategory }
  }
  if (groupBy.dimension === 'priority') {
    return { key: state.priority, label: state.priority }
  }
  if (groupBy.dimension === 'cycle' || groupBy.dimension === 'milestone') {
    const entity = groupBy.dimension === 'cycle' ? state.cycle : state.milestone
    return entity === undefined
      ? { key: '', label: 'Unassigned' }
      : { key: entity.id, label: entity.title }
  }
  if (groupBy.dimension === 'work-item-type') {
    return {
      key: createSearchWorkItemTypeKey(state.teamId, state.workItemTypeId),
      label: `${state.teamId} · ${state.workItemTypeId}`,
    }
  }
  if (groupBy.dimension === 'custom-field') {
    const value = state.customFieldValues[groupBy.customFieldId]
    if (value === undefined) return { key: 'unset', label: 'Unassigned' }
    if (Array.isArray(value)) {
      const normalized = [...new Set(value)].sort()
      return {
        key: `strings:${JSON.stringify(normalized)}`,
        label: normalized.join(', '),
      }
    }
    return {
      key: `${typeof value}:${JSON.stringify(value)}`,
      label: String(value),
    }
  }
  return { key: '', label: 'Unassigned' }
}

/**
 * Converts optional effort minutes into hours, counting a missing estimate as zero.
 *
 * @param minutes - Effort minutes, when known.
 * @returns Hours.
 */
function effortHours(minutes: number | undefined): number {
  return (minutes ?? 0) / 60
}

/**
 * Returns the metric definition for a weighting; effort-weighted throughput and velocity count hours.
 *
 * @param metric - Metric key.
 * @param weighting - Widget weighting; `count` when omitted.
 * @returns The versioned definition reported with the widget result.
 */
export function resolveAnalyticsMetricDefinition(
  metric: AnalyticsMetricKey,
  weighting: AnalyticsWeighting | undefined,
): AnalyticsMetricDefinition {
  const definition = ANALYTICS_METRIC_DEFINITIONS[metric]
  if (weighting !== 'effort') return definition
  if (metric === 'throughput') {
    return {
      ...definition,
      label: 'Throughput (effort)',
      unit: 'hours',
      description: 'Sums the estimates, in hours, of Work Items whose effective completion occurred in the period. Work Items without an estimate count as zero.',
    }
  }
  if (metric === 'velocity') {
    return {
      ...definition,
      label: 'Velocity (effort)',
      unit: 'hours-per-week',
      description: 'Normalizes the estimates, in hours, of effective completions in the period to a seven-calendar-day rate.',
    }
  }
  if (metric === 'remaining-scope') {
    return {
      ...definition,
      label: 'Remaining scope (effort)',
      unit: 'hours',
      description:
        'Sums the remaining effort, in hours, of non-archived Work Items that are not completed or canceled at the evaluated instant. Remaining effort uses the recorded value, otherwise the estimate; Work Items without either count as zero.',
    }
  }
  return definition
}

/**
 * Reads an optional widget weighting, which only throughput and velocity accept.
 *
 * @param value - Untrusted weighting.
 * @param metric - Widget metric.
 * @returns The weighting, or `undefined` when omitted.
 */
function readWidgetWeighting(value: unknown, metric: AnalyticsMetricKey): AnalyticsWeighting | undefined {
  if (value === undefined) return undefined
  if (value !== 'count' && value !== 'effort') {
    throw invalid('AnalyticsWidgetInvalid', 'Analytics widget weighting must be count or effort.')
  }
  if (
    value === 'effort' &&
    metric !== 'throughput' &&
    metric !== 'velocity' &&
    metric !== 'remaining-scope'
  ) {
    throw invalid(
      'AnalyticsWidgetInvalid',
      'Only throughput, velocity, and remaining scope widgets can be weighted by effort.',
    )
  }
  return value
}

/**
 * Reads an optional forecast weighting.
 *
 * @param value - Untrusted weighting.
 * @returns The weighting, or `undefined` when omitted.
 */
function readForecastWeighting(value: unknown): AnalyticsWeighting | undefined {
  if (value === undefined) return undefined
  if (value !== 'count' && value !== 'effort') {
    throw invalid('AnalyticsQueryInvalid', 'Analytics forecast weighting must be count or effort.')
  }
  return value
}

/**
 * Builds the optional forecast weighting field of a report.
 *
 * @param forecastWeighting - Weighting, when set.
 * @returns The field, or an empty object.
 */
function withForecastWeighting(forecastWeighting: AnalyticsWeighting | undefined) {
  return forecastWeighting === undefined ? {} : { forecastWeighting }
}

function calculateMetric(
  metric: AnalyticsMetricKey,
  facts: readonly AnalyticsWorkItemFact[],
  normalized: NormalizedAnalyticsQuery,
  from: number,
  to: number,
  evaluationAt: number,
  slaTargetHours = DEFAULT_SLA_TARGET_HOURS,
  weighting: AnalyticsWeighting = 'count',
  aggregation: AnalyticsAggregation = 'mean',
): MetricComputation {
  if (metric === 'milestone-trend') {
    // Milestones are Planning entities, not Work Items, so they add no Work Item evidence.
    return { value: null, sampleSize: 0, evidence: [], warnings: [] }
  }
  if (isAnalyticsEarnedValueMetric(metric) || isAnalyticsInvestmentMetric(metric)) {
    // Earned value is measured per Project and investment time per Team, not per Work Item, so they
    // add no Work Item evidence.
    return { value: null, sampleSize: 0, evidence: [], warnings: [] }
  }
  if (isAnalyticsWorkItemCostMetric(metric)) {
    return calculateWorkItemCostMetric(metric, facts, normalized.workItemCosts, from, Math.min(to, evaluationAt), aggregation)
  }
  if (isAnalyticsAgentOutcomeMetric(metric)) {
    return calculateAgentOutcomeMetric(metric, facts, normalized.agentUsage, from, Math.min(to, evaluationAt))
  }
  if (isAnalyticsAgentTelemetryMetric(metric)) {
    return calculateAgentUsageMetric(metric, facts, normalized.agentUsage, from, Math.min(to, evaluationAt))
  }
  if (metric === 'status-time') {
    return calculateStatusTimeMetric(facts, from, Math.min(to, evaluationAt))
  }
  if (metric === 'throughput' || metric === 'velocity') {
    const completed = facts.filter((fact) =>
      fact.completionAt !== undefined &&
      fact.completionAt >= from &&
      fact.completionAt <= to
    )
    const count = completed.length
    const total = weighting === 'effort'
      ? completed.reduce((sum, fact) => sum + effortHours(fact.state.plannedEffortMinutes), 0)
      : count
    const value = metric === 'throughput'
      ? roundMetric(total)
      : roundMetric(
          total * 7 /
          Math.max(1, createCalendarBuckets(
            from,
            to,
            normalized.query.timeZone,
            'day',
          ).length),
        )
    const unestimated = weighting === 'effort'
      ? completed.filter((fact) => fact.state.plannedEffortMinutes === undefined).length
      : 0
    return {
      value,
      sampleSize: count,
      evidence: completed.map((fact) =>
        createFactEvidence(
          fact,
          metric,
          fact.completionAt!,
          weighting === 'effort'
            ? effortHours(fact.state.plannedEffortMinutes)
            : metric === 'velocity' ? 1 : undefined,
        )
      ),
      warnings: [
        ...(count === 0 ? ['No effective completions were recorded in this period.'] : []),
        ...(unestimated === 0
          ? []
          : [`${unestimated} completed Work Item(s) had no estimate and counted as zero effort.`]),
      ],
    }
  }
  if (metric === 'cycle-time' || metric === 'lead-time') {
    const samples = facts.flatMap((fact) => {
      if (
        fact.completionAt === undefined ||
        fact.completionAt < from ||
        fact.completionAt > to
      ) return []
      const value = metric === 'cycle-time' ? fact.cycleHours : fact.leadHours
      return value === undefined ? [] : [{ fact, value }]
    })
    return {
      value: samples.length === 0
        ? null
        : roundMetric(samples.reduce((sum, sample) => sum + sample.value, 0) / samples.length),
      sampleSize: samples.length,
      evidence: samples.map(({ fact, value }) =>
        createFactEvidence(fact, metric, fact.completionAt!, value)
      ),
      warnings: samples.length === 0
        ? [`No ${metric === 'cycle-time' ? 'cycle' : 'lead'} time samples are available.`]
        : [],
    }
  }
  if (metric === 'wip') {
    const samples = facts.filter((fact) =>
      fact.createdAt <= evaluationAt && fact.state.statusCategory === 'started'
    )
    return {
      value: samples.length,
      sampleSize: samples.length,
      evidence: samples.map((fact) => createFactEvidence(fact, metric, evaluationAt)),
      warnings: [],
    }
  }
  if (metric === 'overdue') {
    const evaluatedDate = localDateAt(evaluationAt, normalized.query.timeZone)
    const samples = facts.filter((fact) =>
      fact.createdAt <= evaluationAt &&
      fact.state.statusCategory !== 'completed' &&
      fact.state.statusCategory !== 'canceled' &&
      normalizeDateOnly(fact.state.dueDate) !== undefined &&
      normalizeDateOnly(fact.state.dueDate)! < evaluatedDate
    )
    const invalidDueDateCount = facts.filter((fact) =>
      fact.state.dueDate !== '' && normalizeDateOnly(fact.state.dueDate) === undefined
    ).length
    return {
      value: samples.length,
      sampleSize: samples.length,
      evidence: samples.map((fact) => createFactEvidence(fact, metric, evaluationAt)),
      warnings: invalidDueDateCount === 0
        ? []
        : [`${invalidDueDateCount} Work Item due date value(s) were invalid and excluded.`],
    }
  }
  if (metric === 'remaining-scope') {
    const samples = facts.filter((fact) =>
      fact.createdAt <= evaluationAt &&
      fact.state.statusCategory !== 'completed' &&
      fact.state.statusCategory !== 'canceled'
    )
    if (weighting === 'effort') {
      const remainingMinutes = samples.map((fact) => deriveAnalyticsRemainingEffortMinutes(fact.state))
      const unestimated = remainingMinutes.filter((minutes) => minutes === undefined).length
      return {
        value: roundMetric(remainingMinutes.reduce<number>((sum, minutes) => sum + effortHours(minutes), 0)),
        sampleSize: samples.length,
        evidence: samples.map((fact, index) =>
          createFactEvidence(fact, metric, evaluationAt, effortHours(remainingMinutes[index]))
        ),
        warnings: unestimated === 0
          ? []
          : [`${unestimated} remaining Work Item(s) had no estimate and counted as zero effort.`],
      }
    }
    return {
      value: samples.length,
      sampleSize: samples.length,
      evidence: samples.map((fact) => createFactEvidence(fact, metric, evaluationAt)),
      warnings: [],
    }
  }
  if (metric === 'cumulative-flow') {
    const samples = facts.filter((fact) => fact.createdAt <= evaluationAt)
    return {
      value: samples.length,
      sampleSize: samples.length,
      evidence: samples.map((fact) => createFactEvidence(fact, metric, evaluationAt)),
      warnings: [],
    }
  }
  if (metric === 'scope-change') {
    const samples = facts.flatMap((fact) =>
      fact.scopeChanges
        .filter((change) => change.occurredAt >= from && change.occurredAt <= to)
        .map((change) => ({ fact, change }))
    )
    return {
      value: samples.length,
      sampleSize: samples.length,
      evidence: samples.map(({ fact, change }) =>
        createFactEvidence(fact, metric, change.occurredAt, 1, change.event)
      ),
      warnings: samples.length === 0 ? ['No Project scope changes were recorded in this period.'] : [],
    }
  }
  const normalizedTarget = Number.isFinite(slaTargetHours) && slaTargetHours > 0
    ? slaTargetHours
    : DEFAULT_SLA_TARGET_HOURS
  const completed = facts.flatMap((fact) =>
    fact.completionAt !== undefined &&
    fact.completionAt >= from &&
    fact.completionAt <= to &&
    fact.leadHours !== undefined
      ? [{ fact, attained: fact.leadHours <= normalizedTarget }]
      : []
  )
  return {
    value: completed.length === 0
      ? null
      : roundMetric(
          completed.filter((sample) => sample.attained).length * 100 / completed.length,
        ),
    sampleSize: completed.length,
    evidence: completed.map(({ fact, attained }) =>
      createFactEvidence(fact, metric, fact.completionAt!, attained ? 1 : 0)
    ),
    warnings: completed.length === 0 ? ['No SLA samples are available.'] : [],
  }
}

function createFactEvidence(
  fact: AnalyticsWorkItemFact,
  metric: AnalyticsMetricKey,
  occurredAt: number,
  value?: number,
  explicitEvent?: AnalyticsHistoryEvent,
): AnalyticsEvidenceItem {
  const event = explicitEvent ?? fact.events.find((candidate) =>
    Date.parse(candidate.occurredAt) === occurredAt &&
    (metric !== 'throughput' && metric !== 'cycle-time' &&
      metric !== 'lead-time' && metric !== 'velocity' && metric !== 'sla'
      ? true
      : createStatusTransitions(candidate).some((transition) => transition.after === 'completed'))
  )
  const occurredAtIso = new Date(occurredAt).toISOString()
  return {
    id: hashCanonical({
      metric,
      teamId: fact.state.teamId,
      workItemId: fact.state.id,
      occurredAt: occurredAtIso,
      eventId: event?.eventId,
    }),
    teamId: fact.state.teamId,
    workItemId: fact.state.id,
    ...(fact.state.assignedProjectId === undefined
      ? {}
      : { projectId: fact.state.assignedProjectId }),
    title: fact.state.title,
    ...(event === undefined ? {} : { eventId: event.eventId }),
    occurredAt: occurredAtIso,
    ...(value === undefined ? {} : { value: roundMetric(value) }),
  }
}

function createForecast(
  facts: readonly AnalyticsWorkItemFact[],
  normalized: NormalizedAnalyticsQuery,
): AnalyticsForecast {
  const completionTimes = facts.flatMap((fact) =>
    fact.completionAt !== undefined &&
    fact.completionAt >= normalized.periodFrom &&
    fact.completionAt <= normalized.periodTo
      ? [fact.completionAt]
      : []
  )
  const effortWeighted = normalized.query.forecastWeighting === 'effort'
  // Effort is simulated in whole minutes, so rounding the reported hours cannot shift a scenario by a day.
  const completionWeights = effortWeighted
    ? facts.flatMap((fact) =>
        fact.completionAt !== undefined &&
        fact.completionAt >= normalized.periodFrom &&
        fact.completionAt <= normalized.periodTo
          ? [{ at: fact.completionAt, weight: fact.state.plannedEffortMinutes ?? 0 }]
          : []
      )
    : completionTimes.map((at) => ({ at, weight: 1 }))
  const openFacts = facts.filter((fact) =>
    fact.state.statusCategory !== 'completed' && fact.state.statusCategory !== 'canceled'
  )
  const remainingWorkItems = openFacts.length
  let remainingEffortMinutes = 0
  // Open Work Items with neither an estimate nor a recorded remaining effort count as zero; report them.
  let unestimatedRemainingWorkItems = 0
  for (const fact of openFacts) {
    const minutes = deriveAnalyticsRemainingEffortMinutes(fact.state)
    if (minutes === undefined) unestimatedRemainingWorkItems += 1
    else remainingEffortMinutes += minutes
  }
  const remainingEffortHours = roundMetric(effortHours(remainingEffortMinutes))
  const remainingAmount = effortWeighted ? remainingEffortMinutes : remainingWorkItems
  const dailyBuckets = createCalendarBuckets(
    normalized.periodFrom,
    normalized.periodTo,
    normalized.query.timeZone,
    'day',
  )
  const dailyCompletionCounts = dailyBuckets.map((bucket) =>
    completionWeights
      .filter((completion) => completion.at >= bucket.from && completion.at <= bucket.to)
      .reduce((sum, completion) => sum + completion.weight, 0)
  )
  const completedAmount = completionWeights.reduce((sum, completion) => sum + completion.weight, 0)
  const rawDailyThroughput = completedAmount / Math.max(1, dailyBuckets.length)
  const dailyThroughput = roundMetric(effortWeighted ? effortHours(rawDailyThroughput) : rawDailyThroughput)
  const confidence = roundMetric(Math.min(1, completionTimes.length / 20))
  const completionDayScenarios = completionTimes.length >= 2 && rawDailyThroughput > 0
    ? createEmpiricalCompletionDayScenarios(dailyCompletionCounts, remainingAmount)
    : []
  const completionDate = (quantile: number) => {
    const days = empiricalQuantile(completionDayScenarios, quantile)
    return days === undefined
      ? null
      : new Date(addLocalCalendarDays(
          normalized.asOf,
          days,
          normalized.query.timeZone,
        )).toISOString()
  }
  const p50 = completionDate(0.5)
  const p85 = completionDate(0.85)
  const p95 = completionDate(0.95)
  let risk: AnalyticsForecast['risk'] = 'unknown'
  if (normalized.query.forecastBaseline && p85) {
    const target = Date.parse(normalized.query.forecastBaseline.to)
    const drift = Date.parse(p85) - target
    risk = drift <= 0 ? 'low' : drift <= 7 * MILLISECONDS_PER_DAY ? 'medium' : 'high'
  }
  return {
    ...(effortWeighted ? { weighting: 'effort' as const, remainingEffortHours } : {}),
    ...(effortWeighted && unestimatedRemainingWorkItems > 0 ? { unestimatedRemainingWorkItems } : {}),
    remainingWorkItems,
    sampleSize: completionTimes.length,
    dailyThroughput,
    p50,
    p85,
    p95,
    confidence,
    risk,
    ...(normalized.query.forecastBaseline === undefined
      ? {}
      : { baseline: structuredClone(normalized.query.forecastBaseline) }),
  }
}

function createEmpiricalCompletionDayScenarios(
  dailyCompletionCounts: readonly number[],
  remainingWorkItems: number,
) {
  const cycleThroughput = dailyCompletionCounts.reduce((sum, count) => sum + count, 0)
  if (dailyCompletionCounts.length === 0 || cycleThroughput <= 0) return []
  if (remainingWorkItems <= 0) return dailyCompletionCounts.map(() => 0)

  return dailyCompletionCounts.map((_, startIndex) => {
    // The cycles that end strictly before the remaining work runs out; this also holds for fractional hours.
    const completeCycles = Math.ceil(remainingWorkItems / cycleThroughput) - 1
    let outstanding = remainingWorkItems - completeCycles * cycleThroughput
    let elapsedDays = completeCycles * dailyCompletionCounts.length
    for (let offset = 0; offset < dailyCompletionCounts.length; offset += 1) {
      outstanding -= dailyCompletionCounts[
        (startIndex + offset) % dailyCompletionCounts.length
      ]!
      elapsedDays += 1
      if (outstanding <= 0) return elapsedDays
    }
    return elapsedDays
  })
}

function empiricalQuantile(values: readonly number[], quantile: number) {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.max(0, Math.ceil(quantile * sorted.length) - 1)
  return sorted[Math.min(index, sorted.length - 1)]
}

function addLocalCalendarDays(timestamp: number, days: number, timeZone: string) {
  const local = localDatePartsAt(timestamp, timeZone)
  const target = toPseudoUtcDate(local.year, local.month, local.day)
  target.setUTCDate(target.getUTCDate() + days)
  const candidates = resolveLocalScheduleInstants(
    target.getUTCFullYear(),
    target.getUTCMonth() + 1,
    target.getUTCDate(),
    local.hour,
    local.minute,
    timeZone,
  )
  const candidate = candidates[0]
  if (candidate === undefined) {
    throw new AnalyticsError(
      500,
      'AnalyticsForecastUnresolvable',
      'Analytics forecast date could not be resolved in the report time zone.',
    )
  }
  return candidate +
    local.second * 1_000 +
    new Date(timestamp).getUTCMilliseconds()
}

/**
 * Splits a period into local calendar buckets, clipped to the period.
 *
 * @param from - Period start epoch milliseconds.
 * @param to - Period end epoch milliseconds, inclusive.
 * @param timeZone - IANA time zone the local dates are read in.
 * @param granularity - Bucket size.
 * @param weekStartDay - Day a week bucket starts on, 0 for Sunday; Monday when omitted.
 * @returns The buckets in order.
 */
function createCalendarBuckets(
  from: number,
  to: number,
  timeZone: string,
  granularity: 'day' | 'week' | 'month',
  weekStartDay: WorkspaceWeekStartDay = DEFAULT_ANALYTICS_WEEK_START_DAY,
) {
  const firstLocal = localDatePartsAt(from, timeZone)
  let cursor = toPseudoUtcDate(firstLocal.year, firstLocal.month, firstLocal.day)
  if (granularity === 'week') {
    const weekday = cursor.getUTCDay()
    cursor.setUTCDate(cursor.getUTCDate() - ((weekday - weekStartDay + 7) % 7))
  } else if (granularity === 'month') {
    cursor.setUTCDate(1)
  }
  const result: AnalyticsBucket[] = []
  while (true) {
    const next = new Date(cursor)
    if (granularity === 'day') next.setUTCDate(next.getUTCDate() + 1)
    if (granularity === 'week') next.setUTCDate(next.getUTCDate() + 7)
    if (granularity === 'month') next.setUTCMonth(next.getUTCMonth() + 1, 1)
    const bucketStart = zonedDateTimeToUtc(cursor, timeZone)
    const nextStart = zonedDateTimeToUtc(next, timeZone)
    if (bucketStart > to) break
    const clippedFrom = Math.max(from, bucketStart)
    const clippedTo = Math.min(to, nextStart - 1)
    if (clippedFrom <= clippedTo) result.push({ from: clippedFrom, to: clippedTo })
    cursor = next
  }
  return result
}

function localDateAt(timestamp: number, timeZone: string) {
  const parts = localDatePartsAt(timestamp, timeZone)
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
}

function localDatePartsAt(timestamp: number, timeZone: string) {
  let formatter = localDateFormatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    localDateFormatterCache.set(timeZone, formatter)
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(timestamp)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  )
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
    second: parts.second!,
  }
}

function toPseudoUtcDate(year: number, month: number, day: number) {
  return new Date(Date.UTC(year, month - 1, day))
}

function zonedDateTimeToUtc(localDate: Date, timeZone: string) {
  const desired = Date.UTC(
    localDate.getUTCFullYear(),
    localDate.getUTCMonth(),
    localDate.getUTCDate(),
    0,
    0,
    0,
  )
  let candidate = desired
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const observed = localDatePartsAt(candidate, timeZone)
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    )
    candidate += desired - observedAsUtc
  }
  return candidate
}

function isScheduleLocalDate(schedule: AnalyticsSchedule, date: Date) {
  if (schedule.frequency === 'daily') return true
  if (schedule.frequency === 'weekly') return date.getUTCDay() === schedule.dayOfWeek
  const requestedDay = schedule.dayOfMonth!
  const lastDay = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    0,
  )).getUTCDate()
  return date.getUTCDate() === Math.min(requestedDay, lastDay)
}

function resolveLocalScheduleInstants(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
) {
  const desired = Date.UTC(year, month - 1, day, hour, minute, 0)
  let estimate = desired
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const observed = localDatePartsAt(estimate, timeZone)
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    )
    estimate += desired - observedAsUtc
  }
  const exact = [
    -120, -90, -60, -30, 0, 30, 60, 90, 120,
  ].map((offsetMinutes) => estimate + offsetMinutes * 60_000)
    .filter((instant) => {
      const observed = localDatePartsAt(instant, timeZone)
      return Date.UTC(
        observed.year,
        observed.month - 1,
        observed.day,
        observed.hour,
        observed.minute,
        0,
      ) === desired
    })
  if (exact.length > 0) return [...new Set(exact)].sort((left, right) => left - right)

  let gapCandidate: { local: number; instant: number } | undefined
  const start = estimate - 3 * MILLISECONDS_PER_HOUR
  const end = estimate + 3 * MILLISECONDS_PER_HOUR
  for (let instant = start; instant <= end; instant += 60_000) {
    const observed = localDatePartsAt(instant, timeZone)
    const observedLocal = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      0,
    )
    if (
      observed.year === year &&
      observed.month === month &&
      observed.day === day &&
      observedLocal > desired &&
      (
        gapCandidate === undefined ||
        observedLocal < gapCandidate.local ||
        (observedLocal === gapCandidate.local && instant < gapCandidate.instant)
      )
    ) {
      gapCandidate = { local: observedLocal, instant }
    }
  }
  return gapCandidate === undefined ? [] : [gapCandidate.instant]
}

function dedupeEvidence(items: readonly AnalyticsEvidenceItem[]) {
  return [...new Map(items.map((item) => [item.id, item])).values()]
}

function compareEvidence(left: AnalyticsEvidenceItem, right: AnalyticsEvidenceItem) {
  return right.occurredAt.localeCompare(left.occurredAt) ||
    left.teamId.localeCompare(right.teamId) ||
    left.workItemId.localeCompare(right.workItemId) ||
    left.id.localeCompare(right.id)
}

/** Live snapshot の serialized response size を安全上限内に制限します。 */
function validateAnalyticsSnapshotSize(snapshot: AnalyticsSnapshot) {
  validateSerializedAnalyticsSize(
    snapshot,
    MAX_ANALYTICS_SNAPSHOT_SERIALIZED_BYTES,
    'AnalyticsSnapshotTooLarge',
    'Analytics snapshot exceeds the serialized response size limit.',
  )
}

/**
 * 永続化する snapshot row の serialized size を DynamoDB 上限より手前で検証します。
 *
 * @param record - 永続化予定の immutable snapshot record です。
 */
export function validateAnalyticsSnapshotRecordSize(
  record: AnalyticsSnapshotRecord,
): void {
  validateSerializedAnalyticsSize(
    createStoredSnapshot(record),
    MAX_ANALYTICS_SNAPSHOT_RECORD_SERIALIZED_BYTES,
    'AnalyticsSnapshotRecordTooLarge',
    'Analytics snapshot record exceeds the persistence size limit.',
  )
}

/** JSON value の UTF-8 byte size を上限と比較します。 */
function validateSerializedAnalyticsSize(
  value: unknown,
  maximumBytes: number,
  code: string,
  message: string,
) {
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw invalid('AnalyticsSnapshotInvalid', 'Analytics snapshot must be JSON serializable.')
  }
  if (Buffer.byteLength(serialized, 'utf8') > maximumBytes) {
    throw new AnalyticsError(413, code, message)
  }
}

function normalizeSnapshot(snapshot: AnalyticsSnapshot) {
  if (!isRecord(snapshot) || snapshot.schemaVersion !== ANALYTICS_SCHEMA_VERSION) {
    throw invalid('AnalyticsSnapshotInvalid', 'Analytics snapshot schema is invalid.')
  }
  normalizeIsoTimestamp(snapshot.asOf, 'Analytics snapshot as-of time')
  normalizeIsoTimestamp(snapshot.generatedAt, 'Analytics snapshot generated time')
  normalizeTimeZone(snapshot.timeZone, 'Analytics snapshot time zone')
  readIdentifier(snapshot.queryHash, 'Analytics snapshot query hash')
  readIdentifier(snapshot.permissionScopeHash, 'Analytics snapshot permission scope hash')
  normalizeFilter(snapshot.filter)
  if (!Array.isArray(snapshot.widgets) || !isRecord(snapshot.forecast)) {
    throw invalid('AnalyticsSnapshotInvalid', 'Analytics snapshot payload is invalid.')
  }
  const normalized = structuredClone(snapshot)
  validateAnalyticsSnapshotSize(normalized)
  return normalized
}

function escapeCsvValue(value: string | number | boolean | null | undefined) {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+\-@\t\r]/u.test(text)) text = `'${text}`
  if (/[",\r\n]/u.test(text)) text = `"${text.replaceAll('"', '""')}"`
  return text
}

/**
 * Writes the content stream of one PDF page, switching to the fallback font (`/F2`) for runs the
 * primary font (`/F1`) cannot draw.
 *
 * @param lines - Wrapped lines of the page.
 * @param locale - Export locale, which selects the primary font.
 * @param pageHeight - Page height in points; US Letter by default.
 * @returns The content stream source.
 */
function createPdfPageContent(
  lines: readonly (readonly AnalyticsPdfTextRun[])[],
  locale: AnalyticsExportLocale,
  pageHeight = PDF_PAPER_SIZES.letter.height,
) {
  return [
    'BT',
    // The first baseline sits 32 pt below the top edge of the page.
    `50 ${pageHeight - 32} Td`,
    ...lines.flatMap((runs, index) => [
      ...(index === 0 ? [] : ['0 -18 Td']),
      ...runs.flatMap((run) => [
        `/${run.font === 'fallback' ? 'F2' : 'F1'} 12 Tf`,
        `${createPdfTextOperand(run, locale)} Tj`,
      ]),
    ]),
    'ET',
  ].join('\n')
}

/** A run of PDF text drawn with one font. */
type AnalyticsPdfTextRun = {
  /** `primary` is the embedded Japanese subset or Helvetica; `fallback` is the CID font. */
  font: 'primary' | 'fallback'
  /** Characters of the run, already mapped to ones the font can draw. */
  text: string
}

/** Widest text a PDF line holds, in 1/1000 em at the 12 pt body size (512 pt between margins). */
const PDF_LINE_WIDTH_UNITS = Math.floor((512 / 12) * 1_000)

/** Width that Helvetica text is measured with; wider than most glyphs so lines stay inside. */
const PDF_HELVETICA_MEASURE_WIDTH = 600

/**
 * Splits a line into runs by the font that can draw each character.
 *
 * Characters outside the primary font use the fallback CID font, which covers Japanese text such
 * as Team and member names. A character that decomposes to ASCII (`é` to `e`) stays in the primary
 * font, and one that neither font encodes, such as an emoji, becomes `?`.
 *
 * @param line - Line text.
 * @param locale - Export locale, which selects the primary font.
 * @returns Runs in reading order.
 */
function splitAnalyticsPdfTextRuns(line: string, locale: AnalyticsExportLocale) {
  const runs: AnalyticsPdfTextRun[] = []
  const append = (font: AnalyticsPdfTextRun['font'], text: string) => {
    const last = runs.at(-1)
    if (last?.font === font) last.text += text
    else runs.push({ font, text })
  }
  for (const character of line) {
    if (canDrawWithPrimaryPdfFont(character, locale)) {
      append('primary', character)
      continue
    }
    const ascii = character.normalize('NFKD').replace(/\p{M}/gu, '')
    if (/^[\x20-\x7E]+$/u.test(ascii)) {
      append('primary', ascii)
      continue
    }
    const codePoint = character.codePointAt(0)!
    if (codePoint >= 0xA0 && codePoint <= 0xFFFF && !(codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
      append('fallback', character)
    } else {
      append('primary', '?')
    }
  }
  return runs
}

/**
 * Tells whether the primary font of a locale draws a character.
 *
 * @param character - One character.
 * @param locale - Export locale.
 * @returns True for printable ASCII, and for the embedded Japanese glyphs in Japanese exports.
 */
function canDrawWithPrimaryPdfFont(character: string, locale: AnalyticsExportLocale) {
  const codePoint = character.codePointAt(0)!
  if (codePoint >= 0x20 && codePoint <= 0x7E) return true
  return locale === 'ja' && analyticsPdfFont.japaneseGlyphs.includes(character)
}

/**
 * Measures a run in 1/1000 em.
 *
 * @param character - One character of a run.
 * @param font - Font the character is drawn with.
 * @param locale - Export locale.
 * @returns The advance width.
 */
function measureAnalyticsPdfCharacter(
  character: string,
  font: AnalyticsPdfTextRun['font'],
  locale: AnalyticsExportLocale,
) {
  if (font === 'fallback') return 1_000
  const codePoint = character.codePointAt(0)!
  if (codePoint < 0x20 || codePoint > 0x7E) return 1_000
  if (locale === 'en') return PDF_HELVETICA_MEASURE_WIDTH
  return analyticsPdfFont.asciiWidths[codePoint - 0x20] ?? 1_000
}

/**
 * Wraps a line into PDF lines that fit between the margins, breaking at the last space when the
 * line has one and indenting the continuation lines.
 *
 * @param line - Unwrapped line text.
 * @param locale - Export locale.
 * @returns One or more lines of runs; an empty line stays one empty line.
 */
function wrapAnalyticsPdfLine(line: string, locale: AnalyticsExportLocale) {
  const characters = splitAnalyticsPdfTextRuns(line, locale).flatMap((run) =>
    [...run.text].map((character) => ({ character, font: run.font }))
  )
  const indentation = /^ */u.exec(line)?.[0] ?? ''
  const continuation = `${indentation}${PDF_INDENT}`
  const wrapped: AnalyticsPdfTextRun[][] = []
  let current: typeof characters = []
  let width = 0
  for (const entry of characters) {
    const advance = measureAnalyticsPdfCharacter(entry.character, entry.font, locale)
    if (current.length > 0 && width + advance > PDF_LINE_WIDTH_UNITS) {
      const breakIndex = current.findLastIndex((item, index) =>
        index > continuation.length && item.character === ' '
      )
      const head = breakIndex > 0 ? current.slice(0, breakIndex) : current
      const tail = breakIndex > 0 ? current.slice(breakIndex + 1) : []
      wrapped.push(joinAnalyticsPdfRuns(head))
      current = [
        ...[...continuation].map((character) => ({ character, font: 'primary' as const })),
        ...tail,
      ]
      width = current.reduce((total, item) =>
        total + measureAnalyticsPdfCharacter(item.character, item.font, locale), 0)
    }
    current.push(entry)
    width += advance
  }
  wrapped.push(joinAnalyticsPdfRuns(current))
  return wrapped
}

/**
 * Joins measured characters back into runs.
 *
 * @param characters - Characters with their fonts.
 * @returns Runs of consecutive characters that share a font.
 */
function joinAnalyticsPdfRuns(
  characters: readonly { character: string; font: AnalyticsPdfTextRun['font'] }[],
) {
  const runs: AnalyticsPdfTextRun[] = []
  for (const { character, font } of characters) {
    const last = runs.at(-1)
    if (last?.font === font) last.text += character
    else runs.push({ font, text: character })
  }
  return runs
}

function createPdfFontSubsetTag(fontBytes: Uint8Array) {
  const digestPrefix = createHash('sha256')
    .update(fontBytes)
    .digest()
    .readUInt32BE(0)
  let value = digestPrefix % (26 ** 6)
  let tag = ''
  for (let index = 0; index < 6; index += 1) {
    tag = String.fromCharCode(65 + (value % 26)) + tag
    value = Math.floor(value / 26)
  }
  return tag
}

/**
 * Encodes a run as a PDF string operand of its font.
 *
 * @param run - Text run.
 * @param locale - Export locale, which selects the primary font encoding.
 * @returns A hex string for the CID fonts, or a literal string for Helvetica.
 */
function createPdfTextOperand(run: AnalyticsPdfTextRun, locale: AnalyticsExportLocale) {
  if (run.font === 'fallback') return `<${toPdfUcs2Hex(run.text)}>`
  return locale === 'ja'
    ? `<${toAnalyticsPdfGlyphHex(run.text)}>`
    : `(${escapePdfText(toPdfAscii(run.text))})`
}

/**
 * Encodes BMP text as big-endian UCS-2 hex for the `UniJIS-UCS2-H` fallback font.
 *
 * @param value - Text of BMP characters.
 * @returns Upper-case hex digits, four per character.
 */
function toPdfUcs2Hex(value: string) {
  return [...value].map((character) => toPdfHexCode(character.codePointAt(0)!)).join('')
}

/** Name of the non-embedded Japanese CID font that viewers substitute with a system font. */
const PDF_FALLBACK_FONT_NAME = 'HeiseiKakuGo-W5'

/**
 * Adds the fallback font objects: a non-embedded Adobe-Japan1 CID font with the predefined
 * `UniJIS-UCS2-H` CMap, which PDF viewers draw with their own Japanese font, and a ToUnicode CMap
 * for the characters the document uses so that copying and search return the original text.
 *
 * @param objects - PDF objects; the new ones are appended.
 * @param characters - Characters the document draws with the fallback font.
 * @returns The object ID of the Type0 font.
 */
function pushAnalyticsPdfFallbackFont(objects: string[], characters: ReadonlySet<string>) {
  const descriptorObjectId = objects.push(
    `<< /Type /FontDescriptor /FontName /${PDF_FALLBACK_FONT_NAME} ` +
    '/Flags 4 /FontBBox [-92 -250 1010 922] /ItalicAngle 0 ' +
    '/Ascent 752 /Descent -221 /CapHeight 737 /StemV 114 >>',
  )
  const descendantObjectId = objects.push(
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /${PDF_FALLBACK_FONT_NAME} ` +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> ' +
    `/FontDescriptor ${descriptorObjectId} 0 R /DW 1000 >>`,
  )
  const codePoints = [...characters].map((character) => character.codePointAt(0)!).sort((a, b) => a - b)
  const blocks: string[] = []
  for (let offset = 0; offset < codePoints.length; offset += 100) {
    const block = codePoints.slice(offset, offset + 100)
    blocks.push(
      `${block.length} beginbfchar\n` +
      block.map((codePoint) => `<${toPdfHexCode(codePoint)}> <${toPdfHexCode(codePoint)}>`).join('\n') +
      '\nendbfchar',
    )
  }
  const toUnicode = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Analytics-Fallback-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n')
  const toUnicodeObjectId = objects.push(
    `<< /Length ${Buffer.byteLength(toUnicode, 'latin1')} >>\nstream\n${toUnicode}\nendstream`,
  )
  return objects.push(
    `<< /Type /Font /Subtype /Type0 /BaseFont /${PDF_FALLBACK_FONT_NAME}-UniJIS-UCS2-H ` +
    `/Encoding /UniJIS-UCS2-H /DescendantFonts [${descendantObjectId} 0 R] ` +
    `/ToUnicode ${toUnicodeObjectId} 0 R >>`,
  )
}

function toAnalyticsPdfGlyphHex(value: string) {
  return [...value].map((character) => {
    const codePoint = character.codePointAt(0)!
    if (codePoint >= 0x20 && codePoint <= 0x7E) {
      return (codePoint - 0x1F).toString(16).padStart(4, '0')
    }
    const japaneseIndex = analyticsPdfFont.japaneseGlyphs.indexOf(character)
    if (japaneseIndex < 0) {
      throw invalid(
        'AnalyticsPdfGlyphMissing',
        `Analytics PDF font does not contain the required character U+${toPdfHexCode(codePoint)}.`,
      )
    }
    const glyphId = japaneseIndex + 96
    return glyphId.toString(16).padStart(4, '0')
  }).join('').toUpperCase()
}

function createAnalyticsPdfToUnicodeCMap() {
  const mappings = [
    ...Array.from({ length: 95 }, (_, index) => ({
      glyphId: index + 1,
      unicode: index + 0x20,
    })),
    ...[...analyticsPdfFont.japaneseGlyphs].map((character, index) => ({
      glyphId: index + 96,
      unicode: character.codePointAt(0)!,
    })),
  ]
  const mappingBlocks: string[] = []
  for (let offset = 0; offset < mappings.length; offset += 100) {
    const block = mappings.slice(offset, offset + 100)
    mappingBlocks.push(
      `${block.length} beginbfchar\n` +
      block.map(({ glyphId, unicode }) =>
        `<${toPdfHexCode(glyphId)}> <${toPdfHexCode(unicode)}>`
      ).join('\n') +
      '\nendbfchar',
    )
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /NotoSansJP-Analytics-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...mappingBlocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n')
}

function toPdfHexCode(value: number) {
  return value.toString(16).padStart(4, '0').toUpperCase()
}

function toPdfAscii(value: string) {
  return value.normalize('NFKD').replace(/[^\x20-\x7E]/gu, '?')
}

function escapePdfText(value: string) {
  return value.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
}

function hashCanonical(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (!isRecord(value)) return JSON.stringify(value)
  return `{${Object.keys(value)
    .sort()
    .map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )
    .join(',')}}`
}

/** Test と local development 向けの in-memory Analytics repository です。 */
export class InMemoryAnalyticsRepository implements AnalyticsRepository {
  /** Workspace/report ごとの report definition です。 */
  private readonly reports = new Map<string, AnalyticsReport>()
  /** Workspace/snapshot ごとの immutable snapshot です。 */
  private readonly snapshots = new Map<string, AnalyticsSnapshotRecord>()
  /** Workspace/occurrence ごとの idempotent receipt です。 */
  private readonly receipts = new Map<string, AnalyticsDeliveryReceipt>()
  /** Recipient delivery index rows keyed by Workspace and record key. */
  private readonly recipientDeliveries = new Map<string, AnalyticsRecipientDelivery>()
  /** Timestamp を生成する clock です。 */
  private readonly now: () => Date

  /**
   * In-memory repository を作成します。
   *
   * @param now - Timestamp を生成する注入可能な clock です。
   */
  constructor(now: () => Date = () => new Date()) {
    this.now = now
  }

  /** Workspace report 一覧を stable keyset page で返します。 */
  async listReports(
    workspaceId: string,
    limit = DEFAULT_REPORT_LIST_LIMIT,
    cursor?: string,
  ): Promise<AnalyticsReportPage> {
    const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
    const normalizedLimit = readPositiveInteger(
      limit,
      'Analytics report list limit',
      MAX_REPORT_LIST_LIMIT,
    )
    const scopeHash = createAnalyticsReportListScopeHash(normalizedWorkspaceId)
    const exclusiveStartKey = cursor ? parseStorageCursor(cursor, scopeHash) : undefined
    const boundary = exclusiveStartKey === undefined
      ? undefined
      : readAnalyticsReportCursorBoundary(exclusiveStartKey, normalizedWorkspaceId)
    const candidates = [...this.reports.values()]
      .filter((report) => report.workspaceId === normalizedWorkspaceId)
      .sort((left, right) =>
        compareDynamoDbStringSortKeys(
          createReportRecordKey(left.id),
          createReportRecordKey(right.id),
        )
      )
      .filter((report) =>
        boundary === undefined ||
        compareDynamoDbStringSortKeys(createReportRecordKey(report.id), boundary) > 0
      )
    const page = candidates.slice(0, normalizedLimit)
    const lastReport = page.at(-1)
    return {
      reports: page.map((report) => structuredClone(report)),
      ...(candidates.length > page.length && lastReport !== undefined
        ? {
            nextCursor: createStorageCursor(scopeHash, {
              workspaceId: normalizedWorkspaceId,
              recordKey: createReportRecordKey(lastReport.id),
            }),
          }
        : {}),
    }
  }

  /** Workspace 内の report を返します。 */
  async getReport(workspaceId: string, reportId: string) {
    const report = this.reports.get(reportMapKey(workspaceId, reportId))
    return report === undefined ? undefined : structuredClone(report)
  }

  /** 新しい report を revision 1 で保存します。 */
  async createReport(
    workspaceId: string,
    ownerMemberKey: string,
    input: CreateAnalyticsReportInput,
  ) {
    const report = createReportDefinition(workspaceId, ownerMemberKey, input, this.now())
    const key = reportMapKey(report.workspaceId, report.id)
    if (this.reports.has(key)) {
      throw conflict('AnalyticsReportAlreadyExists', 'Analytics report already exists.')
    }
    const reportCount = [...this.reports.values()].filter((candidate) =>
      candidate.workspaceId === report.workspaceId
    ).length
    if (reportCount >= MAX_ANALYTICS_REPORTS_PER_WORKSPACE) {
      throw reportQuotaExceeded()
    }
    this.reports.set(key, structuredClone(report))
    return structuredClone(report)
  }

  /** Expected revision を満たす report を更新します。 */
  async updateReport(
    workspaceId: string,
    reportId: string,
    input: UpdateAnalyticsReportInput,
  ) {
    const key = reportMapKey(workspaceId, reportId)
    const current = this.reports.get(key)
    if (!current) throw reportNotFound()
    const updated = updateReportDefinition(current, input, this.now())
    this.reports.set(key, structuredClone(updated))
    return structuredClone(updated)
  }

  /** Expected revision を満たす report を削除します。 */
  async deleteReport(workspaceId: string, reportId: string, expectedRevision: number) {
    const key = reportMapKey(workspaceId, reportId)
    const current = this.reports.get(key)
    if (!current) throw reportNotFound()
    requireExpectedRevision(expectedRevision, current.revision)
    this.reports.delete(key)
  }

  /** Immutable snapshot を一度だけ保存します。 */
  async putSnapshot(record: AnalyticsSnapshotRecord) {
    const normalized = normalizeSnapshotRecord(record)
    const key = snapshotMapKey(normalized.workspaceId, normalized.id)
    const current = this.snapshots.get(key)
    if (current) {
      if (!snapshotsEquivalent(current, normalized)) throw snapshotConflict()
      return structuredClone(current)
    }
    this.snapshots.set(key, structuredClone(normalized))
    return structuredClone(normalized)
  }

  /** 保存済み immutable snapshot を返します。 */
  async getSnapshot(workspaceId: string, snapshotId: string) {
    const snapshot = this.snapshots.get(snapshotMapKey(workspaceId, snapshotId))
    return snapshot === undefined ? undefined : structuredClone(snapshot)
  }

  /** Report に紐づく immutable snapshot を stable keyset page で返します。 */
  async listSnapshots(
    workspaceId: string,
    reportId: string,
    limit = MAX_SNAPSHOT_LIST_LIMIT,
    cursor?: string,
  ): Promise<AnalyticsSnapshotPage> {
    const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
    const normalizedReportId = readIdentifier(reportId, 'Analytics report ID')
    const normalizedLimit = readPositiveInteger(
      limit,
      'Analytics snapshot list limit',
      MAX_SNAPSHOT_LIST_LIMIT,
    )
    const scopeHash = createAnalyticsSnapshotListScopeHash(
      normalizedWorkspaceId,
      normalizedReportId,
    )
    const exclusiveStartKey = cursor ? parseStorageCursor(cursor, scopeHash) : undefined
    const boundary = exclusiveStartKey === undefined
      ? undefined
      : readAnalyticsSnapshotCursorBoundary(
          exclusiveStartKey,
          normalizedWorkspaceId,
          normalizedReportId,
        )
    const candidates = [...this.snapshots.values()]
      .filter((snapshot) =>
        snapshot.workspaceId === normalizedWorkspaceId &&
        snapshot.reportId === normalizedReportId
      )
      .sort(compareSnapshots)
      .filter((snapshot) =>
        boundary === undefined ||
        compareDynamoDbStringSortKeys(createSnapshotRecordKey(snapshot), boundary) < 0
      )
    const page = candidates.slice(0, normalizedLimit)
    const lastSnapshot = page.at(-1)
    return {
      snapshots: page.map((snapshot) => structuredClone(snapshot)),
      ...(candidates.length > page.length && lastSnapshot !== undefined
        ? {
            nextCursor: createAnalyticsSnapshotListCursor(
              normalizedWorkspaceId,
              normalizedReportId,
              lastSnapshot,
            ),
          }
        : {}),
    }
  }

  /** 指定 shard で実行期限を迎えた schedule 付き report を keyset page で返します。 */
  async listDueReports(
    scheduleShard: string,
    asOf: string,
    limit: number,
    cursor?: string,
  ) {
    const normalizedScheduleShard = readAnalyticsScheduleShard(scheduleShard)
    const normalizedAsOf = normalizeIsoTimestamp(asOf, 'Analytics schedule as-of time')
    const normalizedLimit = readPositiveInteger(limit, 'Analytics schedule limit', 200)
    const scopeHash = hashCanonical({
      scheduleShard: normalizedScheduleShard,
      asOf: normalizedAsOf,
    })
    const exclusiveStartKey = cursor ? parseStorageCursor(cursor, scopeHash) : undefined
    const boundary = exclusiveStartKey === undefined
      ? undefined
      : readAnalyticsDueCursorBoundary(exclusiveStartKey)
    const candidates = [...this.reports.values()]
      .filter((report) =>
        report.schedule?.enabled === true &&
        report.schedule.nextRunAt !== undefined &&
        report.schedule.nextRunAt <= normalizedAsOf &&
        createAnalyticsScheduleShard(report.workspaceId, report.id) ===
          normalizedScheduleShard
      )
      .sort((left, right) =>
        compareDynamoDbStringSortKeys(
          createAnalyticsDueReportBoundary(left),
          createAnalyticsDueReportBoundary(right),
        )
      )
      .filter((report) =>
        boundary === undefined ||
        compareDynamoDbStringSortKeys(
          createAnalyticsDueReportBoundary(report),
          boundary,
        ) > 0
      )
    const page = candidates.slice(0, normalizedLimit)
    const hasNextPage = candidates.length > page.length
    const lastReport = page.at(-1)
    return {
      reports: page.map((report) => ({
        workspaceId: report.workspaceId,
        id: report.id,
      })),
      ...(hasNextPage && lastReport !== undefined
        ? {
            nextCursor: createStorageCursor(scopeHash, {
              nextDeliveryAtRecordKey: createAnalyticsDueReportBoundary(lastReport),
            }),
          }
        : {}),
    }
  }

  /** Schedule occurrence ごとの delivery receipt を idempotent に保存します。 */
  async putDeliveryReceipt(record: AnalyticsDeliveryReceipt) {
    const normalized = normalizeDeliveryReceipt(record)
    const key = deliveryMapKey(
      normalized.workspaceId,
      normalized.reportId,
      normalized.occurrenceKey,
    )
    const current = this.receipts.get(key)
    if (current) {
      if (!deliveryReceiptsEquivalent(current, normalized)) throw deliveryConflict()
      return { created: false, receipt: structuredClone(current) }
    }
    this.receipts.set(key, structuredClone(normalized))
    return { created: true, receipt: structuredClone(normalized) }
  }

  /** Schedule occurrence ごとの delivery receipt を返します。 */
  async getDeliveryReceipt(
    workspaceId: string,
    reportId: string,
    occurrenceKey: string,
  ) {
    const receipt = this.receipts.get(
      deliveryMapKey(workspaceId, reportId, occurrenceKey),
    )
    return receipt === undefined ? undefined : structuredClone(receipt)
  }

  /** Saves the recipient index row of a committed delivery. */
  async putRecipientDelivery(delivery: AnalyticsRecipientDelivery) {
    const normalized = normalizeRecipientDelivery(delivery)
    this.recipientDeliveries.set(
      `${normalized.workspaceId}\0${createRecipientDeliveryRecordKey(normalized)}`,
      normalized,
    )
  }

  /** Lists a recipient's deliveries, newest first. */
  async listRecipientDeliveries(
    workspaceId: string,
    recipientMemberKey: string,
    limit: number,
    cursor?: string,
  ) {
    const query = readRecipientDeliveryQuery(workspaceId, recipientMemberKey, limit, cursor)
    const rows = [...this.recipientDeliveries.entries()]
      .flatMap(([key, delivery]) => {
        const recordKey = key.slice(query.workspaceId.length + 1)
        return key.startsWith(`${query.workspaceId}\0`) && recordKey.startsWith(query.prefix)
          ? [{ recordKey, delivery }]
          : []
      })
      // Sort by code unit, like DynamoDB and the cursor boundary below, not by locale.
      .sort((left, right) => compareRecordKeysDescending(left.recordKey, right.recordKey))
      .filter((row) => query.after === undefined || row.recordKey < query.after)
    const page = rows.slice(0, query.limit)
    const last = page.at(-1)
    return {
      deliveries: page.map((row) => structuredClone(row.delivery)),
      ...(rows.length > query.limit && last !== undefined
        ? { nextCursor: createStorageCursor(query.scopeHash, { recordKey: last.recordKey }) }
        : {}),
    }
  }
}

/** DynamoDB の workspace partition に Analytics rows を保存する repository です。 */
export class DynamoDbAnalyticsRepository implements AnalyticsRepository {
  /** Analytics rows を保存する DynamoDB table 名です。 */
  private readonly tableName: string
  /** DynamoDB DocumentClient です。 */
  private readonly documentClient: DynamoDBDocumentClient
  /** Timestamp を生成する clock です。 */
  private readonly now: () => Date
  /** Schedule due query に使う GSI 名です。 */
  private readonly scheduleDueIndexName: string

  /**
   * DynamoDB repository を作成します。
   *
   * @param tableName - Analytics table 名です。
   * @param documentClient - 設定済み DocumentClient です。
   * @param options - Clock と GSI 名の設定です。
   */
  constructor(
    tableName: string,
    documentClient: DynamoDBDocumentClient,
    options: DynamoDbAnalyticsRepositoryOptions = {},
  ) {
    this.tableName = readIdentifier(tableName, 'Analytics table name')
    this.documentClient = documentClient
    this.now = options.now ?? (() => new Date())
    this.scheduleDueIndexName =
      options.scheduleDueIndexName ?? ANALYTICS_SCHEDULE_DUE_INDEX_NAME
  }

  /** Workspace report 一覧をDB側で上限指定した stable keyset page で返します。 */
  async listReports(
    workspaceId: string,
    limit = DEFAULT_REPORT_LIST_LIMIT,
    cursor?: string,
  ): Promise<AnalyticsReportPage> {
    const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
    const normalizedLimit = readPositiveInteger(
      limit,
      'Analytics report list limit',
      MAX_REPORT_LIST_LIMIT,
    )
    const scopeHash = createAnalyticsReportListScopeHash(normalizedWorkspaceId)
    const parsedStartKey = cursor ? parseStorageCursor(cursor, scopeHash) : undefined
    const exclusiveStartKey = parsedStartKey === undefined
      ? undefined
      : {
          workspaceId: normalizedWorkspaceId,
          recordKey: readAnalyticsReportCursorBoundary(
            parsedStartKey,
            normalizedWorkspaceId,
          ),
        }
    const response = await this.documentClient.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression:
        'workspaceId = :workspaceId AND begins_with(recordKey, :recordPrefix)',
      ExpressionAttributeValues: {
        ':workspaceId': normalizedWorkspaceId,
        ':recordPrefix': REPORT_RECORD_PREFIX,
      },
      ExclusiveStartKey: exclusiveStartKey,
      ConsistentRead: true,
      Limit: normalizedLimit,
      ScanIndexForward: true,
    }))
    return {
      reports: (response.Items ?? []).map(readStoredReport),
      ...(response.LastEvaluatedKey === undefined
        ? {}
        : {
            nextCursor: createStorageCursor(
              scopeHash,
              normalizeAnalyticsReportLastEvaluatedKey(
                response.LastEvaluatedKey,
                normalizedWorkspaceId,
              ),
            ),
          }),
    }
  }

  /** Workspace 内の report を返します。 */
  async getReport(workspaceId: string, reportId: string) {
    const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
    const normalizedReportId = readIdentifier(reportId, 'Analytics report ID')
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        workspaceId: normalizedWorkspaceId,
        recordKey: createReportRecordKey(normalizedReportId),
      },
      ConsistentRead: true,
    }))
    return response.Item === undefined ? undefined : readStoredReport(response.Item)
  }

  /** 新しい report を revision 1 で保存します。 */
  async createReport(
    workspaceId: string,
    ownerMemberKey: string,
    input: CreateAnalyticsReportInput,
  ) {
    const report = createReportDefinition(workspaceId, ownerMemberKey, input, this.now())
    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [{
          Update: {
            TableName: this.tableName,
            Key: {
              workspaceId: report.workspaceId,
              recordKey: REPORT_COUNT_RECORD_KEY,
            },
            UpdateExpression:
              'SET #entryType = if_not_exists(#entryType, :entryType) ' +
              'ADD #reportCount :increment',
            ConditionExpression:
              'attribute_not_exists(#reportCount) OR #reportCount < :maximum',
            ExpressionAttributeNames: {
              '#entryType': 'entryType',
              '#reportCount': 'reportCount',
            },
            ExpressionAttributeValues: {
              ':entryType': 'analytics-report-counter',
              ':increment': 1,
              ':maximum': MAX_ANALYTICS_REPORTS_PER_WORKSPACE,
            },
          },
        }, {
          Put: {
            TableName: this.tableName,
            Item: createStoredReport(report),
            ConditionExpression:
              'attribute_not_exists(workspaceId) AND attribute_not_exists(recordKey)',
          },
        }],
      }))
    } catch (error) {
      if (
        isConditionalTransactionCancellation(error) ||
        isNamedError(error, 'ConditionalCheckFailedException')
      ) {
        if (await this.getReport(report.workspaceId, report.id)) {
          throw conflict('AnalyticsReportAlreadyExists', 'Analytics report already exists.')
        }
        throw reportQuotaExceeded()
      }
      throw persistenceError(error)
    }
    return report
  }

  /** Expected revision を満たす report を更新します。 */
  async updateReport(
    workspaceId: string,
    reportId: string,
    input: UpdateAnalyticsReportInput,
  ) {
    const current = await this.getReport(workspaceId, reportId)
    if (!current) throw reportNotFound()
    const updated = updateReportDefinition(current, input, this.now())
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: createStoredReport(updated),
        ConditionExpression: '#revision = :expectedRevision',
        ExpressionAttributeNames: { '#revision': 'revision' },
        ExpressionAttributeValues: { ':expectedRevision': input.expectedRevision },
      }))
    } catch (error) {
      if (isNamedError(error, 'ConditionalCheckFailedException')) throw revisionConflict()
      throw persistenceError(error)
    }
    return updated
  }

  /** Expected revision を満たす report を削除します。 */
  async deleteReport(workspaceId: string, reportId: string, expectedRevision: number) {
    const current = await this.getReport(workspaceId, reportId)
    if (!current) throw reportNotFound()
    requireExpectedRevision(expectedRevision, current.revision)
    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [{
          Delete: {
            TableName: this.tableName,
            Key: {
              workspaceId: current.workspaceId,
              recordKey: createReportRecordKey(current.id),
            },
            ConditionExpression: '#revision = :expectedRevision',
            ExpressionAttributeNames: { '#revision': 'revision' },
            ExpressionAttributeValues: { ':expectedRevision': expectedRevision },
          },
        }, {
          Update: {
            TableName: this.tableName,
            Key: {
              workspaceId: current.workspaceId,
              recordKey: REPORT_COUNT_RECORD_KEY,
            },
            UpdateExpression: 'ADD #reportCount :decrement',
            ConditionExpression: '#reportCount > :zero',
            ExpressionAttributeNames: { '#reportCount': 'reportCount' },
            ExpressionAttributeValues: {
              ':decrement': -1,
              ':zero': 0,
            },
          },
        }],
      }))
    } catch (error) {
      if (
        isConditionalTransactionCancellation(error) ||
        isNamedError(error, 'ConditionalCheckFailedException')
      ) throw revisionConflict()
      throw persistenceError(error)
    }
  }

  /** Immutable snapshot を一度だけ保存します。 */
  async putSnapshot(record: AnalyticsSnapshotRecord) {
    const normalized = normalizeSnapshotRecord(record)
    const item = createStoredSnapshot(normalized)
    const claim = createStoredSnapshotIdClaim(normalized)
    try {
      await this.documentClient.send(new TransactWriteCommand({
        TransactItems: [{
          Put: {
            TableName: this.tableName,
            Item: claim,
            ConditionExpression:
              'attribute_not_exists(workspaceId) AND attribute_not_exists(recordKey)',
          },
        }, {
          Put: {
            TableName: this.tableName,
            Item: item,
            ConditionExpression:
              'attribute_not_exists(workspaceId) AND attribute_not_exists(recordKey)',
          },
        }],
      }))
      return normalized
    } catch (error) {
      if (
        !isConditionalTransactionCancellation(error) &&
        !isNamedError(error, 'ConditionalCheckFailedException')
      ) throw persistenceError(error)
      const current = await this.getSnapshot(normalized.workspaceId, normalized.id)
      if (current && snapshotsEquivalent(current, normalized)) return current
      throw snapshotConflict()
    }
  }

  /** 保存済み immutable snapshot を返します。 */
  async getSnapshot(workspaceId: string, snapshotId: string) {
    const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
    const normalizedSnapshotId = readIdentifier(snapshotId, 'Analytics snapshot ID')
    const claimResponse = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        workspaceId: normalizedWorkspaceId,
        recordKey: createSnapshotIdClaimRecordKey(normalizedSnapshotId),
      },
      ConsistentRead: true,
    }))
    if (claimResponse.Item !== undefined) {
      const claim = readStoredSnapshotIdClaim(claimResponse.Item)
      if (
        claim.workspaceId !== normalizedWorkspaceId ||
        claim.snapshotId !== normalizedSnapshotId
      ) {
        throw persistenceInvalid('Stored Analytics snapshot ID claim is inconsistent.')
      }
      const snapshotResponse = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        Key: {
          workspaceId: normalizedWorkspaceId,
          recordKey: claim.snapshotRecordKey,
        },
        ConsistentRead: true,
      }))
      if (snapshotResponse.Item === undefined) {
        throw persistenceInvalid('Stored Analytics snapshot ID claim is orphaned.')
      }
      const snapshot = readStoredSnapshot(snapshotResponse.Item)
      if (snapshot.id !== normalizedSnapshotId) {
        throw persistenceInvalid('Stored Analytics snapshot ID claim target is inconsistent.')
      }
      if (createSnapshotRecordKey(snapshot) !== claim.snapshotRecordKey) {
        throw persistenceInvalid('Stored Analytics snapshot ID claim target key is inconsistent.')
      }
      return snapshot
    }
    return undefined
  }

  /** Report に紐づく immutable snapshot をDB側の stable keyset page で返します。 */
  async listSnapshots(
    workspaceId: string,
    reportId: string,
    limit = MAX_SNAPSHOT_LIST_LIMIT,
    cursor?: string,
  ): Promise<AnalyticsSnapshotPage> {
    const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
    const normalizedReportId = readIdentifier(reportId, 'Analytics report ID')
    const normalizedLimit = readPositiveInteger(
      limit,
      'Analytics snapshot list limit',
      MAX_SNAPSHOT_LIST_LIMIT,
    )
    const scopeHash = createAnalyticsSnapshotListScopeHash(
      normalizedWorkspaceId,
      normalizedReportId,
    )
    const parsedStartKey = cursor ? parseStorageCursor(cursor, scopeHash) : undefined
    const exclusiveStartKey = parsedStartKey === undefined
      ? undefined
      : {
          workspaceId: normalizedWorkspaceId,
          recordKey: readAnalyticsSnapshotCursorBoundary(
            parsedStartKey,
            normalizedWorkspaceId,
            normalizedReportId,
          ),
        }
    const response = await this.documentClient.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression:
        'workspaceId = :workspaceId AND begins_with(recordKey, :recordPrefix)',
      ExpressionAttributeValues: {
        ':workspaceId': normalizedWorkspaceId,
        ':recordPrefix': createSnapshotReportPrefix(normalizedReportId),
      },
      ExclusiveStartKey: exclusiveStartKey,
      ConsistentRead: true,
      Limit: normalizedLimit,
      ScanIndexForward: false,
    }))
    return {
      snapshots: (response.Items ?? []).map(readStoredSnapshot),
      ...(response.LastEvaluatedKey === undefined
        ? {}
        : {
            nextCursor: createStorageCursor(
              scopeHash,
              normalizeAnalyticsSnapshotLastEvaluatedKey(
                response.LastEvaluatedKey,
                normalizedWorkspaceId,
                normalizedReportId,
              ),
            ),
          }),
    }
  }

  /**
   * Reads the history rows of the given Work Items with strongly consistent BatchGetItem.
   *
   * Callers compare each row's covered revision with the canonical revision, so a stale read only
   * sends that Work Item to the audit timeline. Malformed rows are skipped for the same reason.
   *
   * @param workspaceId - Workspace that owns the rows.
   * @param workItems - Team and Work Item IDs to read.
   * @returns The valid rows that exist, in no particular order.
   */
  async getWorkItemHistoryRows(
    workspaceId: string,
    workItems: readonly Pick<AnalyticsWorkItemHistoryKey, 'teamId' | 'workItemId'>[],
  ): Promise<AnalyticsWorkItemHistoryRow[]> {
    const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
    const recordKeys = [...new Set(workItems.map((workItem) =>
      createAnalyticsWorkItemHistoryRecordKey(workItem.teamId, workItem.workItemId)
    ))]
    const chunks: string[][] = []
    for (let index = 0; index < recordKeys.length; index += ANALYTICS_HISTORY_BATCH_GET_SIZE) {
      chunks.push(recordKeys.slice(index, index + ANALYTICS_HISTORY_BATCH_GET_SIZE))
    }
    const rows: AnalyticsWorkItemHistoryRow[] = []
    const budget = { bytes: 0 }
    let nextChunk = 0
    /** Reads the next unassigned chunk until every chunk has been read. */
    const readChunks = async () => {
      while (nextChunk < chunks.length) {
        const chunk = chunks[nextChunk]
        nextChunk += 1
        if (!chunk) return
        rows.push(...await this.batchGetWorkItemHistoryRows(normalizedWorkspaceId, chunk, budget))
      }
    }
    await Promise.all(Array.from(
      { length: Math.min(ANALYTICS_HISTORY_BATCH_GET_CONCURRENCY, chunks.length) },
      readChunks,
    ))
    return rows
  }

  /**
   * Reads one BatchGetItem chunk of history rows, retrying unprocessed keys.
   *
   * @param workspaceId - Workspace that owns the rows.
   * @param recordKeys - At most 100 history record keys.
   * @param budget - Serialized bytes of rows kept so far by the whole read, shared by all chunks.
   * @returns The valid rows that exist.
   * @throws When DynamoDB keeps returning unprocessed keys, or the rows exceed the byte budget.
   */
  private async batchGetWorkItemHistoryRows(
    workspaceId: string,
    recordKeys: readonly string[],
    budget: { bytes: number },
  ) {
    const rows: AnalyticsWorkItemHistoryRow[] = []
    let pending = recordKeys.map((recordKey) => ({ workspaceId, recordKey }))
    // BatchGetItem also returns unprocessed keys when one partition exceeds 1 MB per call, which
    // is normal for large history rows. Only calls that make no progress count as failed attempts.
    let stalledAttempts = 0
    while (pending.length > 0 && stalledAttempts < ANALYTICS_HISTORY_BATCH_GET_MAX_ATTEMPTS) {
      if (stalledAttempts > 0) {
        await new Promise((resolve) => setTimeout(resolve, 2 ** stalledAttempts * 25))
      }
      const requested = pending.length
      const response = await this.documentClient.send(new BatchGetCommand({
        RequestItems: {
          // Strongly consistent so a retention change already written to the row is never read
          // back with the old expiry; it costs twice the read units of an eventual read.
          [this.tableName]: { Keys: pending, ConsistentRead: true },
        },
      }))
      for (const item of response.Responses?.[this.tableName] ?? []) {
        if (item.workspaceId !== workspaceId) continue
        if (
          typeof item.recordKey !== 'string' ||
          !item.recordKey.startsWith(ANALYTICS_WORK_ITEM_HISTORY_RECORD_PREFIX)
        ) continue
        const row = parseStoredAnalyticsWorkItemHistoryRow(item)
        if (!row) continue
        budget.bytes += measureAnalyticsWorkItemHistoryRow(row)
        if (budget.bytes > ANALYTICS_HISTORY_ROW_BYTE_LIMIT) {
          throw new AnalyticsError(
            413,
            'AnalyticsHistoryLimitExceeded',
            'Analytics history for the authorized Work Items exceeds the safe query limit. Narrow the report scope.',
          )
        }
        rows.push(row)
      }
      pending = (response.UnprocessedKeys?.[this.tableName]?.Keys ?? []).flatMap((key) =>
        typeof key.workspaceId === 'string' && typeof key.recordKey === 'string'
          ? [{ workspaceId: key.workspaceId, recordKey: key.recordKey }]
          : []
      )
      stalledAttempts = pending.length < requested ? 0 : stalledAttempts + 1
    }
    if (pending.length > 0) {
      throw new AnalyticsError(
        503,
        'AnalyticsHistoryReadUnavailable',
        'Analytics history could not be read. Retry the request.',
      )
    }
    return rows
  }

  /** 指定 shard で実行期限を迎えた schedule 付き report を keyset page で返します。 */
  async listDueReports(
    scheduleShard: string,
    asOf: string,
    limit: number,
    cursor?: string,
  ) {
    const normalizedScheduleShard = readAnalyticsScheduleShard(scheduleShard)
    const normalizedAsOf = normalizeIsoTimestamp(asOf, 'Analytics schedule as-of time')
    const normalizedLimit = readPositiveInteger(limit, 'Analytics schedule limit', 200)
    const scopeHash = hashCanonical({
      indexName: this.scheduleDueIndexName,
      scheduleShard: normalizedScheduleShard,
      asOf: normalizedAsOf,
    })
    const exclusiveStartKey = cursor ? parseStorageCursor(cursor, scopeHash) : undefined
    const response = await this.documentClient.send(new QueryCommand({
      TableName: this.tableName,
      IndexName: this.scheduleDueIndexName,
      KeyConditionExpression:
        'scheduleShard = :scheduleShard AND nextDeliveryAtRecordKey <= :upperBound',
      ExpressionAttributeValues: {
        ':scheduleShard': normalizedScheduleShard,
        ':upperBound': createAnalyticsDueUpperBound(normalizedAsOf),
      },
      ExclusiveStartKey: exclusiveStartKey,
      Limit: normalizedLimit,
      ScanIndexForward: true,
    }))
    return {
      reports: (response.Items ?? []).map(readStoredDueReportReference),
      ...(response.LastEvaluatedKey === undefined
        ? {}
        : { nextCursor: createStorageCursor(scopeHash, response.LastEvaluatedKey) }),
    }
  }

  /** Schedule occurrence ごとの delivery receipt を idempotent に保存します。 */
  async putDeliveryReceipt(record: AnalyticsDeliveryReceipt) {
    const normalized = normalizeDeliveryReceipt(record)
    const item = createStoredDeliveryReceipt(normalized)
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(workspaceId) AND attribute_not_exists(recordKey)',
      }))
      return { created: true, receipt: normalized }
    } catch (error) {
      if (!isNamedError(error, 'ConditionalCheckFailedException')) throw persistenceError(error)
      const response = await this.documentClient.send(new GetCommand({
        TableName: this.tableName,
        Key: {
          workspaceId: normalized.workspaceId,
          recordKey: item.recordKey,
        },
        ConsistentRead: true,
      }))
      const current = response.Item && isStoredAnalyticsDeliveryReceipt(response.Item)
        ? readStoredDeliveryReceipt(response.Item)
        : undefined
      if (current && deliveryReceiptsEquivalent(current, normalized)) {
        return { created: false, receipt: current }
      }
      throw deliveryConflict()
    }
  }

  /** Schedule occurrence ごとの delivery receipt を強整合 read で返します。 */
  async getDeliveryReceipt(
    workspaceId: string,
    reportId: string,
    occurrenceKey: string,
  ) {
    const normalizedWorkspaceId = readIdentifier(
      workspaceId,
      'Analytics delivery Workspace ID',
    )
    const normalizedReportId = readIdentifier(reportId, 'Analytics delivery report ID')
    const normalizedOccurrenceKey = readIdentifier(
      occurrenceKey,
      'Analytics delivery occurrence key',
    )
    const response = await this.documentClient.send(new GetCommand({
      TableName: this.tableName,
      Key: {
        workspaceId: normalizedWorkspaceId,
        recordKey: createAnalyticsDeliveryRecordKey(
          normalizedReportId,
          normalizedOccurrenceKey,
        ),
      },
      ConsistentRead: true,
    }))
    return response.Item === undefined
      ? undefined
      : readStoredDeliveryReceipt(response.Item)
  }

  /** Saves the recipient index row of a committed delivery; the row is the same on every retry. */
  async putRecipientDelivery(delivery: AnalyticsRecipientDelivery) {
    const normalized = normalizeRecipientDelivery(delivery)
    try {
      await this.documentClient.send(new PutCommand({
        TableName: this.tableName,
        Item: {
          ...normalized,
          entryType: 'analytics-delivery-recipient',
          recordKey: createRecipientDeliveryRecordKey(normalized),
        },
      }))
    } catch (error) {
      throw persistenceError(error)
    }
  }

  /** Lists a recipient's deliveries, newest first. */
  async listRecipientDeliveries(
    workspaceId: string,
    recipientMemberKey: string,
    limit: number,
    cursor?: string,
  ) {
    const query = readRecipientDeliveryQuery(workspaceId, recipientMemberKey, limit, cursor)
    const response = await this.documentClient.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression:
        'workspaceId = :workspaceId AND begins_with(recordKey, :recordPrefix)',
      ExpressionAttributeValues: {
        ':workspaceId': query.workspaceId,
        ':recordPrefix': query.prefix,
      },
      ...(query.after === undefined
        ? {}
        : { ExclusiveStartKey: { workspaceId: query.workspaceId, recordKey: query.after } }),
      Limit: query.limit,
      ScanIndexForward: false,
    }))
    const lastRecordKey = response.LastEvaluatedKey?.recordKey
    return {
      deliveries: (response.Items ?? []).map(readStoredRecipientDelivery),
      ...(typeof lastRecordKey === 'string' && lastRecordKey.startsWith(query.prefix)
        ? { nextCursor: createStorageCursor(query.scopeHash, { recordKey: lastRecordKey }) }
        : {}),
    }
  }
}

/**
 * Creates the record key of a recipient delivery row: the recipient's hashed member key, then the
 * delivery instant, report, and snapshot, so one query lists a recipient's deliveries newest first.
 *
 * @param delivery - Normalized delivery.
 * @returns The record key.
 */
function createRecipientDeliveryRecordKey(delivery: AnalyticsRecipientDelivery) {
  // The snapshot ID tells apart two deliveries of one occurrence after a report edit re-runs it;
  // a retry of the same receipt keeps its snapshot ID and so rewrites the same row.
  return `${createRecipientDeliveryPrefix(delivery.recipientMemberKey)}${delivery.deliveredAt}#${delivery.reportId}#${delivery.snapshotId}`
}

/**
 * Creates the record key prefix of one recipient's delivery rows.
 *
 * @param recipientMemberKey - Recipient member key.
 * @returns The prefix; the member key is hashed so it never appears in the key.
 */
function createRecipientDeliveryPrefix(recipientMemberKey: string) {
  const digest = createHash('sha256').update(recipientMemberKey).digest('hex').slice(0, 32)
  return `${DELIVERY_RECIPIENT_RECORD_PREFIX}${digest}#`
}

/**
 * Validates a recipient delivery.
 *
 * @param delivery - Delivery to save or a stored row.
 * @returns The normalized delivery.
 */
function normalizeRecipientDelivery(delivery: AnalyticsRecipientDelivery): AnalyticsRecipientDelivery {
  if (delivery.format !== 'csv' && delivery.format !== 'pdf') {
    throw persistenceInvalid('Analytics recipient delivery format is invalid.')
  }
  return {
    workspaceId: readIdentifier(delivery.workspaceId, 'Analytics delivery Workspace ID'),
    recipientMemberKey: readIdentifier(delivery.recipientMemberKey, 'Analytics delivery recipient'),
    reportId: readIdentifier(delivery.reportId, 'Analytics delivery report ID'),
    snapshotId: readIdentifier(delivery.snapshotId, 'Analytics delivery snapshot ID'),
    format: delivery.format,
    deliveredAt: normalizeIsoTimestamp(delivery.deliveredAt, 'Analytics delivery instant'),
  }
}

/**
 * Reads a stored recipient delivery row.
 *
 * @param value - Stored row.
 * @returns The delivery.
 */
function readStoredRecipientDelivery(value: Record<string, unknown>): AnalyticsRecipientDelivery {
  if (
    value.entryType !== 'analytics-delivery-recipient' ||
    typeof value.workspaceId !== 'string' ||
    typeof value.recipientMemberKey !== 'string' ||
    typeof value.reportId !== 'string' ||
    typeof value.snapshotId !== 'string' ||
    (value.format !== 'csv' && value.format !== 'pdf') ||
    typeof value.deliveredAt !== 'string' ||
    typeof value.recordKey !== 'string'
  ) {
    throw persistenceInvalid('Stored Analytics recipient delivery row is invalid.')
  }
  const delivery = normalizeRecipientDelivery({
    workspaceId: value.workspaceId,
    recipientMemberKey: value.recipientMemberKey,
    reportId: value.reportId,
    snapshotId: value.snapshotId,
    format: value.format,
    deliveredAt: value.deliveredAt,
  })
  // A row whose fields name another recipient than its key would leak into the wrong list.
  if (createRecipientDeliveryRecordKey(delivery) !== value.recordKey) {
    throw persistenceInvalid('Stored Analytics recipient delivery row does not match its key.')
  }
  return delivery
}

/**
 * Orders record keys newest first by UTF-16 code unit, the order DynamoDB sorts keys in and the
 * order the cursor boundary uses.
 *
 * @param left - First record key.
 * @param right - Second record key.
 * @returns A negative number when `left` sorts first.
 */
function compareRecordKeysDescending(left: string, right: string) {
  if (left === right) return 0
  return left > right ? -1 : 1
}

/**
 * Validates a recipient delivery list request and its cursor.
 *
 * The cursor is bound to the Workspace and recipient, and its boundary must lie inside the
 * recipient's rows, so a cursor never reads another member's deliveries.
 *
 * @param workspaceId - Workspace ID.
 * @param recipientMemberKey - Recipient member key.
 * @param limit - Requested page size.
 * @param cursor - Cursor of a previous page.
 * @returns The validated query.
 */
function readRecipientDeliveryQuery(
  workspaceId: string,
  recipientMemberKey: string,
  limit: number,
  cursor: string | undefined,
) {
  const normalizedWorkspaceId = readIdentifier(workspaceId, 'Analytics delivery Workspace ID')
  const normalizedRecipient = readIdentifier(recipientMemberKey, 'Analytics delivery recipient')
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ANALYTICS_RECIPIENT_DELIVERY_PAGE) {
    throw invalid('AnalyticsLimitInvalid', 'Analytics delivery page size is invalid.')
  }
  const prefix = createRecipientDeliveryPrefix(normalizedRecipient)
  const scopeHash = createHash('sha256')
    .update(`recipient-deliveries\0${normalizedWorkspaceId}\0${prefix}`)
    .digest('hex')
  let after: string | undefined
  if (cursor !== undefined) {
    const key = parseStorageCursor(cursor, scopeHash)
    if (typeof key.recordKey !== 'string' || !key.recordKey.startsWith(prefix)) {
      throw invalid('AnalyticsCursorInvalid', 'Analytics continuation cursor does not match this query.')
    }
    after = key.recordKey
  }
  return { workspaceId: normalizedWorkspaceId, prefix, scopeHash, limit, after }
}

function createReportDefinition(
  workspaceId: string,
  ownerMemberKey: string,
  input: CreateAnalyticsReportInput,
  now: Date,
): AnalyticsReport {
  if (!isRecord(input)) {
    throw invalid('AnalyticsReportInvalid', 'Analytics report input must be an object.')
  }
  const timestamp = normalizeClockValue(now)
  const visibility = readVisibility(input.visibility)
  const teamId = input.teamId === undefined
    ? undefined
    : readIdentifier(input.teamId, 'Analytics report Team ID')
  const projectId = input.projectId === undefined
    ? undefined
    : readIdentifier(input.projectId, 'Analytics report Project ID')
  validateVisibilityScope(visibility, teamId, projectId)
  return {
    schemaVersion: ANALYTICS_SCHEMA_VERSION,
    id: readRouteSafeReportId(input.id),
    workspaceId: readIdentifier(workspaceId, 'Workspace ID'),
    name: readText(input.name, 'Analytics report name', 200),
    ...(input.description === undefined
      ? {}
      : { description: readText(input.description, 'Analytics report description', 4_000) }),
    visibility,
    ...(teamId === undefined ? {} : { teamId }),
    ...(projectId === undefined ? {} : { projectId }),
    ownerMemberKey: readIdentifier(ownerMemberKey, 'Analytics report owner member key'),
    timeZone: normalizeTimeZone(input.timeZone, 'Analytics report time zone'),
    revision: 1,
    filter: normalizeFilter(input.filter),
    ...(input.forecastBaseline === undefined
      ? {}
      : {
          forecastBaseline: normalizeDateRange(
            input.forecastBaseline,
            'Analytics forecast baseline',
          ),
        }),
    ...withForecastWeighting(readForecastWeighting(input.forecastWeighting)),
    widgets: normalizeWidgets(input.widgets),
    ...(input.schedule === undefined ? {} : { schedule: normalizeSchedule(input.schedule, now) }),
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

function updateReportDefinition(
  current: AnalyticsReport,
  input: UpdateAnalyticsReportInput,
  now: Date,
): AnalyticsReport {
  if (!isRecord(input)) {
    throw invalid('AnalyticsReportInvalid', 'Analytics report update must be an object.')
  }
  requireExpectedRevision(input.expectedRevision, current.revision)
  const visibility = input.visibility === undefined
    ? current.visibility
    : readVisibility(input.visibility)
  const teamId = input.teamId === undefined
    ? current.teamId
    : input.teamId === null
      ? undefined
      : readIdentifier(input.teamId, 'Analytics report Team ID')
  const projectId = input.projectId === undefined
    ? current.projectId
    : input.projectId === null
      ? undefined
      : readIdentifier(input.projectId, 'Analytics report Project ID')
  validateVisibilityScope(visibility, teamId, projectId)
  const description = input.description === undefined
    ? current.description
    : input.description === null
      ? undefined
      : readText(input.description, 'Analytics report description', 4_000)
  const schedule = input.schedule === undefined
    ? current.schedule
    : input.schedule === null
      ? undefined
      : normalizeSchedule(input.schedule, now)
  const forecastBaseline = input.forecastBaseline === undefined
    ? current.forecastBaseline
    : input.forecastBaseline === null
      ? undefined
      : normalizeDateRange(input.forecastBaseline, 'Analytics forecast baseline')
  const forecastWeighting = input.forecastWeighting === undefined
    ? current.forecastWeighting
    : input.forecastWeighting === null
      ? undefined
      : readForecastWeighting(input.forecastWeighting)
  return {
    ...structuredClone(current),
    name: input.name === undefined
      ? current.name
      : readText(input.name, 'Analytics report name', 200),
    ...(description === undefined ? { description: undefined } : { description }),
    visibility,
    ...(teamId === undefined ? { teamId: undefined } : { teamId }),
    ...(projectId === undefined ? { projectId: undefined } : { projectId }),
    timeZone: input.timeZone === undefined
      ? current.timeZone
      : normalizeTimeZone(input.timeZone, 'Analytics report time zone'),
    revision: current.revision + 1,
    filter: input.filter === undefined ? structuredClone(current.filter) : normalizeFilter(input.filter),
    ...(forecastBaseline === undefined
      ? { forecastBaseline: undefined }
      : { forecastBaseline }),
    ...(forecastWeighting === undefined ? { forecastWeighting: undefined } : { forecastWeighting }),
    widgets: input.widgets === undefined
      ? structuredClone(current.widgets)
      : normalizeWidgets(input.widgets),
    ...(schedule === undefined ? { schedule: undefined } : { schedule }),
    updatedAt: normalizeClockValue(now),
  }
}

function normalizeStoredReport(value: unknown): AnalyticsReport {
  if (!isRecord(value) || value.schemaVersion !== ANALYTICS_SCHEMA_VERSION) {
    throw persistenceInvalid('Stored Analytics report schema is invalid.')
  }
  const visibility = readVisibility(value.visibility)
  const teamId = value.teamId === undefined
    ? undefined
    : readIdentifier(value.teamId, 'Stored Analytics report Team ID')
  const projectId = value.projectId === undefined
    ? undefined
    : readIdentifier(value.projectId, 'Stored Analytics report Project ID')
  validateVisibilityScope(visibility, teamId, projectId)
  const description = value.description === undefined
    ? undefined
    : readText(value.description, 'Stored Analytics report description', 4_000)
  const schedule = value.schedule === undefined
    ? undefined
    : normalizeSchedule(value.schedule, undefined, true)
  const forecastBaseline = value.forecastBaseline === undefined
    ? undefined
    : normalizeDateRange(value.forecastBaseline, 'Stored Analytics forecast baseline')
  return {
    schemaVersion: ANALYTICS_SCHEMA_VERSION,
    id: readIdentifier(value.id, 'Stored Analytics report ID'),
    workspaceId: readIdentifier(value.workspaceId, 'Stored Analytics Workspace ID'),
    name: readText(value.name, 'Stored Analytics report name', 200),
    ...(description === undefined ? {} : { description }),
    visibility,
    ...(teamId === undefined ? {} : { teamId }),
    ...(projectId === undefined ? {} : { projectId }),
    ownerMemberKey: readIdentifier(
      value.ownerMemberKey,
      'Stored Analytics report owner member key',
    ),
    timeZone: normalizeTimeZone(value.timeZone, 'Stored Analytics report time zone'),
    revision: readPositiveInteger(value.revision, 'Stored Analytics report revision'),
    filter: normalizeFilter(value.filter as AnalyticsFilter),
    ...(forecastBaseline === undefined ? {} : { forecastBaseline }),
    ...withForecastWeighting(readForecastWeighting(value.forecastWeighting)),
    widgets: normalizeWidgets(value.widgets),
    ...(schedule === undefined ? {} : { schedule }),
    createdAt: normalizeIsoTimestamp(value.createdAt, 'Stored Analytics report creation time'),
    updatedAt: normalizeIsoTimestamp(value.updatedAt, 'Stored Analytics report update time'),
  }
}

function normalizeSchedule(
  value: unknown,
  now?: Date,
  requireStoredNextRunAt = false,
): AnalyticsSchedule {
  if (!isRecord(value)) {
    throw invalid('AnalyticsScheduleInvalid', 'Analytics schedule must be an object.')
  }
  const frequency = value.frequency
  if (frequency !== 'daily' && frequency !== 'weekly' && frequency !== 'monthly') {
    throw invalid('AnalyticsScheduleInvalid', 'Analytics schedule frequency is invalid.')
  }
  const localTime = readText(value.localTime, 'Analytics schedule local time', 5)
  if (!LOCAL_TIME_PATTERN.test(localTime)) {
    throw invalid('AnalyticsScheduleInvalid', 'Analytics schedule local time must use HH:mm.')
  }
  const dayOfWeek = value.dayOfWeek === undefined
    ? undefined
    : readIntegerInRange(value.dayOfWeek, 'Analytics schedule day of week', 0, 6)
  const dayOfMonth = value.dayOfMonth === undefined
    ? undefined
    : readIntegerInRange(value.dayOfMonth, 'Analytics schedule day of month', 1, 31)
  if (frequency === 'weekly' && dayOfWeek === undefined) {
    throw invalid('AnalyticsScheduleInvalid', 'Weekly Analytics schedule requires a day of week.')
  }
  if (frequency === 'monthly' && dayOfMonth === undefined) {
    throw invalid('AnalyticsScheduleInvalid', 'Monthly Analytics schedule requires a day of month.')
  }
  if (frequency !== 'weekly' && dayOfWeek !== undefined) {
    throw invalid(
      'AnalyticsScheduleInvalid',
      'Only weekly Analytics schedules can specify a day of week.',
    )
  }
  if (frequency !== 'monthly' && dayOfMonth !== undefined) {
    throw invalid(
      'AnalyticsScheduleInvalid',
      'Only monthly Analytics schedules can specify a day of month.',
    )
  }
  if (!Array.isArray(value.recipientMemberKeys)) {
    throw invalid(
      'AnalyticsScheduleInvalid',
      'Analytics schedule recipient member keys must be an array.',
    )
  }
  const recipientMemberKeys = [...new Set(value.recipientMemberKeys.map((candidate) =>
    readIdentifier(candidate, 'Analytics schedule recipient member key')
  ))].sort()
  if (recipientMemberKeys.length === 0) {
    throw invalid('AnalyticsScheduleInvalid', 'Analytics schedule requires a recipient.')
  }
  if (recipientMemberKeys.length > ANALYTICS_SCHEDULE_RECIPIENT_LIMIT) {
    throw new AnalyticsError(
      413,
      'AnalyticsScheduleRecipientLimitExceeded',
      'Analytics schedule recipients exceed the safe processing limit.',
    )
  }
  if (value.format !== 'csv' && value.format !== 'pdf') {
    throw invalid('AnalyticsScheduleInvalid', 'Analytics schedule format is invalid.')
  }
  const enabled = readBoolean(value.enabled, 'Analytics schedule enabled')
  let nextRunAt = value.nextRunAt === undefined
    ? undefined
    : normalizeIsoTimestamp(value.nextRunAt, 'Analytics schedule next run time')
  const schedule: AnalyticsSchedule = {
    enabled,
    frequency,
    timeZone: normalizeTimeZone(value.timeZone, 'Analytics schedule time zone'),
    localTime,
    ...(dayOfWeek === undefined ? {} : { dayOfWeek }),
    ...(dayOfMonth === undefined ? {} : { dayOfMonth }),
    recipientMemberKeys,
    format: value.format,
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
  }
  if (enabled && nextRunAt === undefined && now !== undefined) {
    nextRunAt = calculateAnalyticsNextRunAt(schedule, normalizeClockValue(now))
    schedule.nextRunAt = nextRunAt
  }
  if (enabled && nextRunAt === undefined && requireStoredNextRunAt) {
    throw persistenceInvalid('Stored enabled Analytics schedule is missing its next run time.')
  }
  if (!enabled) delete schedule.nextRunAt
  return schedule
}

function normalizeSnapshotRecord(record: AnalyticsSnapshotRecord): AnalyticsSnapshotRecord {
  if (!isRecord(record)) {
    throw invalid('AnalyticsSnapshotInvalid', 'Analytics snapshot record must be an object.')
  }
  const query = normalizeAnalyticsQuery(record.query as AnalyticsQueryInput).query
  const snapshot = normalizeSnapshot(record.snapshot as AnalyticsSnapshot)
  if (snapshot.queryHash !== hashCanonical(query)) {
    throw invalid(
      'AnalyticsSnapshotQueryMismatch',
      'Analytics snapshot query does not match its immutable record query.',
    )
  }
  if (snapshot.asOf !== query.asOf || snapshot.timeZone !== query.timeZone) {
    throw invalid(
      'AnalyticsSnapshotQueryMismatch',
      'Analytics snapshot time scope does not match its immutable record query.',
    )
  }
  validateSnapshotQueryAlignment(snapshot, query)
  const reportId = record.reportId === undefined
    ? undefined
    : readIdentifier(record.reportId, 'Analytics snapshot report ID')
  const reportRevision = record.reportRevision === undefined
    ? undefined
    : readPositiveInteger(record.reportRevision, 'Analytics snapshot report revision')
  if ((reportId === undefined) !== (reportRevision === undefined)) {
    throw invalid(
      'AnalyticsSnapshotInvalid',
      'Analytics snapshot report ID and revision must be specified together.',
    )
  }
  const normalized: AnalyticsSnapshotRecord = {
    id: readIdentifier(record.id, 'Analytics snapshot ID'),
    workspaceId: readIdentifier(record.workspaceId, 'Analytics snapshot Workspace ID'),
    ...(reportId === undefined ? {} : { reportId }),
    ...(reportRevision === undefined ? {} : { reportRevision }),
    createdByMemberKey: readIdentifier(
      record.createdByMemberKey,
      'Analytics snapshot creator member key',
    ),
    createdAt: normalizeIsoTimestamp(record.createdAt, 'Analytics snapshot creation time'),
    query,
    snapshot,
  }
  validateAnalyticsSnapshotRecordSize(normalized)
  return normalized
}

function validateSnapshotQueryAlignment(
  snapshot: AnalyticsSnapshot,
  query: AnalyticsQueryInput,
) {
  if (canonicalJson(snapshot.filter) !== canonicalJson(query.filter)) {
    throw invalid(
      'AnalyticsSnapshotQueryMismatch',
      'Analytics snapshot filter does not match its immutable record query.',
    )
  }
  if (snapshot.widgets.length !== query.widgets.length) {
    throw invalid(
      'AnalyticsSnapshotQueryMismatch',
      'Analytics snapshot widgets do not match its immutable record query.',
    )
  }
  for (const [index, widget] of query.widgets.entries()) {
    const result = snapshot.widgets[index]
    const calendarGroup = widget.groupBy === undefined ||
      widget.groupBy.dimension === 'day' ||
      widget.groupBy.dimension === 'week' ||
      widget.groupBy.dimension === 'month'
    const expectsSeries = widget.type === 'chart' && calendarGroup
    if (
      !isRecord(result) ||
      result.widgetId !== widget.id ||
      result.metric !== widget.metric ||
      !isRecord(result.definition) ||
      canonicalJson(result.definition) !==
        canonicalJson(resolveAnalyticsMetricDefinition(widget.metric, widget.weighting)) ||
      !Array.isArray(result.series) ||
      !Array.isArray(result.groups) ||
      !Array.isArray(result.rows) ||
      !Array.isArray(result.warnings) ||
      result.warnings.some((warning) => typeof warning !== 'string') ||
      (!expectsSeries && result.series.length > 0) ||
      // A Milestone trend groups by Milestone whatever its group-by is.
      (widget.groupBy === undefined && widget.metric !== 'milestone-trend' && result.groups.length > 0) ||
      (widget.type !== 'table' && result.rows.length > 0)
    ) {
      throw invalid(
        'AnalyticsSnapshotQueryMismatch',
        'Analytics snapshot widget payload does not match its immutable record query.',
      )
    }
  }
  if (
    canonicalJson(snapshot.forecast.baseline) !==
      canonicalJson(query.forecastBaseline)
  ) {
    throw invalid(
      'AnalyticsSnapshotQueryMismatch',
      'Analytics snapshot forecast baseline does not match its immutable record query.',
    )
  }
}

function normalizeDeliveryReceipt(record: AnalyticsDeliveryReceipt): AnalyticsDeliveryReceipt {
  if (!isRecord(record)) {
    throw invalid('AnalyticsDeliveryInvalid', 'Analytics delivery receipt must be an object.')
  }
  if (record.format !== 'csv' && record.format !== 'pdf') {
    throw invalid('AnalyticsDeliveryInvalid', 'Analytics delivery format is invalid.')
  }
  if (!Array.isArray(record.recipientMemberKeys)) {
    throw invalid(
      'AnalyticsDeliveryInvalid',
      'Analytics delivery recipient member keys must be an array.',
    )
  }
  const recipientMemberKeys = [...new Set(record.recipientMemberKeys.map((candidate) =>
    readIdentifier(candidate, 'Analytics delivery recipient member key')
  ))].sort()
  if (recipientMemberKeys.length === 0) {
    throw invalid('AnalyticsDeliveryInvalid', 'Analytics delivery requires a recipient.')
  }
  return {
    workspaceId: readIdentifier(record.workspaceId, 'Analytics delivery Workspace ID'),
    reportId: readIdentifier(record.reportId, 'Analytics delivery report ID'),
    occurrenceKey: readIdentifier(record.occurrenceKey, 'Analytics delivery occurrence key'),
    reportRevision: readPositiveInteger(
      record.reportRevision,
      'Analytics delivery report revision',
    ),
    format: record.format,
    snapshotId: readIdentifier(record.snapshotId, 'Analytics delivery snapshot ID'),
    recipientMemberKeys,
    createdAt: normalizeIsoTimestamp(record.createdAt, 'Analytics delivery creation time'),
  }
}

function createStoredReport(report: AnalyticsReport): StoredAnalyticsReport {
  const scheduled = report.schedule?.enabled === true && report.schedule.nextRunAt !== undefined
  return {
    ...structuredClone(report),
    entryType: 'analytics-report',
    recordKey: createReportRecordKey(report.id),
    ...(scheduled
      ? { scheduleShard: createAnalyticsScheduleShard(report.workspaceId, report.id) }
      : {}),
    ...(scheduled
      ? {
          nextDeliveryAtRecordKey: createAnalyticsNextDeliveryAtRecordKey(
            report.schedule!.nextRunAt!,
            report.workspaceId,
            report.id,
          ),
        }
      : {}),
  }
}

function createStoredSnapshot(record: AnalyticsSnapshotRecord): StoredAnalyticsSnapshot {
  return {
    ...structuredClone(record),
    entryType: 'analytics-snapshot',
    recordKey: createSnapshotRecordKey(record),
  }
}

function createStoredSnapshotIdClaim(
  record: AnalyticsSnapshotRecord,
): StoredAnalyticsSnapshotIdClaim {
  return {
    workspaceId: record.workspaceId,
    entryType: 'analytics-snapshot-id',
    recordKey: createSnapshotIdClaimRecordKey(record.id),
    snapshotId: record.id,
    snapshotRecordKey: createSnapshotRecordKey(record),
  }
}

function createStoredDeliveryReceipt(
  receipt: AnalyticsDeliveryReceipt,
): StoredAnalyticsDeliveryReceipt {
  return {
    ...structuredClone(receipt),
    entryType: 'analytics-delivery',
    recordKey: createAnalyticsDeliveryRecordKey(receipt.reportId, receipt.occurrenceKey),
  }
}

function readStoredReport(value: Record<string, unknown>) {
  if (!isStoredAnalyticsReport(value)) {
    throw persistenceInvalid('Stored Analytics report row is invalid.')
  }
  return normalizeStoredReport(value)
}

/** KEYS_ONLY due GSI row から強整合read用の最小report参照を復元します。 */
function readStoredDueReportReference(value: Record<string, unknown>) {
  if (
    !isRecord(value) ||
    typeof value.workspaceId !== 'string' ||
    typeof value.recordKey !== 'string'
  ) {
    throw persistenceInvalid('Stored due Analytics report reference is invalid.')
  }
  return {
    workspaceId: readIdentifier(
      value.workspaceId,
      'Stored due Analytics report Workspace ID',
    ),
    id: parseReportRecordKey(value.recordKey),
  }
}

function readStoredSnapshot(value: Record<string, unknown>) {
  if (!isStoredAnalyticsSnapshot(value)) {
    throw persistenceInvalid('Stored Analytics snapshot row is invalid.')
  }
  return normalizeSnapshotRecord(value as AnalyticsSnapshotRecord)
}

function readStoredSnapshotIdClaim(value: Record<string, unknown>) {
  if (!isStoredAnalyticsSnapshotIdClaim(value)) {
    throw persistenceInvalid('Stored Analytics snapshot ID claim row is invalid.')
  }
  const workspaceId = readIdentifier(
    value.workspaceId,
    'Stored Analytics snapshot claim Workspace ID',
  )
  const snapshotId = readIdentifier(
    value.snapshotId,
    'Stored Analytics snapshot claim snapshot ID',
  )
  if (
    value.recordKey !== createSnapshotIdClaimRecordKey(snapshotId) ||
    !value.snapshotRecordKey.startsWith(SNAPSHOT_RECORD_PREFIX)
  ) {
    throw persistenceInvalid('Stored Analytics snapshot ID claim row is inconsistent.')
  }
  return {
    workspaceId,
    entryType: 'analytics-snapshot-id' as const,
    recordKey: value.recordKey,
    snapshotId,
    snapshotRecordKey: value.snapshotRecordKey,
  }
}

function readStoredDeliveryReceipt(value: Record<string, unknown>) {
  if (!isStoredAnalyticsDeliveryReceipt(value)) {
    throw persistenceInvalid('Stored Analytics delivery row is invalid.')
  }
  return normalizeDeliveryReceipt(value as AnalyticsDeliveryReceipt)
}

function isStoredAnalyticsReport(value: unknown): value is StoredAnalyticsReport {
  return isRecord(value) &&
    value.entryType === 'analytics-report' &&
    typeof value.recordKey === 'string'
}

function isStoredAnalyticsSnapshot(value: unknown): value is StoredAnalyticsSnapshot {
  return isRecord(value) &&
    value.entryType === 'analytics-snapshot' &&
    typeof value.recordKey === 'string'
}

function isStoredAnalyticsSnapshotIdClaim(
  value: unknown,
): value is StoredAnalyticsSnapshotIdClaim {
  return isRecord(value) &&
    value.entryType === 'analytics-snapshot-id' &&
    typeof value.workspaceId === 'string' &&
    typeof value.recordKey === 'string' &&
    typeof value.snapshotId === 'string' &&
    typeof value.snapshotRecordKey === 'string'
}

function isStoredAnalyticsDeliveryReceipt(
  value: unknown,
): value is StoredAnalyticsDeliveryReceipt {
  return isRecord(value) &&
    value.entryType === 'analytics-delivery' &&
    typeof value.recordKey === 'string'
}

function createReportRecordKey(reportId: string) {
  return `${REPORT_RECORD_PREFIX}${encodeURIComponent(readIdentifier(reportId, 'Analytics report ID'))}`
}

/** DynamoDB report record key をcanonical report IDへ復元します。 */
function parseReportRecordKey(recordKey: string) {
  if (!recordKey.startsWith(REPORT_RECORD_PREFIX)) {
    throw persistenceInvalid('Stored Analytics report key is invalid.')
  }
  let reportId: string
  try {
    reportId = decodeURIComponent(recordKey.slice(REPORT_RECORD_PREFIX.length))
  } catch {
    throw persistenceInvalid('Stored Analytics report key is invalid.')
  }
  if (!ROUTE_SAFE_REPORT_ID_PATTERN.test(reportId)) {
    throw persistenceInvalid('Stored Analytics report key is invalid.')
  }
  if (createReportRecordKey(reportId) !== recordKey) {
    throw persistenceInvalid('Stored Analytics report key is not canonical.')
  }
  return reportId
}

function createSnapshotReportPrefix(reportId: string) {
  return `${SNAPSHOT_RECORD_PREFIX}${encodeURIComponent(
    readIdentifier(reportId, 'Analytics report ID'),
  )}#`
}

function createSnapshotIdClaimRecordKey(snapshotId: string) {
  return `${SNAPSHOT_ID_RECORD_PREFIX}${encodeURIComponent(
    readIdentifier(snapshotId, 'Analytics snapshot ID'),
  )}`
}

function createSnapshotRecordKey(record: AnalyticsSnapshotRecord) {
  const reportPart = record.reportId === undefined ? '~adhoc' : encodeURIComponent(record.reportId)
  const createdAt = new Date(
    normalizeIsoTimestamp(record.createdAt, 'Analytics snapshot creation time'),
  ).toISOString()
  return `${
    SNAPSHOT_RECORD_PREFIX
  }${reportPart}#${createdAt}#${encodeURIComponent(record.id)}`
}

/** Schedule shard key を既知の有限 partition 集合へ正規化します。 */
function readAnalyticsScheduleShard(value: unknown) {
  const shard = readIdentifier(value, 'Analytics schedule shard')
  const index = Number(shard.slice('schedule-'.length))
  if (
    !shard.startsWith('schedule-') ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= ANALYTICS_SCHEDULE_SHARD_COUNT ||
    shard !== `schedule-${String(index).padStart(2, '0')}`
  ) {
    throw invalid(
      'AnalyticsScheduleShardInvalid',
      'Analytics schedule shard is invalid.',
    )
  }
  return shard
}

/** In-memory due page の exclusive boundary を report から返します。 */
function createAnalyticsDueReportBoundary(report: AnalyticsReport) {
  if (report.schedule?.nextRunAt === undefined) {
    throw persistenceInvalid('Due Analytics report is missing its next run time.')
  }
  return createAnalyticsNextDeliveryAtRecordKey(
    report.schedule.nextRunAt,
    report.workspaceId,
    report.id,
  )
}

/** `#` で始まる任意の occurrence suffix を含む exclusive-safe 上限です。 */
function createAnalyticsDueUpperBound(asOf: string) {
  return `${asOf}$`
}

/** In-memory due cursor の exclusive boundary を検証して返します。 */
function readAnalyticsDueCursorBoundary(key: Record<string, unknown>) {
  const boundary = key.nextDeliveryAtRecordKey
  if (
    typeof boundary !== 'string' ||
    boundary.length === 0 ||
    boundary.length > MAX_DUE_CURSOR_BOUNDARY_LENGTH ||
    hasAnalyticsControlCharacter(boundary)
  ) {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics continuation cursor is invalid.',
    )
  }
  return boundary
}

/** Report list cursor を現在の Workspace queryへ束ねるhashを返します。 */
function createAnalyticsReportListScopeHash(workspaceId: string) {
  return hashCanonical({
    workspaceId,
    recordPrefix: REPORT_RECORD_PREFIX,
  })
}

/** Snapshot list cursor を現在の Workspace/report queryへ束ねるhashを返します。 */
function createAnalyticsSnapshotListScopeHash(
  workspaceId: string,
  reportId: string,
) {
  return hashCanonical({
    workspaceId,
    recordPrefix: createSnapshotReportPrefix(reportId),
  })
}

/**
 * Snapshot list を指定recordの直後から再開するscope-bound cursorを返します。
 *
 * @param workspaceId - Snapshotを所有するWorkspace IDです。
 * @param reportId - Snapshotを所有するreport IDです。
 * @param record - Cursor境界として処理済みにするsnapshot recordです。
 * @returns 同じWorkspace/reportだけで利用できるopaque cursorです。
 */
export function createAnalyticsSnapshotListCursor(
  workspaceId: string,
  reportId: string,
  record: AnalyticsSnapshotRecord,
) {
  const normalizedWorkspaceId = readIdentifier(workspaceId, 'Workspace ID')
  const normalizedReportId = readIdentifier(reportId, 'Analytics report ID')
  if (
    record.workspaceId !== normalizedWorkspaceId ||
    record.reportId !== normalizedReportId ||
    record.id !== readIdentifier(record.id, 'Analytics snapshot ID')
  ) {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics snapshot continuation cursor boundary is invalid.',
    )
  }
  return createStorageCursor(
    createAnalyticsSnapshotListScopeHash(
      normalizedWorkspaceId,
      normalizedReportId,
    ),
    {
      workspaceId: normalizedWorkspaceId,
      recordKey: createSnapshotRecordKey(record),
    },
  )
}

/** Report list cursor のexclusive record keyを検証して返します。 */
function readAnalyticsReportCursorBoundary(
  key: Record<string, unknown>,
  workspaceId: string,
) {
  if (
    key.workspaceId !== workspaceId ||
    typeof key.recordKey !== 'string' ||
    key.recordKey.length > MAX_DUE_CURSOR_BOUNDARY_LENGTH
  ) {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics report continuation cursor is invalid.',
    )
  }
  try {
    parseReportRecordKey(key.recordKey)
  } catch {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics report continuation cursor is invalid.',
    )
  }
  return key.recordKey
}

/** Snapshot list cursor のexclusive record keyを検証して返します。 */
function readAnalyticsSnapshotCursorBoundary(
  key: Record<string, unknown>,
  workspaceId: string,
  reportId: string,
) {
  const recordKey = key.recordKey
  if (
    key.workspaceId !== workspaceId ||
    typeof recordKey !== 'string' ||
    recordKey.length > MAX_STORAGE_CURSOR_LENGTH
  ) {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics snapshot continuation cursor is invalid.',
    )
  }
  const prefix = createSnapshotReportPrefix(reportId)
  const suffix = recordKey.slice(prefix.length)
  const separatorIndex = suffix.indexOf('#')
  try {
    if (!recordKey.startsWith(prefix) || separatorIndex <= 0) {
      throw new TypeError('Snapshot cursor key does not match the report prefix.')
    }
    const createdAt = suffix.slice(0, separatorIndex)
    const encodedSnapshotId = suffix.slice(separatorIndex + 1)
    const snapshotId = decodeURIComponent(encodedSnapshotId)
    if (
      !encodedSnapshotId ||
      new Date(
          normalizeIsoTimestamp(createdAt, 'Analytics snapshot creation time'),
        ).toISOString() !== createdAt ||
      encodeURIComponent(readIdentifier(snapshotId, 'Analytics snapshot ID')) !==
        encodedSnapshotId
    ) {
      throw new TypeError('Snapshot cursor key is not canonical.')
    }
  } catch {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics snapshot continuation cursor is invalid.',
    )
  }
  return recordKey
}

/** DynamoDB report page の LastEvaluatedKey をcursor用の最小keyへ正規化します。 */
function normalizeAnalyticsReportLastEvaluatedKey(
  key: Record<string, unknown>,
  workspaceId: string,
) {
  return {
    workspaceId,
    recordKey: readAnalyticsReportCursorBoundary(key, workspaceId),
  }
}

/** DynamoDB snapshot page の LastEvaluatedKey をcursor用の最小keyへ正規化します。 */
function normalizeAnalyticsSnapshotLastEvaluatedKey(
  key: Record<string, unknown>,
  workspaceId: string,
  reportId: string,
) {
  return {
    workspaceId,
    recordKey: readAnalyticsSnapshotCursorBoundary(
      key,
      workspaceId,
      reportId,
    ),
  }
}

function createStorageCursor(scopeHash: string, key: Record<string, unknown>) {
  const payload: AnalyticsStorageCursorPayload = {
    version: 1,
    scopeHash,
    key,
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function parseStorageCursor(cursor: string, scopeHash: string) {
  let parsed: unknown
  try {
    parsed = JSON.parse(
      Buffer.from(readAnalyticsStorageCursor(cursor), 'base64url').toString('utf8'),
    )
  } catch {
    throw invalid('AnalyticsCursorInvalid', 'Analytics continuation cursor is invalid.')
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    parsed.scopeHash !== scopeHash ||
    !isRecord(parsed.key)
  ) {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics continuation cursor does not match this query.',
    )
  }
  return parsed.key
}

/** Base64url evidence cursor をデータ読取前に安全上限まで検証します。 */
function readAnalyticsEvidenceCursor(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_EVIDENCE_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  ) {
    throw invalid(
      'AnalyticsEvidenceCursorInvalid',
      'Analytics evidence cursor is invalid.',
    )
  }
  return value
}

/** Base64url storage cursor を専用の安全上限で検証します。 */
function readAnalyticsStorageCursor(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_STORAGE_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/u.test(value)
  ) {
    throw invalid(
      'AnalyticsCursorInvalid',
      'Analytics continuation cursor is invalid.',
    )
  }
  return value
}

/** Cursor text に ASCII control character が含まれるかを返します。 */
function hasAnalyticsControlCharacter(value: string) {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0)!
    return codePoint <= 31 || codePoint === 127
  })
}

function normalizeIsoTimestamp(value: unknown, label: string) {
  if (typeof value !== 'string' || !ISO_INSTANT_PATTERN.test(value)) {
    throw invalid(
      'AnalyticsTimestampInvalid',
      `${label} must be an ISO 8601 timestamp with Z or an explicit UTC offset.`,
    )
  }
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) {
    throw invalid(
      'AnalyticsTimestampInvalid',
      `${label} must be an ISO 8601 timestamp with Z or an explicit UTC offset.`,
    )
  }
  return new Date(timestamp).toISOString()
}

function normalizeTimeZone(value: unknown, label: string) {
  const timeZone = readIdentifier(value, label)
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0)
  } catch {
    throw invalid('AnalyticsTimeZoneInvalid', `${label} must be a valid IANA time zone.`)
  }
  return timeZone
}

function normalizeDateOnly(value: string) {
  if (!ISO_DATE_PATTERN.test(value)) return undefined
  const [yearText, monthText, dayText] = value.split('-')
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) return undefined
  return value
}

function normalizeClockValue(value: Date) {
  const timestamp = value.getTime()
  if (!Number.isFinite(timestamp)) {
    throw new AnalyticsError(
      500,
      'AnalyticsClockInvalid',
      'Analytics clock returned an invalid timestamp.',
    )
  }
  return value.toISOString()
}

function readIdentifier(value: unknown, label: string) {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > 512 ||
    [...value].some((character) => {
      const codePoint = character.codePointAt(0)!
      return codePoint <= 31 || codePoint === 127
    })
  ) {
    throw invalid('AnalyticsIdentifierInvalid', `${label} is invalid.`)
  }
  return value.trim()
}

function readRouteSafeReportId(value: unknown) {
  if (typeof value !== 'string' || !ROUTE_SAFE_REPORT_ID_PATTERN.test(value)) {
    throw invalid(
      'AnalyticsReportIdInvalid',
      'Analytics report ID must be a route-safe identifier of at most 128 characters.',
    )
  }
  return value
}

function readText(value: unknown, label: string, maximumLength: number) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximumLength) {
    throw invalid('AnalyticsTextInvalid', `${label} is invalid.`)
  }
  return value.trim()
}

function readBoolean(value: unknown, label: string) {
  if (typeof value !== 'boolean') {
    throw invalid('AnalyticsValueInvalid', `${label} must be a boolean.`)
  }
  return value
}

function readPositiveNumber(value: unknown, label: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalid('AnalyticsValueInvalid', `${label} must be a positive number.`)
  }
  return value
}

function readPositiveInteger(value: unknown, label: string, maximum = Number.MAX_SAFE_INTEGER) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maximum
  ) {
    throw invalid('AnalyticsValueInvalid', `${label} must be a positive integer.`)
  }
  return value
}

function readNonNegativeInteger(value: unknown, label: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid('AnalyticsValueInvalid', `${label} must be a non-negative integer.`)
  }
  return value
}

function readIntegerInRange(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw invalid(
      'AnalyticsValueInvalid',
      `${label} must be an integer from ${minimum} through ${maximum}.`,
    )
  }
  return value
}

function readMetricKey(value: unknown): AnalyticsMetricKey {
  if (
    value === 'throughput' ||
    value === 'cycle-time' ||
    value === 'lead-time' ||
    value === 'wip' ||
    value === 'overdue' ||
    value === 'scope-change' ||
    value === 'velocity' ||
    value === 'sla' ||
    value === 'remaining-scope' ||
    value === 'cumulative-flow' ||
    value === 'milestone-trend' ||
    value === 'agent-tokens' ||
    value === 'agent-cost' ||
    value === 'agent-run-failure-rate' ||
    value === 'agent-rework-rate' ||
    value === 'agent-intervention-rate' ||
    value === 'agent-autonomy-rate' ||
    value === 'work-item-unit-cost' ||
    value === 'work-item-agent-cost' ||
    value === 'evm-spi' ||
    value === 'evm-cpi' ||
    value === 'evm-eac' ||
    value === 'status-time' ||
    value === 'investment-person-months' ||
    value === 'investment-share' ||
    value === 'investment-cost'
  ) return value
  throw invalid('AnalyticsMetricInvalid', 'Analytics metric key is invalid.')
}

function readVisibility(value: unknown): AnalyticsReport['visibility'] {
  if (value === 'personal' || value === 'team' || value === 'project' || value === 'shared') return value
  throw invalid('AnalyticsVisibilityInvalid', 'Analytics report visibility is invalid.')
}

/**
 * Requires the Team and Project fields that the report visibility needs, and no others.
 *
 * @param visibility - Normalized report visibility.
 * @param teamId - Team of a Team report, or the owner Team of a Project report.
 * @param projectId - Project of a Project report.
 */
function validateVisibilityScope(
  visibility: AnalyticsReport['visibility'],
  teamId: string | undefined,
  projectId: string | undefined,
) {
  if (visibility === 'team' && teamId === undefined) {
    throw invalid('AnalyticsVisibilityInvalid', 'Team reports require a Team ID.')
  }
  if (visibility === 'project' && (teamId === undefined || projectId === undefined)) {
    throw invalid('AnalyticsVisibilityInvalid', 'Project reports require a Team ID and a Project ID.')
  }
  if (visibility !== 'team' && visibility !== 'project' && teamId !== undefined) {
    throw invalid(
      'AnalyticsVisibilityInvalid',
      'Only Team and Project reports can specify a Team ID.',
    )
  }
  if (visibility !== 'project' && projectId !== undefined) {
    throw invalid(
      'AnalyticsVisibilityInvalid',
      'Only Project reports can specify a Project ID.',
    )
  }
}

function requireExpectedRevision(expected: unknown, current: number) {
  const revision = readPositiveInteger(expected, 'Expected Analytics report revision')
  if (revision !== current) throw revisionConflict()
}

function readCustomFieldValues(value: AuditValue | undefined) {
  if (!isRecord(value)) return {}
  const result: Record<string, string | number | boolean | string[]> = {}
  for (const [key, candidate] of Object.entries(value)) {
    if (isCanonicalCustomFieldValue(candidate)) {
      result[key] = structuredClone(candidate)
    }
  }
  return result
}

function isCanonicalCustomFieldValue(
  value: unknown,
): value is string | number | boolean | string[] {
  return typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean' ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
}

function isCustomFieldFilterValue(
  value: unknown,
): value is string | number | boolean | string[] {
  return isCanonicalCustomFieldValue(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function workItemKey(teamId: string, workItemId: string) {
  return `${teamId}\u0000${workItemId}`
}

/**
 * Work Item scope と current Project allowlist を固定する permission hash を返します。
 *
 * @param workItems - Current ACL reader が返した canonical Work Item です。
 * @param asOf - Scope に含める Work Item の作成時刻上限です。
 * @param authorizedProjectIds - Current viewer が参照できる Project ID です。
 * @param milestoneIds - Milestone を読んだ snapshot で current viewer が読める Milestone の
 *   ID と現在の scope の key（`createAnalyticsMilestoneScopeKey`）です。
 *   それ以外の snapshot では省略し、既存 snapshot と同じ hash にします。
 * @param planningEntityKeys - Cycle / Milestone で分けた snapshot で current viewer が読める
 *   Cycle と Milestone の scope key です。それ以外の snapshot では省略します。
 * @param agentCostTeamIds - `agent-cost` を計算した snapshot で current viewer が推定費用を
 *   見られる（manager である）Team の ID です。それ以外の snapshot では省略します。
 * @param earnedValueProjectKeys - 出来高を計算した snapshot で current viewer が管理する Project の key です。
 * @param investmentTeamKeys - 投資区分を計算した snapshot の report 範囲の Team と、そのうち current viewer が
 *   Team 全体を管理する Team の key（ADR 0150）です。それ以外の snapshot では省略します。
 * @returns Snapshot/evidence cursor の認可 scope hash です。
 */
export function createAnalyticsPermissionScopeHash(
  workItems: readonly CanonicalWorkItem[],
  asOf: number,
  authorizedProjectIds: ReadonlySet<string>,
  milestoneIds?: readonly string[],
  planningEntityKeys?: readonly string[],
  agentCostTeamIds?: readonly string[],
  earnedValueProjectKeys?: readonly string[],
  investmentTeamKeys?: readonly string[],
) {
  if (!Number.isFinite(asOf)) {
    throw invalid('AnalyticsPermissionScopeInvalid', 'Analytics permission scope as-of time is invalid.')
  }
  const normalizedProjectIds = [...normalizeAuthorizedProjectIds(authorizedProjectIds)].sort()
  return hashCanonical(
    {
      authorizedProjectIds: normalizedProjectIds,
      workItemKeys: [...new Set(
        workItems
          .filter((item) => {
            const createdAt = Date.parse(item.createdAt)
            return Number.isFinite(createdAt) && createdAt <= asOf
          })
          .map((item) => workItemKey(item.teamId, item.id)),
      )].sort(),
      ...(milestoneIds === undefined ? {} : { milestoneIds: [...new Set(milestoneIds)].sort() }),
      ...(planningEntityKeys === undefined
        ? {}
        : { planningEntityKeys: [...new Set(planningEntityKeys)].sort() }),
      ...(agentCostTeamIds === undefined
        ? {}
        : { agentCostTeamIds: [...new Set(agentCostTeamIds)].sort() }),
      ...(earnedValueProjectKeys === undefined
        ? {}
        : { earnedValueProjectKeys: [...new Set(earnedValueProjectKeys)].sort() }),
      ...(investmentTeamKeys === undefined
        ? {}
        : { investmentTeamKeys: [...new Set(investmentTeamKeys)].sort() }),
    },
  )
}

function normalizeAuthorizedProjectIds(authorizedProjectIds: ReadonlySet<string>) {
  if (
    authorizedProjectIds === undefined ||
    authorizedProjectIds === null ||
    typeof authorizedProjectIds[Symbol.iterator] !== 'function'
  ) {
    throw invalid(
      'AnalyticsPermissionScopeInvalid',
      'Analytics authorized Project IDs must be a set.',
    )
  }
  return new Set(
    [...authorizedProjectIds].map((projectId) =>
      readIdentifier(projectId, 'Analytics authorized Project ID')
    ),
  )
}

function reportMapKey(workspaceId: string, reportId: string) {
  return `${readIdentifier(workspaceId, 'Workspace ID')}\u0000${readIdentifier(
    reportId,
    'Analytics report ID',
  )}`
}

function snapshotMapKey(workspaceId: string, snapshotId: string) {
  return `${readIdentifier(workspaceId, 'Workspace ID')}\u0000${readIdentifier(
    snapshotId,
    'Analytics snapshot ID',
  )}`
}

function deliveryMapKey(workspaceId: string, reportId: string, occurrenceKey: string) {
  return `${readIdentifier(workspaceId, 'Workspace ID')}\u0000${createAnalyticsDeliveryRecordKey(
    reportId,
    occurrenceKey,
  )}`
}

function compareAuditEvents(left: AnalyticsHistoryEvent, right: AnalyticsHistoryEvent) {
  return left.occurredAt.localeCompare(right.occurredAt) ||
    left.eventId.localeCompare(right.eventId)
}

function compareSnapshots(left: AnalyticsSnapshotRecord, right: AnalyticsSnapshotRecord) {
  return compareDynamoDbStringSortKeys(
    createSnapshotRecordKey(right),
    createSnapshotRecordKey(left),
  )
}

function snapshotsEquivalent(
  left: AnalyticsSnapshotRecord,
  right: AnalyticsSnapshotRecord,
) {
  const { createdAt: _leftCreatedAt, ...leftPayload } = left
  const { createdAt: _rightCreatedAt, ...rightPayload } = right
  return canonicalJson(leftPayload) === canonicalJson(rightPayload)
}

function deliveryReceiptsEquivalent(
  left: AnalyticsDeliveryReceipt,
  right: AnalyticsDeliveryReceipt,
) {
  const { createdAt: _leftCreatedAt, ...leftPayload } = left
  const { createdAt: _rightCreatedAt, ...rightPayload } = right
  return canonicalJson(leftPayload) === canonicalJson(rightPayload)
}

function nonNegativeHours(milliseconds: number) {
  return roundMetric(Math.max(0, milliseconds) / MILLISECONDS_PER_HOUR)
}

function roundMetric(value: number) {
  if (!Number.isFinite(value)) return 0
  return Math.round((value + Number.EPSILON) * 1_000) / 1_000
}

function invalid(code: string, message: string) {
  return new AnalyticsError(400, code, message)
}

function conflict(code: string, message: string) {
  return new AnalyticsError(409, code, message)
}

function revisionConflict() {
  return conflict(
    'AnalyticsRevisionConflict',
    'Analytics report changed. Reload and try again.',
  )
}

function snapshotConflict() {
  return conflict(
    'AnalyticsSnapshotConflict',
    'Analytics snapshot ID already belongs to a different immutable payload.',
  )
}

function deliveryConflict() {
  return conflict(
    'AnalyticsDeliveryConflict',
    'Analytics delivery occurrence already belongs to a different immutable receipt.',
  )
}

function reportNotFound() {
  return new AnalyticsError(404, 'AnalyticsReportNotFound', 'Analytics report was not found.')
}

function reportQuotaExceeded() {
  return new AnalyticsError(
    409,
    'AnalyticsReportQuotaExceeded',
    `Analytics Workspace cannot contain more than ${MAX_ANALYTICS_REPORTS_PER_WORKSPACE} reports.`,
  )
}

function persistenceInvalid(message: string) {
  return new AnalyticsError(500, 'AnalyticsPersistenceInvalid', message)
}

function persistenceError(error: unknown) {
  if (error instanceof AnalyticsError) return error
  return new AnalyticsError(
    500,
    'AnalyticsPersistenceUnavailable',
    'Analytics persistence is unavailable.',
  )
}

function isNamedError(error: unknown, name: string) {
  return isRecord(error) && error.name === name
}

function isConditionalTransactionCancellation(error: unknown) {
  if (!isRecord(error) || error.name !== 'TransactionCanceledException') return false
  const reasons = error.CancellationReasons
  if (!Array.isArray(reasons)) return false
  let hasConditionalFailure = false
  for (const reason of reasons) {
    if (!isRecord(reason)) return false
    if (reason.Code === 'ConditionalCheckFailed') {
      hasConditionalFailure = true
      continue
    }
    if (reason.Code !== 'None') return false
  }
  return hasConditionalFailure
}
