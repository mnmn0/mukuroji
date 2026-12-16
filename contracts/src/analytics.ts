import { readSearchWorkItemTypeKey } from './search'
import type { WorkspaceCalendarPeriodPreset, WorkspaceWeekStartDay } from './workspace-calendar'

/** Analytics report、snapshot、metric response の現行 schema version です。 */
export const ANALYTICS_SCHEMA_VERSION = 1 as const

/** Analytics engine が計算できる標準 metric です。 */
export type AnalyticsMetricKey =
  | 'throughput'
  | 'cycle-time'
  | 'lead-time'
  | 'wip'
  | 'overdue'
  | 'scope-change'
  | 'velocity'
  | 'sla'
  | 'remaining-scope'
  | 'cumulative-flow'
  | 'milestone-trend'
  | 'agent-tokens'
  | 'agent-cost'
  | 'agent-run-failure-rate'
  | 'agent-rework-rate'
  | 'agent-intervention-rate'
  | 'agent-autonomy-rate'
  | 'work-item-unit-cost'
  | 'work-item-agent-cost'
  | 'evm-spi'
  | 'evm-cpi'
  | 'evm-eac'
  | 'status-time'
  | 'investment-person-months'
  | 'investment-share'
  | 'investment-cost'

/**
 * How throughput, velocity, and forecast count completed and remaining work.
 *
 * - `count`: one per Work Item.
 * - `effort`: the Work Item's canonical estimate (`schedule.plannedEffortMinutes`) in hours. A
 *   Work Item without an estimate counts as zero and is reported in the warnings. Remaining work
 *   uses the recorded remaining effort, otherwise the estimate.
 */
export type AnalyticsWeighting = 'count' | 'effort'

/**
 * How a per-Work Item cost metric (`work-item-unit-cost`, `work-item-agent-cost`) summarizes the
 * completed Work Items: their `mean` (the default) or their `median` (ADR 0126).
 */
export type AnalyticsAggregation = 'mean' | 'median'

/** Analytics query が扱う inclusive な UTC instant range です。 */
export type AnalyticsDateRange = {
  /** Range の開始を表す ISO 8601 timestamp です。 */
  from: string
  /** Range の終了を表す ISO 8601 timestamp です。 */
  to: string
}

/** Analytics filter が custom field value に適用する条件です。 */
export type AnalyticsCustomFieldFilter = {
  /** Custom field definition の安定 ID です。 */
  fieldId: string
  /** Value に適用する比較方法です。 */
  operator:
    | 'equals'
    | 'not-equals'
    | 'contains'
    | 'greater-than'
    | 'greater-than-or-equal'
    | 'less-than'
    | 'less-than-or-equal'
    | 'is-empty'
    | 'is-not-empty'
  /** Empty 判定以外で比較する値です。 */
  value?: string | number | boolean | string[]
}

/**
 * Analytics fact と evidence に共通適用する filter です。
 *
 * @remarks
 * 現行 schema version では Project、assignee、status、custom field の state dimension は
 * query の `asOf` 時点で評価します。Event発生時点のdimensionではありません。
 */
export type AnalyticsFilter = {
  /** Event metric を評価する期間です。 */
  period: AnalyticsDateRange
  /**
   * `period` を選んだ Workspace calendar の相対期間です（今週、前四半期など）。
   *
   * 保存済み report では、API が実行のたびに report の timezone と Workspace の週の開始曜日・
   * 年度開始月でこの期間を解き直し、`period` を置き換えます。Ad-hoc query では `period` が
   * そのまま使われ、この値は選び方の記録だけです。省略時は `period` の固定日付です。
   */
  periodPreset?: WorkspaceCalendarPeriodPreset
  /** 対象 Team ID の許可一覧です。省略時は入力済みの全 Team を扱います。 */
  teamIds?: string[]
  /** 対象 Project ID の許可一覧です。省略時は入力済みの全 Project を扱います。 */
  projectIds?: string[]
  /** 対象 assignee user ID の許可一覧です。 */
  assigneeUserIds?: string[]
  /** 対象 workflow status category の許可一覧です。 */
  statusCategories?: string[]
  /** Team-qualified Work Item Type keys (`teamId\0workItemTypeId`) の許可一覧です。 */
  workItemTypeIds?: string[]
  /** Custom field value に適用する条件一覧です。 */
  customFields?: AnalyticsCustomFieldFilter[]
  /** `asOf` 時点で archive 済みの Work Item を含めるかどうかです。 */
  includeArchived?: boolean
  /**
   * 対象 Work Item の許可一覧です。Cycle など Work Item 集合で範囲を決める chart に使います。
   * 最大 500 件で、省略時は他の filter に一致する全 Work Item を扱います。
   */
  workItems?: AnalyticsWorkItemReference[]
}

/** Analytics filter が対象にする一つの Work Item です。 */
export type AnalyticsWorkItemReference = {
  /** Work Item を所有する Team ID です。 */
  teamId: string
  /** Team 内の Work Item ID です。 */
  workItemId: string
}

/**
 * Chart widget の可視化方法です。
 *
 * - `line` / `bar`: series の value を描きます。
 * - `area`: series point の `segments` を積み上げ面で描きます（cumulative flow）。
 * - `burndown`: 残量の value と、開始時の残量から期間末に 0 へ向かう ideal line を描きます。
 * - `burnup`: series point の `segments` にある total scope と completed を描きます。
 */
export type AnalyticsVisualization = 'line' | 'bar' | 'area' | 'burndown' | 'burnup'

/** Widget result を分割する dimension です。 */
export type AnalyticsGroupBy =
  | {
      /**
       * Calendar bucket または Work Item dimension です。`cycle` と `milestone` は Planning の
       * Work Item link の現在の所属で分け、caller が読めない Cycle / Milestone は未設定に入れます。
       * `status-time` では `status` と `phase` が、時間を過ごした workflow status とその工程（ADR 0115）で
       * 分けます。`phase` は `status-time` だけが使えます。
       */
      dimension:
        | 'day'
        | 'week'
        | 'month'
        | 'team'
        | 'project'
        | 'assignee'
        | 'status'
        | 'work-item-type'
        | 'priority'
        | 'cycle'
        | 'milestone'
        | 'phase'
        /**
         * Model that served the Agent Run requests. Only `agent-tokens` and `agent-cost` widgets accept
         * it; one run's tokens and cost are split by the model of each request (ADR 0117).
         */
        | 'model'
        /**
         * Investment category of the time (ADR 0116). Only investment widgets accept it (ADR 0150);
         * time without a category is the `unclassified` group.
         */
        | 'investment-category'
        /**
         * Accounting group of the time's investment category: `capex` or `opex`. Only investment
         * widgets accept it (ADR 0150); time without a category is the `unclassified` group.
         */
        | 'investment-group'
      /** Built-in dimension では custom field ID を指定しません。 */
      customFieldId?: never
    }
  | {
      /** Custom field value ごとに分割します。 */
      dimension: 'custom-field'
      /** Group key に利用する custom field definition ID です。 */
      customFieldId: string
    }

/** Report builder が配置する一つの widget です。 */
export type AnalyticsWidget = {
  /** Report 内で widget を識別する ID です。 */
  id: string
  /** Widget の表示形式です。 */
  type: 'metric' | 'chart' | 'table'
  /** Chart widget の可視化方法です。 */
  visualization?: AnalyticsVisualization
  /** Builder grid 上の widget size です。 */
  size?: 'small' | 'medium' | 'large'
  /** Widget の表示名です。 */
  title: string
  /** Widget が計算する標準 metric です。 */
  metric: AnalyticsMetricKey
  /** Result を任意の dimension で分割します。 */
  groupBy?: AnalyticsGroupBy
  /** SLA metric の達成判定に使う lead time 上限です。 */
  slaTargetHours?: number
  /** Throughput、velocity、remaining scope の重み付けです。省略時は `count` です。 */
  weighting?: AnalyticsWeighting
  /** Work Item 単価の metric の集計方法です。省略時は `mean` です。他の metric では指定できません。 */
  aggregation?: AnalyticsAggregation
}

/** 保存済み report の定期 snapshot 配信設定です。 */
export type AnalyticsSchedule = {
  /** Schedule を実行するかどうかです。 */
  enabled: boolean
  /** Schedule の繰り返し頻度です。 */
  frequency: 'daily' | 'weekly' | 'monthly'
  /** Local wall-clock を解釈する IANA timezone ID です。 */
  timeZone: string
  /** 配信時刻を表す `HH:mm` です。 */
  localTime: string
  /** Weekly schedule の曜日です。0 は日曜日です。 */
  dayOfWeek?: number
  /** Monthly schedule の日です。 */
  dayOfMonth?: number
  /** Delivery を受け取る Workspace member key 一覧です。 */
  recipientMemberKeys: string[]
  /** Delivery artifact の形式です。 */
  format: 'csv' | 'pdf'
  /** 次に実行する UTC instant です。 */
  nextRunAt?: string
}

/**
 * Saved Analytics report の共有範囲です。
 *
 * `project` は Team と Project の組を指し、その Project を読める member に公開します。
 */
export type AnalyticsReportVisibility = 'personal' | 'team' | 'project' | 'shared'

/** 保存・共有できる analytics report definition です。 */
export type AnalyticsReport = {
  /** Report schema version です。 */
  schemaVersion: typeof ANALYTICS_SCHEMA_VERSION
  /** Workspace 内の report ID です。 */
  id: string
  /** Report を所有する Workspace ID です。 */
  workspaceId: string
  /** Report の表示名です。 */
  name: string
  /** Report の説明です。 */
  description?: string
  /** Report の共有範囲です。 */
  visibility: AnalyticsReportVisibility
  /** Team visibility が参照する Team ID、または Project visibility の Project を所有する Team ID です。 */
  teamId?: string
  /** Project visibility が参照する Project ID です。 */
  projectId?: string
  /** Report を作成した Workspace member key です。 */
  ownerMemberKey: string
  /** Report の期間 bucket と date-only field を解釈する IANA timezone です。 */
  timeZone: string
  /** Optimistic concurrency revision です。 */
  revision: number
  /** 全 widget に適用する filter です。 */
  filter: AnalyticsFilter
  /** Forecast risk と比較する保存済み baseline です。 */
  forecastBaseline?: AnalyticsDateRange
  /** Forecast の重み付けです。省略時は `count` です。 */
  forecastWeighting?: AnalyticsWeighting
  /** Builder で並べる widget 一覧です。 */
  widgets: AnalyticsWidget[]
  /** 任意の定期配信設定です。 */
  schedule?: AnalyticsSchedule
  /** Report 作成日時です。 */
  createdAt: string
  /** Report 最終更新日時です。 */
  updatedAt: string
}

/** Analytics report 一覧 API の response です。 */
export type AnalyticsReportListResponse = {
  /** Caller が認可済みの report 一覧です。 */
  reports: AnalyticsReport[]
  /** 続きがある場合の Workspace-bound opaque cursor です。 */
  nextCursor?: string
}

/** Analytics report 作成 API の入力です。 */
export type CreateAnalyticsReportInput = {
  /** Workspace 内で一意な route-safe ID です。`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$` に従います。 */
  id: string
  /** Report の表示名です。 */
  name: string
  /** Report の説明です。 */
  description?: string
  /** Report の共有範囲です。 */
  visibility: AnalyticsReportVisibility
  /** Team visibility が参照する Team ID、または Project visibility の Project を所有する Team ID です。 */
  teamId?: string
  /** Project visibility が参照する Project ID です。 */
  projectId?: string
  /** Report の期間 bucket と date-only field を解釈する IANA timezone です。 */
  timeZone: string
  /** 全 widget に適用する filter です。 */
  filter: AnalyticsFilter
  /** Forecast risk と比較する保存済み baseline です。 */
  forecastBaseline?: AnalyticsDateRange
  /** Forecast の重み付けです。省略時は `count` です。 */
  forecastWeighting?: AnalyticsWeighting
  /** Builder で保存する widget 一覧です。 */
  widgets: AnalyticsWidget[]
  /** 任意の定期配信設定です。 */
  schedule?: AnalyticsSchedule
}

/** Analytics report 更新 API の入力です。 */
export type UpdateAnalyticsReportInput = {
  /** 読み込み時点の report revision です。 */
  expectedRevision: number
  /** 変更後の表示名です。 */
  name?: string
  /** 変更後の説明です。null で削除します。 */
  description?: string | null
  /** 変更後の共有範囲です。 */
  visibility?: AnalyticsReportVisibility
  /** 変更後の Team ID です。null で削除します。 */
  teamId?: string | null
  /** 変更後の Project ID です。null で削除します。 */
  projectId?: string | null
  /** 変更後の IANA timezone です。 */
  timeZone?: string
  /** 変更後の filter です。 */
  filter?: AnalyticsFilter
  /** 変更後の forecast baseline です。null で削除します。 */
  forecastBaseline?: AnalyticsDateRange | null
  /** 変更後の forecast 重み付けです。null で既定の `count` に戻します。 */
  forecastWeighting?: AnalyticsWeighting | null
  /** 変更後の widget 一覧です。 */
  widgets?: AnalyticsWidget[]
  /** 変更後の schedule です。null で削除します。 */
  schedule?: AnalyticsSchedule | null
}

/** Metric の再現可能な定義です。 */
export type AnalyticsMetricDefinition = {
  /** Metric key です。 */
  key: AnalyticsMetricKey
  /** Definition contract version です。 */
  version: number
  /** Metric の表示名です。 */
  label: string
  /** Metric value の単位です。 */
  unit: 'count' | 'hours' | 'items-per-week' | 'hours-per-week' | 'percent' | 'tokens' | 'usd' | 'index' | 'money' | 'person-months'
  /** Metric 算出規則の短い説明です。 */
  description: string
}

/** Chart の一つの calendar bucket です。 */
export type AnalyticsSeriesPoint = {
  /** Bucket の開始 UTC instant です。 */
  from: string
  /** Bucket の終了 UTC instant です。 */
  to: string
  /** Bucket の metric value です。算出不能時は null です。 */
  value: number | null
  /** Value の根拠となった sample 数です。 */
  sampleSize: number
  /**
   * Bucket 末時点の内訳です。`cumulative-flow` では status category ごとの件数、
   * `remaining-scope` では burnup 用の `scope`（total scope）と `completed` を返します。
   * `milestone-trend` では key が Milestone の Planning entity ID、value がその時点の予定日
   * （forecast の終了日）を 1970-01-01 からの日数で表した値です（{@link analyticsEpochDayToDate}）。
   * 予定日が分からない、または記録時の scope が現在と違う Milestone は含めません。
   */
  segments?: AnalyticsSeriesSegment[]
}

/** Series point の一つの内訳です。 */
export type AnalyticsSeriesSegment = {
  /** Stable segment key です。 */
  key: string
  /** Segment の値です。 */
  value: number
}

/**
 * Converts a `milestone-trend` segment value back to its calendar date.
 *
 * @param epochDay - Days since 1970-01-01.
 * @returns The `YYYY-MM-DD` date, or `undefined` when the value is not a whole day number or its
 *   year has more than four digits.
 */
export function analyticsEpochDayToDate(epochDay: number): string | undefined {
  if (!Number.isSafeInteger(epochDay)) return undefined
  const date = new Date(epochDay * 86_400_000)
  if (Number.isNaN(date.getTime())) return undefined
  // Years outside 0000-9999 have a signed six-digit form that is not a `YYYY-MM-DD` date.
  const text = date.toISOString().slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/u.test(text) ? text : undefined
}

/**
 * Converts a `YYYY-MM-DD` calendar date to the day number used by `milestone-trend` segments.
 *
 * @param date - Calendar date.
 * @returns Days since 1970-01-01, or `undefined` when the date is invalid.
 */
export function analyticsDateToEpochDay(date: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return undefined
  const time = Date.parse(`${date}T00:00:00.000Z`)
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== date) return undefined
  return Math.round(time / 86_400_000)
}

/**
 * Dimension ごとに分割した metric value です。
 *
 * `milestone-trend` では Milestone ごとに一つ返し、key は Planning entity ID、label は title、
 * value は期間中に予定日が動いた日数（期間末の予定日 − 期間開始の予定日、遅れは正）です。
 * 期間開始の時点で予定日を返せない（作成前、または別の scope にあった）場合は、期間内で最初に
 * 返せた予定日を基準にします。期間末の予定日を返せない場合は null です。sampleSize は期間中の
 * 予定日の変更回数です。
 */
export type AnalyticsGroup = {
  /** Stable dimension key です。 */
  key: string
  /** UI に表示できる dimension label です。 */
  label: string
  /** Group の metric value です。 */
  value: number | null
  /** Group の sample 数です。 */
  sampleSize: number
}

/** Table widget の一つの evidence 集計行です。 */
export type AnalyticsTableRow = {
  /** Row の安定 ID です。 */
  id: string
  /** Row の表示名です。 */
  label: string
  /** Column ID ごとの JSON-safe value です。 */
  values: Record<string, string | number | boolean | null>
}

/** 一つの widget を計算した結果です。 */
export type AnalyticsWidgetResult = {
  /** 元 widget の ID です。 */
  widgetId: string
  /** 計算した metric です。 */
  metric: AnalyticsMetricKey
  /** Metric definition です。 */
  definition: AnalyticsMetricDefinition
  /** Widget 全体の value です。 */
  value: number | null
  /** Value の sample 数です。 */
  sampleSize: number
  /** Calendar bucket series です。 */
  series: AnalyticsSeriesPoint[]
  /** Dimension group 一覧です。 */
  groups: AnalyticsGroup[]
  /** Table 表示用の行一覧です。 */
  rows: AnalyticsTableRow[]
  /** 履歴不足などの非致命的な注意事項です。 */
  warnings: string[]
  /**
   * ISO 4217 currency of the values when the definition's unit is `money`, and of the `cost` column of
   * an investment table (ADR 0150): the Workspace's default currency (ADR 0126). Absent for other
   * units and when the currency could not be read.
   */
  currency?: string
}

/**
 * Baseline と historical daily throughput の deterministic empirical scenario から
 * 計算した forecast です。
 */
export type AnalyticsForecast = {
  /** Forecast の重み付けです。`effort` では throughput と残量を時間で数えます。 */
  weighting?: AnalyticsWeighting
  /** Forecast が対象にした未完了 Work Item 数です。 */
  remainingWorkItems: number
  /** `effort` 重み付けで forecast が対象にした残工数（時間）です。 */
  remainingEffortHours?: number
  /**
   * `effort` 重み付けで、見積も残工数もないため 0 として数えた未完了 Work Item 数です。0 件のときは省きます。
   */
  unestimatedRemainingWorkItems?: number
  /** Historical sample 数です。 */
  sampleSize: number
  /** Historical throughput の1日平均です。`effort` 重み付けでは1日あたりの完了工数（時間）です。 */
  dailyThroughput: number
  /** Historical daily sequence の開始offset scenarioにおける50 percentile完了instantです。 */
  p50: string | null
  /** Historical daily sequence の開始offset scenarioにおける85 percentile完了instantです。 */
  p85: string | null
  /** Historical daily sequence の開始offset scenarioにおける95 percentile完了instantです。 */
  p95: string | null
  /** 0..1 の data confidence です。 */
  confidence: number
  /** Baseline と p85 の比較から得た risk です。 */
  risk: 'unknown' | 'low' | 'medium' | 'high'
  /** 比較対象の baseline です。 */
  baseline?: AnalyticsDateRange
}

/** 同じ query input から再現できる analytics snapshot です。 */
export type AnalyticsSnapshot = {
  /** Snapshot schema version です。 */
  schemaVersion: typeof ANALYTICS_SCHEMA_VERSION
  /** Current state を評価した UTC instant です。 */
  asOf: string
  /** Calendar bucket と date-only field を解釈した IANA timezone です。 */
  timeZone: string
  /** Filter と widget 定義を束ねる deterministic hash です。 */
  queryHash: string
  /** Snapshot 作成時に認可済みだった Work Item key 集合の deterministic hash です。 */
  permissionScopeHash: string
  /** 適用済み filter です。 */
  filter: AnalyticsFilter
  /** Widget result 一覧です。 */
  widgets: AnalyticsWidgetResult[]
  /** Metric drill-down で辿れる evidence 件数です。 */
  evidenceCount: number
  /** Baseline と実績から得た forecast です。 */
  forecast: AnalyticsForecast
  /** Snapshot を生成した UTC instant です。 */
  generatedAt: string
}

/** Immutable snapshot の保存 record です。 */
export type AnalyticsSnapshotRecord = {
  /** Workspace 内で一意な snapshot ID です。 */
  id: string
  /** Snapshot を所有する Workspace ID です。 */
  workspaceId: string
  /** 元 report ID です。 */
  reportId?: string
  /** Snapshot に固定した元 report revision です。 */
  reportRevision?: number
  /** Snapshot を作成した member key です。 */
  createdByMemberKey: string
  /** Snapshot 作成日時です。 */
  createdAt: string
  /** Snapshot を再実行して現在の permission scope を検証する完全な query です。 */
  query: AnalyticsQueryInput
  /** Immutable analytics payload です。 */
  snapshot: AnalyticsSnapshot
}

/** Current ACL で再検証した immutable snapshot 一覧 API の response です。 */
export type AnalyticsSnapshotListResponse = {
  /** Caller の current permission scope と一致した snapshot record です。 */
  snapshots: AnalyticsSnapshotRecord[]
  /** この response でcurrent ACLを検査した保存済みrecord数です。0以上1,000以下です。 */
  inspectedCount: number
  /** 検査上限または返却上限に達し、保存済み record が残る場合の scope-bound cursor です。 */
  nextCursor?: string
}

/** A scheduled delivery to the caller, in `GET /api/analytics/deliveries`. */
export type AnalyticsDelivery = {
  /** Delivered report ID. */
  reportId: string
  /** Current report name. */
  reportName: string
  /** Snapshot created for the caller, opened at `/reports?v=1&report=<id>&snapshot=<id>`. */
  snapshotId: string
  /** Artifact format of the delivery. */
  format: 'csv' | 'pdf'
  /** Scheduled occurrence instant of the delivery. */
  deliveredAt: string
}

/** One page of the caller's deliveries, newest first. */
export type AnalyticsDeliveryListResponse = {
  /** Deliveries of reports the caller can read now; a page can be shorter than the limit. */
  deliveries: AnalyticsDelivery[]
  /** Cursor of the next page. */
  nextCursor?: string
}

/** Metric から辿る Work Item/event evidence です。 */
export type AnalyticsEvidenceItem = {
  /** Evidence を識別する stable ID です。 */
  id: string
  /** Work Item を所有する Team ID です。 */
  teamId: string
  /** Work Item ID です。 */
  workItemId: string
  /** Evidence 時点または current state の Project ID です。 */
  projectId?: string
  /** Work Item title です。 */
  title: string
  /** 根拠 event ID です。 */
  eventId?: string
  /** Evidence の UTC timestamp です。 */
  occurredAt: string
  /** Evidence が寄与した metric value です。 */
  value?: number
}

/** Scope-bound cursor 付き evidence response です。 */
export type AnalyticsEvidenceResponse = {
  /** Current caller が認可済みの evidence 一覧です。 */
  items: AnalyticsEvidenceItem[]
  /** 続きがある場合の opaque cursor です。 */
  nextCursor?: string
}

/** Analytics snapshot 計算 API の入力です。 */
export type AnalyticsQueryInput = {
  /** Fact と event に適用する filter です。 */
  filter: AnalyticsFilter
  /** 計算する widget 一覧です。 */
  widgets: AnalyticsWidget[]
  /** State と event の上限 UTC instant です。 */
  asOf: string
  /** Calendar bucket を解釈する IANA timezone です。 */
  timeZone: string
  /**
   * 週単位の bucket（`groupBy` の `week`）が始まる曜日です。0 は日曜日、1 は月曜日です。
   *
   * API は実行時に Workspace の calendar 設定の週の開始曜日で上書きし、snapshot の query に
   * 残します。省略時は月曜日です。月曜日は正規化で省くので、この項目ができる前に保存された
   * snapshot と同じ query hash になります。
   */
  weekStartDay?: WorkspaceWeekStartDay
  /** Forecast risk と比較する baseline です。 */
  forecastBaseline?: AnalyticsDateRange
  /** Forecast の重み付けです。省略時は `count` です。 */
  forecastWeighting?: AnalyticsWeighting
}

/** Analytics drill-down API の入力です。 */
export type AnalyticsEvidenceInput = {
  /** Drill-down する metric です。 */
  metric: AnalyticsMetricKey
  /** Fact と event に適用する filter です。 */
  filter: AnalyticsFilter
  /** State と event の上限 UTC instant です。 */
  asOf: string
  /** Calendar date を解釈する IANA timezone です。 */
  timeZone: string
  /** SLA evidence の達成判定時間です。 */
  slaTargetHours?: number
  /** Throughput と velocity evidence の重み付けです。省略時は `count` です。 */
  weighting?: AnalyticsWeighting
  /** 一度に返す最大件数です。 */
  limit?: number
  /** 前 page の scope-bound opaque cursor です。 */
  cursor?: string
}

/** Analytics export が label と header に利用する対応 locale です。 */
export type AnalyticsExportLocale = 'en' | 'ja'

/** Analytics export API の入力です。 */
export type AnalyticsExportInput = {
  /** 保存済み snapshot を出力する場合の ID です。 */
  snapshotId?: string
  /** 保存済み report を実行して出力する場合の ID です。 */
  reportId?: string
  /** Ad-hoc query を出力する場合の入力です。 */
  query?: AnalyticsQueryInput
  /**
   * `query` と一緒に送る、PDF の見出しに名前を使う保存済み report の ID です。
   * 出力内容は `query` が決め、report は名前だけに使います。
   */
  titleReportId?: string
  /** Artifact の形式です。 */
  format: 'csv' | 'pdf'
  /**
   * Export header、metric、unit、risk label に利用する locale です。
   * `ja` / `ja-*` は日本語、`en` / `en-*` は英語へ正規化し、省略時と未対応値は英語へfallbackします。
   */
  locale?: string
}

/**
 * Display names that replace the internal IDs of Analytics group keys.
 *
 * Each lookup returns undefined when the name is unknown, for example after the Team, Project, or
 * member was removed, and the resolver then falls back to the next readable value.
 */
export type AnalyticsGroupLabelLookup = {
  /** Returns the display name of a Team ID. */
  team?: (teamId: string) => string | undefined
  /**
   * Returns the display name of a Project ID. Pass the Team when it is known, since a Project ID
   * can repeat across Teams.
   */
  project?: (projectId: string, teamId?: string) => string | undefined
  /** Returns the display name of a Workspace member key. */
  member?: (memberKey: string) => string | undefined
  /** Returns the display name of a Team-qualified Work Item Type key (`teamId\0workItemTypeId`). */
  workItemType?: (key: string) => string | undefined
  /** Returns the localized label of a workflow status category. */
  statusCategory?: (category: string) => string | undefined
  /** Returns the localized label of a Work Item priority. */
  priority?: (priority: string) => string | undefined
  /** Returns the localized label of a work phase key the Workspace did not name. */
  workPhase?: (phaseKey: string) => string | undefined
  /**
   * Returns the localized name of an investment category or accounting group the Workspace did not
   * name, including `unclassified`, `capex`, and `opex` (ADR 0150).
   */
  investment?: (key: string) => string | undefined
  /** Localized label of a group whose dimension value is not set, such as an unassigned Work Item. */
  unset: string
}

/** Project names of a Team directory, for `AnalyticsGroupLabelLookup.project`. */
export type AnalyticsProjectNames = {
  /** Names keyed by Project ID; a Project ID shared by Teams under different names lists each as `name (Team)`. */
  byProject: ReadonlyMap<string, string>
  /** Names keyed by Team-qualified Project key (`teamId\0projectId`). */
  byTeamProject: ReadonlyMap<string, string>
}

/**
 * Collects Project names so that a Project ID shared by several Teams never takes an unrelated
 * Team's Project name: with the Team the name is exact, and without it every candidate is shown.
 *
 * @param teams - Teams with their Projects.
 * @returns Project names by Project ID and by Team-qualified key.
 */
export function createAnalyticsProjectNames(
  teams: readonly { id: string; name: string; projects: readonly { id: string; name: string }[] }[],
): AnalyticsProjectNames {
  const byTeamProject = new Map<string, string>()
  const candidates = new Map<string, Array<{ teamName: string; name: string }>>()
  for (const team of teams) {
    for (const project of team.projects) {
      byTeamProject.set(`${team.id}\0${project.id}`, project.name)
      const list = candidates.get(project.id) ?? []
      list.push({ teamName: team.name, name: project.name })
      candidates.set(project.id, list)
    }
  }
  const byProject = new Map<string, string>()
  for (const [projectId, list] of candidates) {
    const names = new Set(list.map((candidate) => candidate.name))
    byProject.set(
      projectId,
      names.size === 1
        ? [...names][0] ?? projectId
        : list.map((candidate) => `${candidate.name} (${candidate.teamName})`).join(' / '),
    )
  }
  return { byProject, byTeamProject }
}

/**
 * Tells whether an Analytics group collects the Work Items whose dimension value is not set.
 *
 * @param groupBy - Dimension the widget groups by.
 * @param key - Group key returned by the API.
 * @returns True for the group of Work Items without a Project, an assignee, a Cycle, a Milestone, or
 *   a custom field value.
 */
export function isAnalyticsUnsetGroup(groupBy: AnalyticsGroupBy | undefined, key: string): boolean {
  if (groupBy === undefined) return false
  if (groupBy.dimension === 'custom-field') return key === 'unset'
  return key === '' && (
    groupBy.dimension === 'team' ||
    groupBy.dimension === 'project' ||
    groupBy.dimension === 'assignee' ||
    groupBy.dimension === 'cycle' ||
    groupBy.dimension === 'milestone'
  )
}

/**
 * Resolves the label people read for an Analytics group, replacing internal IDs with names.
 *
 * Calendar buckets, Cycles, Milestones, and custom field values keep the API label; the API labels
 * Cycle and Milestone groups with the titles the caller may read. A Team, Project, or
 * member whose name is unknown keeps the API label so that nothing is hidden.
 *
 * @param groupBy - Dimension the widget groups by; undefined for widgets without one.
 * @param group - Group key and API label.
 * @param lookup - Display names and localized labels.
 * @returns The label to show.
 */
export function resolveAnalyticsGroupLabel(
  groupBy: AnalyticsGroupBy | undefined,
  group: Pick<AnalyticsGroup, 'key' | 'label'>,
  lookup: AnalyticsGroupLabelLookup,
): string {
  if (isAnalyticsUnsetGroup(groupBy, group.key)) return lookup.unset
  switch (groupBy?.dimension) {
    case 'team':
      return lookup.team?.(group.key) ?? group.label
    case 'project': {
      // Earned value groups key a Project by `teamId\0projectId`, since a Project ID can repeat across Teams.
      const separator = group.key.indexOf('\0')
      if (separator > 0) {
        return lookup.project?.(group.key.slice(separator + 1), group.key.slice(0, separator)) ?? group.label
      }
      return lookup.project?.(group.key) ?? group.label
    }
    case 'assignee':
      return lookup.member?.(group.key) ?? group.label
    case 'status':
      return lookup.statusCategory?.(group.key) ?? group.label
    case 'priority':
      return lookup.priority?.(group.key) ?? group.label
    case 'phase':
      // The server labels a phase the Workspace did not name with its key.
      return group.label === group.key ? lookup.workPhase?.(group.key) ?? group.label : group.label
    case 'investment-category':
    case 'investment-group':
      // The server labels a category the Workspace did not name, and every accounting group, with its key.
      return group.label === group.key ? lookup.investment?.(group.key) ?? group.label : group.label
    case 'work-item-type': {
      const name = lookup.workItemType?.(group.key)
      if (name !== undefined) return name
      const parts = readSearchWorkItemTypeKey(group.key)
      if (parts === undefined) return group.label
      const teamName = lookup.team?.(parts.teamId)
      return teamName === undefined ? group.label : `${teamName} · ${parts.workItemTypeId}`
    }
    default:
      return group.label
  }
}
