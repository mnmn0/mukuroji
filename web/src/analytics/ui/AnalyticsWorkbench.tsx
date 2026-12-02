import { ResponsiveDisclosure } from '../../shared/ui/ResponsiveDisclosure'
import type {
  AnalyticsCustomFieldFilter,
  AnalyticsDelivery,
  AnalyticsDateRange,
  AnalyticsEvidenceInput,
  AnalyticsEvidenceItem,
  AnalyticsEvidenceResponse,
  AnalyticsFilter,
  AnalyticsGroupBy,
  AnalyticsGroupLabelLookup,
  AnalyticsMetricKey,
  AnalyticsReport,
  AnalyticsSchedule,
  AnalyticsSnapshot,
  AnalyticsSnapshotRecord,
  AnalyticsVisualization,
  AnalyticsTableRow,
  AnalyticsWeighting,
  AnalyticsWidget,
  AnalyticsWidgetResult,
  CreateAnalyticsReportInput,
} from '@mukuroji/contracts'
import {
  DEFAULT_WORKSPACE_CALENDAR_SETTINGS,
  WORKSPACE_CALENDAR_PERIOD_PRESETS,
  resolveAnalyticsGroupLabel,
  type WorkspaceCalendarPeriodPreset,
} from '@mukuroji/contracts'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  createTranslator,
  type Locale,
  type MessageKey,
} from '../../shared/i18n/i18n'
import { useModalFocus } from '../../shared/ui/useModalFocus'
import {
  createAnalyticsDisplayNames,
  createAnalyticsGroupLabelLookup,
} from '../model/groupLabels'
import type { ProjectDirectoryTeam } from '../../projects/api'
import type { AnalyticsExportFormat } from '../api'
import {
  analyticsCustomFieldOperatorUsesNumericValue,
  parseAnalyticsCustomFieldDraftValue,
  updateAnalyticsMultiSelectValues,
} from '../model/filterDraft'
import {
  analyticsCalendarDateBoundaryToInstant,
  formatAnalyticsCalendarDate,
} from '../model/timeZone'
import {
  applyAnalyticsFixedPeriod,
  applyAnalyticsPeriodPreset,
  isAnalyticsPeriodPreset,
  selectAnalyticsPeriodPreset,
  type AnalyticsPeriodCalendar,
} from '../model/periodPresets'
import { mergeAnalyticsAssigneeDraft } from '../model/assigneeFilter'
import {
  ANALYTICS_REPORT_TEMPLATES,
  analyticsReportTemplateLabelKeys,
  isAnalyticsReportTemplate,
  setWorkItemCostAggregation,
  type AnalyticsReportTemplate,
} from '../model/defaults'
import { listAnalyticsScheduleWeekdays } from '../model/scheduleWeekdays'
import { readRecord } from '../../shared/api/jsonValidation'
import { isAnalyticsFlowVisualization, type AnalyticsFlowVisualization } from '../model/flowChart'
import { AnalyticsFlowChart } from './AnalyticsFlowChart'
import { AnalyticsMilestoneTrendChart } from './AnalyticsMilestoneTrendChart'

/**
 * Analytics workbench の表示と操作に必要な props です。
 */
export type AnalyticsWorkbenchProps = {
  /**
   * 表示 locale です。
   */
  locale: Locale
  /**
   * 現在 user が参照できる saved report です。
   */
  reports: AnalyticsReport[]
  /** Recent scheduled deliveries to the current user, newest first. */
  deliveries?: readonly AnalyticsDelivery[]
  /** Opens the snapshot of a delivery to the current user. */
  onOpenDelivery?: (delivery: AnalyticsDelivery) => void
  /** Whether the delivery list failed to load; the reports stay usable. */
  deliveriesFailed?: boolean
  /** Reloads the delivery list after a failure. */
  onRetryDeliveries?: () => void
  /** Whether older deliveries remain to be read. */
  hasMoreDeliveries?: boolean
  /** Reads the next page of older deliveries. */
  onLoadMoreDeliveries?: () => void
  /**
   * URL で選択された report ID です。
   */
  selectedReportId?: string
  /**
   * 実行中 query の filter です。
   */
  filter: AnalyticsFilter
  /**
   * Workspace fiscal year start and week start that period presets follow. Presets stay disabled
   * while it is undefined, so a period is never laid out on a calendar the Workspace did not choose.
   */
  calendarSettings?: AnalyticsPeriodCalendar
  /**
   * Whether the latest Workspace calendar settings read failed, so the period picker explains why
   * it is disabled.
   */
  calendarSettingsFailed?: boolean
  /**
   * Reads the Workspace calendar settings again after a failure.
   */
  onRetryCalendarSettings?: () => void
  /**
   * Forecast risk と比較する target date range です。
   */
  forecastBaseline?: AnalyticsDateRange
  /**
   * Forecast の単位です。`effort` は正本見積の合計で予測し、省略時は件数で予測します。
   */
  forecastWeighting?: AnalyticsWeighting
  /**
   * Calendar bucket と日付表示に使う IANA timezone です。
   */
  timeZone: string
  /**
   * Query または builder preview に使う widget 定義です。
   */
  widgets: AnalyticsWidget[]
  /**
   * Permission 適用済み query snapshot です。
   */
  snapshot?: AnalyticsSnapshot
  /**
   * 選択中 report に保存された immutable snapshot record です。
   */
  snapshots?: AnalyticsSnapshotRecord[]
  /**
   * Viewer で表示中の snapshot record ID です。
   */
  selectedSnapshotId?: string
  /**
   * より古い snapshot page が残っているかどうかです。
   */
  hasMoreSnapshots?: boolean
  /**
   * より古い snapshot page の読み込み中表示です。
   */
  isLoadingMoreSnapshots?: boolean
  /**
   * Drill-down drawer に表示する evidence page です。
   */
  evidence?: AnalyticsEvidenceResponse
  /**
   * Evidence drawer で選択中の metric です。
   */
  evidenceMetric?: AnalyticsMetricKey
  /**
   * Sidebar filter 候補に使う Team / Project directory です。
   */
  teams: ProjectDirectoryTeam[]
  /** Team-qualified Work Item Type options available across the visible Teams. */
  workItemTypes?: AnalyticsWorkItemTypeOption[]
  /** Members whose names replace member keys and that the assignee and recipient pickers offer. */
  members?: readonly AnalyticsMemberOption[]
  /** Custom fields the custom field pickers offer; field IDs are typed while this is empty. */
  customFields?: readonly AnalyticsCustomFieldOption[]
  /**
   * Report 一覧または snapshot の初回読み込み中表示です。
   */
  isLoading?: boolean
  /**
   * Evidence page の読み込み中表示です。
   */
  isEvidenceLoading?: boolean
  /**
   * Load または mutation の error message です。
   */
  errorMessage?: string
  /**
   * Share、snapshot、export mutation の完了通知です。
   */
  noticeMessage?: string
  /**
   * Widget builder を表示するかどうかです。
   */
  builder?: boolean
  /**
   * 現在 user が report を保存・削除・配信設定できるかどうかです。
   */
  canManageReports?: boolean
  /**
   * Story / test で schedule dialog を初期表示するかどうかです。
   */
  initialScheduleOpen?: boolean
  /**
   * Saved report selector が変更されたときの callback です。
   */
  onSelectReport?: (reportId?: string) => void
  /**
   * Filter toolbar が変更されたときの callback です。
   */
  onFilterChange?: (filter: AnalyticsFilter) => void
  /**
   * Forecast baseline date range が変更されたときの callback です。
   */
  onForecastBaselineChange?: (baseline?: AnalyticsDateRange) => void
  /**
   * Forecast の単位が変更されたときの callback です。
   */
  onForecastWeightingChange?: (weighting?: AnalyticsWeighting) => void
  /**
   * Timezone が変更されたときの callback です。
   */
  onTimeZoneChange?: (timeZone: string) => void
  /**
   * Builder mode が変更されたときの callback です。
   */
  onBuilderChange?: (builder: boolean) => void
  /**
   * Builder の widget 定義が変更されたときの callback です。
   */
  onWidgetsChange?: (widgets: AnalyticsWidget[]) => void
  /**
   * Report draft を新規作成または更新するときの callback です。
   */
  onSaveReport?: (input: CreateAnalyticsReportInput) => Promise<void> | void
  /**
   * 選択中 report を削除するときの callback です。
   */
  onDeleteReport?: (report: AnalyticsReport) => Promise<void> | void
  /**
   * 選択中 report の immutable snapshot を保存するときの callback です。
   */
  onCreateSnapshot?: () => Promise<void> | void
  /**
   * Live query または保存済み snapshot を切り替える callback です。
   */
  onSelectSnapshot?: (snapshotId?: string) => void
  /**
   * より古い snapshot page を一つ読み込む callback です。
   */
  onLoadMoreSnapshots?: () => void
  /**
   * 現在 URL を共有するときの callback です。
   */
  onShare?: () => Promise<void> | void
  /**
   * CSV または PDF export を開始する callback です。
   */
  onExport?: (format: AnalyticsExportFormat) => Promise<void> | void
  /**
   * Widget metric の evidence drawer を開く callback です。
   */
  onOpenEvidence?: (input: AnalyticsEvidenceInput) => void
  /**
   * Evidence の次 page を読み込む callback です。
   */
  onLoadMoreEvidence?: () => void
  /**
   * Evidence drawer を閉じる callback です。
   */
  onCloseEvidence?: () => void
  /**
   * Evidence から Work Item 画面を開く callback です。
   */
  onOpenWorkItem?: (item: AnalyticsEvidenceItem) => void
  /**
   * Report schedule を保存する callback です。失敗時は `false` を返します。
   */
  onSaveSchedule?: (
    schedule: AnalyticsSchedule | null,
  ) => Promise<boolean | void> | boolean | void
  /**
   * Empty state から example report を開始する callback です。
   */
  onStartExample?: () => void
  /**
   * Starts a new ad-hoc report from a template, such as the AI-driven development scorecard (ADR 0126).
   */
  onStartTemplate?: (template: AnalyticsReportTemplate) => void
  /**
   * Empty state から空の builder を開始する callback です。
   */
  onCreateBlank?: () => void
  /**
   * Load error を再試行する callback です。
   */
  onRetry?: () => void
}

/** Stable empty member list, so the default does not change the group label lookup each render. */
const emptyMembers: readonly AnalyticsMemberOption[] = []
/** Stable empty delivery list for the default prop. */
const emptyDeliveries: readonly AnalyticsDelivery[] = []

/** Stable empty custom field list for the default prop value. */
const emptyCustomFields: readonly AnalyticsCustomFieldOption[] = []

/** One custom field the Analytics pickers offer. */
export type AnalyticsCustomFieldOption = {
  /** Custom field definition ID. */
  id: string
  /** Field name people choose by. */
  label: string
}

/** One member whose name Analytics shows in place of the member key. */
export type AnalyticsMemberOption = {
  /** Normalized member key, which Work Items store as the assignee. */
  id: string
  /** Email address, shown when the member has no name. */
  email: string
  /** Display name. */
  name?: string
}

/** One Team-qualified Work Item Type option shown by Analytics filters. */
export type AnalyticsWorkItemTypeOption = {
  /** Canonical filter value containing the Team and Work Item Type IDs. */
  filterValue: string
  /** Human-readable Team and Work Item Type label. */
  label: string
}

/** Prefix of the report selector options that start a template instead of opening a saved report. */
const templateOptionPrefix = 'template:'

/**
 * Theme-aware chart colors. The variables are defined for the light and dark themes in
 * `index.css`, so the grid stays secondary to the data series on either surface.
 */
const analyticsChartColors = {
  grid: 'var(--workbench-chart-grid)',
  missing: 'var(--workbench-chart-missing)',
  pointFill: 'var(--workbench-chart-point-fill)',
  series: 'var(--workbench-chart-series)',
}

const metricKeys = [
  'throughput',
  'cycle-time',
  'lead-time',
  'wip',
  'overdue',
  'scope-change',
  'velocity',
  'sla',
  'remaining-scope',
  'cumulative-flow',
  'milestone-trend',
  'agent-tokens',
  'agent-cost',
  'agent-run-failure-rate',
  'agent-rework-rate',
  'agent-intervention-rate',
  'agent-autonomy-rate',
  'work-item-unit-cost',
  'work-item-agent-cost',
  'evm-spi',
  'evm-cpi',
  'evm-eac',
  'status-time',
] as const satisfies readonly AnalyticsMetricKey[]

const statusCategories = [
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
] as const

const customFieldOperators = [
  'equals',
  'not-equals',
  'contains',
  'greater-than',
  'greater-than-or-equal',
  'less-than',
  'less-than-or-equal',
  'is-empty',
  'is-not-empty',
] as const satisfies readonly AnalyticsCustomFieldFilter['operator'][]

const metricLabelKeys: Record<AnalyticsMetricKey, MessageKey> = {
  throughput: 'analytics.metric.throughput',
  'cycle-time': 'analytics.metric.cycleTime',
  'lead-time': 'analytics.metric.leadTime',
  wip: 'analytics.metric.wip',
  overdue: 'analytics.metric.overdue',
  'scope-change': 'analytics.metric.scopeChange',
  velocity: 'analytics.metric.velocity',
  sla: 'analytics.metric.sla',
  'remaining-scope': 'analytics.metric.remainingScope',
  'cumulative-flow': 'analytics.metric.cumulativeFlow',
  'milestone-trend': 'analytics.metric.milestoneTrend',
  'agent-tokens': 'analytics.metric.agentTokens',
  'agent-cost': 'analytics.metric.agentCost',
  'agent-run-failure-rate': 'analytics.metric.agentRunFailureRate',
  'agent-rework-rate': 'analytics.metric.agentReworkRate',
  'agent-intervention-rate': 'analytics.metric.agentInterventionRate',
  'agent-autonomy-rate': 'analytics.metric.agentAutonomyRate',
  'work-item-unit-cost': 'analytics.metric.workItemUnitCost',
  'work-item-agent-cost': 'analytics.metric.workItemAgentCost',
  'evm-spi': 'analytics.metric.evmSpi',
  'evm-cpi': 'analytics.metric.evmCpi',
  'evm-eac': 'analytics.metric.evmEac',
  'status-time': 'analytics.metric.statusTime',
}

const metricDescriptionKeys: Record<AnalyticsMetricKey, MessageKey> = {
  throughput: 'analytics.metricDescription.throughput',
  'cycle-time': 'analytics.metricDescription.cycleTime',
  'lead-time': 'analytics.metricDescription.leadTime',
  wip: 'analytics.metricDescription.wip',
  overdue: 'analytics.metricDescription.overdue',
  'scope-change': 'analytics.metricDescription.scopeChange',
  velocity: 'analytics.metricDescription.velocity',
  sla: 'analytics.metricDescription.sla',
  'remaining-scope': 'analytics.metricDescription.remainingScope',
  'cumulative-flow': 'analytics.metricDescription.cumulativeFlow',
  'milestone-trend': 'analytics.metricDescription.milestoneTrend',
  'agent-tokens': 'analytics.metricDescription.agentTokens',
  'agent-cost': 'analytics.metricDescription.agentCost',
  'agent-run-failure-rate': 'analytics.metricDescription.agentRunFailureRate',
  'agent-rework-rate': 'analytics.metricDescription.agentReworkRate',
  'agent-intervention-rate': 'analytics.metricDescription.agentInterventionRate',
  'agent-autonomy-rate': 'analytics.metricDescription.agentAutonomyRate',
  'work-item-unit-cost': 'analytics.metricDescription.workItemUnitCost',
  'work-item-agent-cost': 'analytics.metricDescription.workItemAgentCost',
  'evm-spi': 'analytics.metricDescription.evmSpi',
  'evm-cpi': 'analytics.metricDescription.evmCpi',
  'evm-eac': 'analytics.metricDescription.evmEac',
  'status-time': 'analytics.metricDescription.statusTime',
}

/**
 * Checks whether a metric summarizes the cost of each completed Work Item, the only metrics that
 * take a mean or median (ADR 0126).
 *
 * @param metric - Metric key.
 * @returns Whether the metric is the Work Item unit cost or AI cost.
 */
function isWorkItemCostMetric(metric: AnalyticsMetricKey) {
  return metric === 'work-item-unit-cost' || metric === 'work-item-agent-cost'
}

/** Dimensions an earned value widget may group by; it is measured per Project at the as-of date. */
const earnedValueGroupDimensions = ['team', 'project'] as const

/**
 * Returns whether a metric is an earned value metric (SPI, CPI, or EAC).
 *
 * @param metric - Metric key.
 * @returns Whether the metric is measured per Project at the as-of date.
 */
function isEarnedValueMetric(metric: AnalyticsMetricKey) {
  return metric === 'evm-spi' || metric === 'evm-cpi' || metric === 'evm-eac'
}

/**
 * Checks whether a metric adds up Agent Run telemetry, the only metrics that group by model.
 *
 * @param metric - Metric key.
 * @returns Whether the metric is Agent tokens or Agent estimated cost.
 */
function isAgentUsageMetric(metric: AnalyticsMetricKey) {
  return metric === 'agent-tokens' || metric === 'agent-cost'
}

/**
 * Keeps a widget's group-by valid for an earned value metric: Team or Project, and a chart always
 * groups by one of them.
 *
 * @param widget - Widget whose metric is an earned value metric.
 * @returns The widget with a Team or Project group-by, or none for a metric or table.
 */
function withEarnedValueGroupBy(widget: AnalyticsWidget): AnalyticsWidget {
  const dimension = widget.groupBy?.dimension
  if (dimension === 'team' || dimension === 'project') return widget
  if (widget.type === 'chart') return { ...widget, groupBy: { dimension: 'project' } }
  return { ...widget, groupBy: undefined }
}

/** Calendar bucket dimensions, the only group-by a Milestone trend accepts. */
const calendarGroupDimensions = ['day', 'week', 'month'] as const

/**
 * Returns whether a group-by is absent or a calendar bucket.
 *
 * @param groupBy - Widget group-by.
 * @returns Whether a Milestone trend accepts it.
 */
function isCalendarGroup(groupBy: AnalyticsWidget['groupBy']) {
  return groupBy === undefined || calendarGroupDimensions.some((dimension) => dimension === groupBy.dimension)
}

const tableColumnLabelKeys: Readonly<Record<string, MessageKey>> = {
  actualHours: 'analytics.earnedValue.actualHours',
  baselineEndDate: 'analytics.milestoneTrend.baseline',
  budgetAtCompletionHours: 'analytics.earnedValue.budgetAtCompletionHours',
  earnedValueHours: 'analytics.earnedValue.earnedValueHours',
  plannedValueHours: 'analytics.earnedValue.plannedValueHours',
  changeCount: 'analytics.milestoneTrend.changes',
  forecastEndDate: 'analytics.milestoneTrend.latest',
  milestoneId: 'analytics.milestoneTrend.milestoneId',
  periodStartForecastEndDate: 'analytics.milestoneTrend.periodStart',
  shiftDays: 'analytics.milestoneTrend.shift',
  occurredAt: 'analytics.table.occurredAt',
  projectId: 'analytics.table.projectId',
  teamId: 'analytics.table.teamId',
  value: 'analytics.table.value',
  workItemId: 'analytics.table.workItemId',
}

const widgetTypeLabelKeys: Record<AnalyticsWidget['type'], MessageKey> = {
  metric: 'analytics.builder.type.metric',
  chart: 'analytics.builder.type.chart',
  table: 'analytics.builder.type.table',
}

/**
 * Analytics report viewer、builder、drill-down を描画します。
 */
export function AnalyticsWorkbench({
  locale,
  reports,
  deliveries = emptyDeliveries,
  onOpenDelivery,
  deliveriesFailed = false,
  onRetryDeliveries,
  hasMoreDeliveries = false,
  onLoadMoreDeliveries,
  selectedReportId,
  filter,
  calendarSettings,
  calendarSettingsFailed = false,
  onRetryCalendarSettings,
  forecastBaseline,
  forecastWeighting,
  timeZone,
  widgets,
  snapshot,
  snapshots = [],
  selectedSnapshotId,
  hasMoreSnapshots = false,
  evidence,
  evidenceMetric,
  teams,
  workItemTypes = [],
  members = emptyMembers,
  customFields = emptyCustomFields,
  isLoading = false,
  isLoadingMoreSnapshots = false,
  isEvidenceLoading = false,
  errorMessage,
  noticeMessage,
  builder = false,
  canManageReports = false,
  initialScheduleOpen = false,
  onSelectReport,
  onFilterChange,
  onForecastBaselineChange,
  onForecastWeightingChange,
  onTimeZoneChange,
  onBuilderChange,
  onWidgetsChange,
  onSaveReport,
  onDeleteReport,
  onCreateSnapshot,
  onSelectSnapshot,
  onLoadMoreSnapshots,
  onShare,
  onExport,
  onOpenEvidence,
  onLoadMoreEvidence,
  onCloseEvidence,
  onOpenWorkItem,
  onSaveSchedule,
  onStartExample,
  onStartTemplate,
  onCreateBlank,
  onRetry,
}: AnalyticsWorkbenchProps) {
  const t = useMemo(() => createTranslator(locale), [locale])
  const groupLabelLookup = useMemo(
    () => createAnalyticsGroupLabelLookup(
      createAnalyticsDisplayNames(teams, workItemTypes, members),
      t,
    ),
    [members, t, teams, workItemTypes],
  )
  const selectedReport = reports.find((report) => report.id === selectedReportId)
  const [draftId] = useState(
    selectedReport?.id ?? createAnalyticsClientId('report'),
  )
  const [draftName, setDraftName] = useState(
    selectedReport?.name ?? t('analytics.builder.untitled'),
  )
  const [draftDescription, setDraftDescription] = useState(
    selectedReport?.description ?? '',
  )
  const [draftVisibility, setDraftVisibility] = useState<
    AnalyticsReport['visibility']
  >(selectedReport?.visibility ?? 'personal')
  const [draftTeamId, setDraftTeamId] = useState(selectedReport?.teamId ?? '')
  const [draftProjectId, setDraftProjectId] = useState(selectedReport?.projectId ?? '')
  const [isScheduleOpen, setIsScheduleOpen] = useState(initialScheduleOpen)
  const [isSaving, setIsSaving] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const reportSchedule = selectedReport?.schedule
  const isReportDraftValid = Boolean(draftName.trim()) &&
    widgets.length > 0 &&
    (draftVisibility !== 'team' || Boolean(draftTeamId.trim())) &&
    (draftVisibility !== 'project' || Boolean(draftTeamId.trim() && draftProjectId.trim()))
  const isTeamVisibilityValid = (selectedReport?.visibility !== 'team' ||
    Boolean(selectedReport.teamId?.trim())) &&
    (selectedReport?.visibility !== 'project' ||
      Boolean(selectedReport.teamId?.trim() && selectedReport.projectId?.trim()))
  const metricResults = snapshot?.widgets.filter((result) =>
    resolveWidgetType(widgets, result.widgetId) === 'metric') ?? []
  const contentResults = snapshot?.widgets.filter((result) =>
    resolveWidgetType(widgets, result.widgetId) !== 'metric') ?? []
  const showEmptyState = !isLoading &&
    !errorMessage &&
    reports.length === 0 &&
    !selectedReport &&
    !snapshot &&
    !builder &&
    widgets.length === 0

  const saveReport = async () => {
    if (!onSaveReport || !isReportDraftValid) {
      return
    }

    setIsSaving(true)
    try {
      await onSaveReport({
        description: draftDescription.trim() || undefined,
        filter,
        forecastBaseline,
        ...(forecastWeighting === 'effort' ? { forecastWeighting } : {}),
        id: draftId,
        name: draftName.trim(),
        schedule: selectedReport?.schedule,
        teamId: draftVisibility === 'team' || draftVisibility === 'project'
          ? draftTeamId || undefined
          : undefined,
        projectId: draftVisibility === 'project' ? draftProjectId || undefined : undefined,
        timeZone,
        visibility: draftVisibility,
        widgets,
      } as CreateAnalyticsReportInput)
    } finally {
      setIsSaving(false)
    }
  }

  const deleteReport = async () => {
    if (!selectedReport || !onDeleteReport) {
      return
    }

    setIsDeleting(true)
    try {
      await onDeleteReport(selectedReport)
    } finally {
      setIsDeleting(false)
    }
  }

  if (showEmptyState) {
    return (
      <AnalyticsEmptyState
        deliveriesFailed={deliveriesFailed}
        t={t}
        onCreateBlank={onCreateBlank}
        onRetryDeliveries={onRetryDeliveries}
        onStartExample={onStartExample}
        {...(onStartTemplate === undefined ? {} : { onStartTemplate })}
      />
    )
  }

  return (
    <div className="min-h-full bg-[var(--workbench-canvas)]">
      <header className="border-b border-[var(--workbench-border)] bg-surface px-[clamp(20px,3vw,34px)] pb-5 pt-6">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-5">
          <div className="min-w-0">
            <p className="workbench-eyebrow">{t('analytics.eyebrow')}</p>
            <h1 className="workbench-title mt-2 text-page-title">
              {selectedReport?.name ?? t('analytics.title')}
            </h1>
            <p className="workbench-description mt-2 max-w-[760px]">
              {selectedReport?.description ?? t('analytics.description')}
            </p>
          </div>
          <label className="grid min-w-[260px] gap-2 text-xs font-semibold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">
            {t('analytics.savedReport')}
            <select
              className="workbench-input min-h-11 px-3 normal-case tracking-normal"
              data-testid="analytics-report-selector"
              value={selectedReportId ?? ''}
              onChange={(event) => {
                const value = event.target.value
                const template = value.startsWith(templateOptionPrefix) ? value.slice(templateOptionPrefix.length) : undefined
                if (isAnalyticsReportTemplate(template)) onStartTemplate?.(template)
                else onSelectReport?.(value || undefined)
              }}
            >
              <option value="">{t('analytics.adHocReport')}</option>
              {reports.map((report) => (
                <option key={report.id} value={report.id}>
                  {report.name}
                </option>
              ))}
              {onStartTemplate === undefined ? null : (
                <optgroup label={t('analytics.template.group')}>
                  {ANALYTICS_REPORT_TEMPLATES.map((template) => (
                    <option key={template} value={`${templateOptionPrefix}${template}`}>
                      {t(analyticsReportTemplateLabelKeys[template])}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          {deliveries.length > 0 ? (
            <label className="grid min-w-[260px] gap-2 text-xs font-semibold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">
              {t('analytics.deliveries.label')}
              <select
                className="workbench-input min-h-11 px-3 normal-case tracking-normal"
                data-testid="analytics-delivery-selector"
                value={deliveries.find((delivery) =>
                  delivery.reportId === selectedReportId && delivery.snapshotId === selectedSnapshotId
                )?.snapshotId ?? ''}
                onChange={(event) => {
                  const delivery = deliveries.find((item) => item.snapshotId === event.target.value)
                  if (delivery) onOpenDelivery?.(delivery)
                }}
              >
                <option value="">{t('analytics.deliveries.choose')}</option>
                {deliveries.map((delivery) => (
                  <option key={delivery.snapshotId} value={delivery.snapshotId}>
                    {delivery.reportName}
                    {' · '}
                    {formatDateTime(delivery.deliveredAt, locale, timeZone)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {hasMoreDeliveries && onLoadMoreDeliveries ? (
            <button
              className="self-end pb-2 text-xs font-medium text-[var(--workbench-primary-text)] underline underline-offset-2"
              data-testid="analytics-deliveries-more"
              type="button"
              onClick={onLoadMoreDeliveries}
            >
              {t('analytics.deliveries.loadMore')}
            </button>
          ) : null}
          {deliveriesFailed ? (
            <span className="flex flex-wrap items-center gap-2 self-end pb-2 text-xs font-medium text-fg-red-800" data-testid="analytics-deliveries-error" role="alert">
              {t('analytics.deliveries.error')}
              {onRetryDeliveries ? (
                <button className="underline underline-offset-2" type="button" onClick={onRetryDeliveries}>
                  {t('analytics.action.retry')}
                </button>
              ) : null}
            </span>
          ) : null}
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <SnapshotMetadata locale={locale} snapshot={snapshot} t={t} />
            {selectedReport && (snapshots.length > 0 || hasMoreSnapshots) ? (
              <div className="flex flex-wrap items-center gap-2">
                {snapshots.length > 0 ? (
                  <label className="flex items-center gap-2 text-xs font-semibold text-[var(--workbench-muted)]">
                    {t('analytics.snapshot.label')}
                    <select
                      className="workbench-input min-h-9 max-w-[240px] px-2 text-xs"
                      value={selectedSnapshotId ?? ''}
                      onChange={(event) =>
                        onSelectSnapshot?.(event.target.value || undefined)}
                    >
                      <option value="">{t('analytics.snapshot.live')}</option>
                      {snapshots.map((record) => (
                        <option key={record.id} value={record.id}>
                          {formatDateTime(
                            record.createdAt,
                            locale,
                            record.snapshot.timeZone,
                          )}
                          {' · '}r{record.reportRevision ?? '—'}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {hasMoreSnapshots ? (
                  <button
                    className="workbench-button-secondary min-h-8 px-2.5 text-xs disabled:cursor-wait disabled:opacity-60"
                    data-testid="analytics-snapshot-load-older"
                    disabled={isLoadingMoreSnapshots || !onLoadMoreSnapshots}
                    type="button"
                    onClick={onLoadMoreSnapshots}
                  >
                    {t(isLoadingMoreSnapshots
                      ? 'analytics.snapshot.loadingOlder'
                      : 'analytics.snapshot.loadOlder')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('analytics.actions')}>
            <button
              className="workbench-button-secondary min-h-10 px-3"
              disabled={!canManageReports}
              type="button"
              onClick={() => onBuilderChange?.(!builder)}
            >
              {t(builder ? 'analytics.action.preview' : 'analytics.action.edit')}
            </button>
            <button
              className="workbench-button-primary min-h-10 px-4 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={
                !canManageReports ||
                !onSaveReport ||
                !isReportDraftValid ||
                isSaving
              }
              type="button"
              onClick={() => void saveReport()}
            >
              {isSaving ? t('analytics.action.saving') : t('analytics.action.save')}
            </button>
            <button
              className="workbench-button-secondary min-h-10 px-3 disabled:opacity-50"
              disabled={!selectedReport || !onCreateSnapshot}
              type="button"
              onClick={() => void onCreateSnapshot?.()}
            >
              {t('analytics.action.snapshot')}
            </button>
            <button
              className="workbench-button-secondary min-h-10 px-3 disabled:opacity-50"
              disabled={!selectedReport || !onShare}
              type="button"
              onClick={() => void onShare?.()}
            >
              {t('analytics.action.share')}
            </button>
            <button
              className="workbench-button-secondary min-h-10 px-3 disabled:opacity-50"
              disabled={!selectedReport || !onSaveSchedule || !canManageReports}
              type="button"
              onClick={() => setIsScheduleOpen(true)}
            >
              {t('analytics.action.schedule')}
            </button>
            <button
              className="workbench-button-secondary min-h-10 px-3 disabled:opacity-50"
              disabled={!snapshot || !onExport}
              type="button"
              onClick={() => void onExport?.('csv')}
            >
              {t('analytics.action.csv')}
            </button>
            <button
              className="workbench-button-secondary min-h-10 px-3 disabled:opacity-50"
              disabled={!snapshot || !onExport}
              type="button"
              onClick={() => void onExport?.('pdf')}
            >
              {t('analytics.action.pdf')}
            </button>
          </div>
        </div>
      </header>

      <AnalyticsFilterToolbar
        {...(calendarSettings ? { calendarSettings } : {})}
        calendarSettingsFailed={calendarSettingsFailed}
        {...(onRetryCalendarSettings ? { onRetryCalendarSettings } : {})}
        filter={filter}
        forecastBaseline={forecastBaseline}
        {...(forecastWeighting ? { forecastWeighting } : {})}
        t={t}
        customFields={customFields}
        members={members}
        teams={teams}
        timeZone={timeZone}
        workItemTypes={workItemTypes}
        onFilterChange={onFilterChange}
        onForecastBaselineChange={onForecastBaselineChange}
        {...(onForecastWeightingChange ? { onForecastWeightingChange } : {})}
        onTimeZoneChange={onTimeZoneChange}
      />

      {errorMessage ? (
        <div className="mx-[clamp(20px,3vw,34px)] mt-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-semibold text-fg-red-800" role="alert">
          <span>{errorMessage}</span>
          {onRetry ? (
            <button className="underline underline-offset-2" type="button" onClick={onRetry}>
              {t('analytics.action.retry')}
            </button>
          ) : null}
        </div>
      ) : null}
      {noticeMessage ? (
        <div
          className="mx-[clamp(20px,3vw,34px)] mt-5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-fg-emerald-800"
          role="status"
        >
          {noticeMessage}
        </div>
      ) : null}

      <div className={builder
        ? 'grid grid-cols-[310px_minmax(0,1fr)] items-start gap-5 px-[clamp(20px,3vw,34px)] py-5 max-[980px]:grid-cols-1'
        : 'px-[clamp(20px,3vw,34px)] py-5'}
      >
        {builder ? (
          <AnalyticsBuilderPanel
            customFields={customFields}
            description={draftDescription}
            name={draftName}
            selectedProjectId={draftProjectId}
            selectedTeamId={draftTeamId}
            t={t}
            teams={teams}
            visibility={draftVisibility}
            widgets={widgets}
            onDescriptionChange={setDraftDescription}
            onNameChange={setDraftName}
            onSelectedProjectIdChange={setDraftProjectId}
            onSelectedTeamIdChange={(teamId) => {
              setDraftTeamId(teamId)
              // A Project belongs to one Team, so changing the Team clears the Project.
              setDraftProjectId('')
            }}
            onVisibilityChange={setDraftVisibility}
            onWidgetsChange={onWidgetsChange}
          />
        ) : null}

        <div className="min-w-0">
          {isLoading ? (
            <AnalyticsLoadingState t={t} />
          ) : snapshot ? (
            <div className="grid gap-5">
              {snapshot.widgets.length === 0 ? (
                <AnalyticsNoResults t={t} />
              ) : (
                <>
                  <div className="grid grid-cols-4 gap-4 max-[1240px]:grid-cols-2 max-[660px]:grid-cols-1" data-testid="analytics-kpi-grid">
                    {metricResults.map((result) => (
                      <AnalyticsMetricCard
                        key={result.widgetId}
                        locale={locale}
                        result={result}
                        snapshot={snapshot}
                        t={t}
                        widget={widgets.find((widget) => widget.id === result.widgetId)}
                        onOpenEvidence={onOpenEvidence}
                      />
                    ))}
                  </div>

                  <div className="grid grid-cols-12 gap-5" data-testid="analytics-widget-grid">
                    {contentResults.map((result) => (
                      <AnalyticsResultWidget
                        key={result.widgetId}
                        locale={locale}
                        periodEnd={filter.period.to}
                        result={result}
                        snapshot={snapshot}
                        t={t}
                        widget={widgets.find((widget) => widget.id === result.widgetId)}
                        groupLabelLookup={groupLabelLookup}
                        onOpenEvidence={onOpenEvidence}
                      />
                    ))}
                    <AnalyticsForecastCard
                      locale={locale}
                      snapshot={snapshot}
                      t={t}
                    />
                  </div>
                </>
              )}
            </div>
          ) : (
            <AnalyticsNoResults t={t} />
          )}
        </div>
      </div>

      {evidenceMetric ? (
        <AnalyticsEvidenceDrawer
          evidence={evidence}
          isLoading={isEvidenceLoading}
          locale={locale}
          metric={evidenceMetric}
          t={t}
          timeZone={timeZone}
          onClose={onCloseEvidence}
          onLoadMore={onLoadMoreEvidence}
          onOpenWorkItem={onOpenWorkItem}
        />
      ) : null}

      {isScheduleOpen ? (
        <AnalyticsScheduleDialog
          // A new weekly delivery goes out on the first day of the Workspace week, as a weekly
          // report covers the week just ended.
          defaultDayOfWeek={calendarSettings?.weekStartDay ?? DEFAULT_WORKSPACE_CALENDAR_SETTINGS.weekStartDay}
          initialSchedule={reportSchedule}
          members={members}
          isTeamVisibilityValid={isTeamVisibilityValid}
          isProjectReport={selectedReport?.visibility === 'project'}
          reportName={selectedReport?.name ?? draftName}
          t={t}
          timeZone={timeZone}
          onClose={() => setIsScheduleOpen(false)}
          onSave={async (schedule) => {
            const saved = await onSaveSchedule?.(schedule)
            if (saved !== false) {
              setIsScheduleOpen(false)
            }
          }}
        />
      ) : null}

      {selectedReport && builder && canManageReports ? (
        <div className="border-t border-[var(--workbench-border)] bg-surface px-[clamp(20px,3vw,34px)] py-4 text-right">
          <button
            className="min-h-10 rounded-md border border-red-200 bg-surface px-4 text-sm font-semibold text-fg-red-700 transition hover:bg-red-50 disabled:opacity-50"
            disabled={!onDeleteReport || isDeleting}
            type="button"
            onClick={() => void deleteReport()}
          >
            {isDeleting ? t('analytics.action.deleting') : t('analytics.action.delete')}
          </button>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Shows the first-run screen of a Workspace without reports, with any delivery-list failure.
 *
 * @param props - Empty state props.
 * @param props.deliveriesFailed - Whether the delivery list failed to load.
 * @param props.onCreateBlank - Starts a blank report.
 * @param props.onRetryDeliveries - Loads the delivery list again.
 * @param props.onStartExample - Starts the example report.
 * @param props.onStartTemplate - Starts a report from a template.
 * @param props.t - Translator.
 * @returns The empty state.
 */
function AnalyticsEmptyState({
  deliveriesFailed,
  onCreateBlank,
  onRetryDeliveries,
  onStartExample,
  onStartTemplate,
  t,
}: {
  deliveriesFailed?: boolean
  onCreateBlank?: () => void
  onRetryDeliveries?: () => void
  onStartExample?: () => void
  onStartTemplate?: (template: AnalyticsReportTemplate) => void
  t: ReturnType<typeof createTranslator>
}) {
  return (
    <div className="grid min-h-[calc(100svh-1px)] place-items-center bg-[var(--workbench-canvas)] px-6 py-16">
      <section className="workbench-panel w-full max-w-[760px] overflow-hidden text-center">
        <div className="border-b border-[var(--workbench-border)] bg-surface px-6 py-10">
          <span className="mx-auto grid h-12 w-12 place-items-center rounded-lg bg-[var(--workbench-surface-muted)] text-2xl text-[var(--workbench-primary-text)]" aria-hidden="true">
            ↗
          </span>
          <p className="workbench-eyebrow mt-6">{t('analytics.empty.eyebrow')}</p>
          <h1 className="workbench-title mt-3 text-page-title">{t('analytics.empty.title')}</h1>
          <p className="workbench-description mx-auto mt-3 max-w-[580px]">
            {t('analytics.empty.description')}
          </p>
          <div className="mt-7 flex flex-wrap justify-center gap-3">
            <button className="workbench-button-primary min-h-11 px-5" type="button" onClick={onStartExample}>
              {t('analytics.empty.example')}
            </button>
            {onStartTemplate === undefined ? null : (
              <button
                className="workbench-button-secondary min-h-11 px-5"
                data-testid="analytics-start-scorecard"
                type="button"
                onClick={() => onStartTemplate('ai-scorecard')}
              >
                {t('analytics.empty.scorecard')}
              </button>
            )}
            <button className="workbench-button-secondary min-h-11 px-5" type="button" onClick={onCreateBlank}>
              {t('analytics.empty.create')}
            </button>
          </div>
          {deliveriesFailed ? (
            <p className="mt-5 flex flex-wrap items-center justify-center gap-2 text-xs font-medium text-fg-red-800" data-testid="analytics-deliveries-error" role="alert">
              {t('analytics.deliveries.error')}
              {onRetryDeliveries ? (
                <button className="underline underline-offset-2" type="button" onClick={onRetryDeliveries}>
                  {t('analytics.action.retry')}
                </button>
              ) : null}
            </p>
          ) : null}
        </div>
        <div className="grid grid-cols-3 gap-px bg-[var(--workbench-border)] text-left max-[680px]:grid-cols-1">
          {[
            ['analytics.empty.feature.metrics', 'analytics.empty.feature.metricsDescription'],
            ['analytics.empty.feature.evidence', 'analytics.empty.feature.evidenceDescription'],
            ['analytics.empty.feature.delivery', 'analytics.empty.feature.deliveryDescription'],
          ].map(([titleKey, descriptionKey]) => (
            <div className="bg-surface p-5" key={titleKey}>
              <p className="text-sm font-semibold text-[var(--workbench-text)]">
                {t(titleKey as MessageKey)}
              </p>
              <p className="mt-2 text-sm font-medium text-[var(--workbench-muted)]">
                {t(descriptionKey as MessageKey)}
              </p>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

function SnapshotMetadata({
  locale,
  snapshot,
  t,
}: {
  locale: Locale
  snapshot?: AnalyticsSnapshot
  t: ReturnType<typeof createTranslator>
}) {
  if (!snapshot) {
    return <p className="text-sm font-medium text-[var(--workbench-muted)]">{t('analytics.notRun')}</p>
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-[var(--workbench-muted)]">
      <span className="workbench-badge-primary">
        {t('analytics.asOf')}: {formatDateTime(snapshot.asOf, locale, snapshot.timeZone)}
      </span>
      <span className="workbench-badge">{snapshot.timeZone}</span>
      <span className="workbench-badge">
        {t('analytics.evidenceCount').replace('{count}', String(snapshot.evidenceCount))}
      </span>
      <span className="font-mono text-[11px]" title={snapshot.queryHash}>
        {snapshot.queryHash.slice(0, 10)}
      </span>
    </div>
  )
}

function AnalyticsFilterToolbar({
  calendarSettings,
  calendarSettingsFailed,
  customFields,
  filter,
  forecastBaseline,
  forecastWeighting,
  members,
  onFilterChange,
  onForecastBaselineChange,
  onForecastWeightingChange,
  onRetryCalendarSettings,
  onTimeZoneChange,
  t,
  teams,
  timeZone,
  workItemTypes,
}: {
  calendarSettings?: AnalyticsPeriodCalendar
  calendarSettingsFailed: boolean
  /** Custom fields the custom field filter offers. */
  customFields: readonly AnalyticsCustomFieldOption[]
  /** Members the assignee filter offers. */
  members: readonly AnalyticsMemberOption[]
  onRetryCalendarSettings?: () => void
  filter: AnalyticsFilter
  forecastBaseline?: AnalyticsDateRange
  forecastWeighting?: AnalyticsWeighting
  onFilterChange?: (filter: AnalyticsFilter) => void
  onForecastBaselineChange?: (baseline?: AnalyticsDateRange) => void
  onForecastWeightingChange?: (weighting?: AnalyticsWeighting) => void
  onTimeZoneChange?: (timeZone: string) => void
  t: ReturnType<typeof createTranslator>
  teams: ProjectDirectoryTeam[]
  timeZone: string
  workItemTypes: AnalyticsWorkItemTypeOption[]
}) {
  const projects = uniqueProjects(teams)
  const teamOptions = includeSelectedFilterOptions(
    teams.map((team) => ({ label: team.name, value: team.id })),
    filter.teamIds,
  )
  const projectOptions = includeSelectedFilterOptions(
    projects.map((project) => ({ label: project.name, value: project.id })),
    filter.projectIds,
  )
  const statusOptions = includeSelectedFilterOptions(
    statusCategories.map((category) => ({
      label: t(`workItems.statusCategory.${category}`),
      value: category,
    })),
    filter.statusCategories,
  )
  const workItemTypeOptions = includeSelectedFilterOptions(
    workItemTypes.map((type) => ({ label: type.label, value: type.filterValue })),
    filter.workItemTypeIds,
  )
  const memberOptions = createAnalyticsMemberOptions(members)
  const memberIds = new Set(memberOptions.map((option) => option.value))
  // Assignees outside the member list, such as departed members, stay reachable by email.
  const pickedAssigneeIds = members.length > 0
    ? filter.assigneeUserIds?.filter((id) => memberIds.has(id)) ?? []
    : []
  const otherAssigneeIds = members.length > 0
    ? filter.assigneeUserIds?.filter((id) => !memberIds.has(id)) ?? []
    : filter.assigneeUserIds ?? []
  const assigneeDraft = useDebouncedDraft(
    otherAssigneeIds.join(', '),
    (value, editedFrom) => {
      onFilterChange?.({
        ...filter,
        assigneeUserIds: mergeAnalyticsAssigneeDraft(
          filter.assigneeUserIds,
          pickedAssigneeIds,
          value,
          editedFrom,
          members.length === 0,
        ),
      })
    },
  )
  const timeZoneDraft = useDebouncedDraft(
    timeZone,
    (value) => {
      const normalized = value.trim()
      if (normalized) onTimeZoneChange?.(normalized)
    },
  )

  return (
    <section className="relative z-20 border-b border-[var(--workbench-border)] bg-surface px-[clamp(20px,3vw,34px)] py-3" data-testid="analytics-filter-toolbar">
      <ResponsiveDisclosure
        label={t('workspace.filters.title')}
        summary={`${formatAnalyticsCalendarDate(filter.period.from, timeZone)} – ${formatAnalyticsCalendarDate(filter.period.to, timeZone)}`}
      >
        <div className="grid grid-cols-[repeat(3,minmax(150px,1fr))_repeat(4,minmax(140px,1fr))] items-start gap-3 max-[1280px]:grid-cols-3 max-[760px]:grid-cols-1">
          <AnalyticsPeriodPresetPicker
            {...(calendarSettings ? { calendarSettings } : {})}
            calendarSettingsFailed={calendarSettingsFailed}
            {...(onRetryCalendarSettings ? { onRetryCalendarSettings } : {})}
            filter={filter}
            t={t}
            timeZone={timeZone}
            {...(onFilterChange ? { onFilterChange } : {})}
          />
          <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('analytics.filter.from')}
            <input
              className="workbench-input min-h-10 px-3"
              type="date"
              value={formatAnalyticsCalendarDate(filter.period.from, timeZone)}
              onChange={(event) => {
                if (!event.target.value) return
                onFilterChange?.(applyAnalyticsFixedPeriod(filter, {
                  ...filter.period,
                  from: analyticsCalendarDateBoundaryToInstant(
                    event.target.value,
                    timeZone,
                    'start',
                  ),
                }))
              }}
            />
          </label>
          <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('analytics.filter.to')}
            <input
              className="workbench-input min-h-10 px-3"
              type="date"
              value={formatAnalyticsCalendarDate(filter.period.to, timeZone)}
              onChange={(event) => {
                if (!event.target.value) return
                onFilterChange?.(applyAnalyticsFixedPeriod(filter, {
                  ...filter.period,
                  to: analyticsCalendarDateBoundaryToInstant(
                    event.target.value,
                    timeZone,
                    'end',
                  ),
                }))
              }}
            />
          </label>
          <AnalyticsMultiSelectFilter
            allLabel={t('analytics.filter.allTeams')}
            label={t('analytics.filter.team')}
            noneLabel={t('analytics.filter.noTeams')}
            options={teamOptions}
            selectedValues={filter.teamIds}
            testId="analytics-team-filter"
            onChange={(teamIds) => onFilterChange?.({ ...filter, teamIds })}
          />
          <AnalyticsMultiSelectFilter
            allLabel={t('analytics.filter.allProjects')}
            label={t('analytics.filter.project')}
            noneLabel={t('analytics.filter.noProjects')}
            options={projectOptions}
            selectedValues={filter.projectIds}
            testId="analytics-project-filter"
            onChange={(projectIds) => onFilterChange?.({ ...filter, projectIds })}
          />
          {members.length > 0 ? (
            <AnalyticsMultiSelectFilter
              allLabel={t('analytics.filter.allAssignees')}
              label={t('analytics.filter.assignee')}
              noneLabel={t('analytics.filter.noAssignees')}
              options={memberOptions}
              selectedValues={filter.assigneeUserIds === undefined ? undefined : pickedAssigneeIds}
              testId="analytics-assignee-filter"
              onChange={(picked) => {
                // "All assignees" lifts the restriction, including the typed assignees.
                onFilterChange?.({
                  ...filter,
                  assigneeUserIds: picked === undefined
                    ? undefined
                    : [...new Set([...picked, ...otherAssigneeIds])],
                })
              }}
            />
          ) : null}
          <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
              {members.length > 0 ? t('analytics.filter.assigneeOther') : t('analytics.filter.assignee')}
              <input
                className="workbench-input min-h-10 px-3"
                placeholder={t('analytics.filter.assigneePlaceholder')}
                value={assigneeDraft.value}
                onBlur={assigneeDraft.flush}
                onChange={(event) => assigneeDraft.update(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    assigneeDraft.flush()
                  }
                }}
              />
            </label>
          <AnalyticsMultiSelectFilter
            allLabel={t('analytics.filter.allStatuses')}
            label={t('analytics.filter.status')}
            noneLabel={t('analytics.filter.noStatuses')}
            options={statusOptions}
            selectedValues={filter.statusCategories}
            testId="analytics-status-filter"
            onChange={(statusCategories) =>
              onFilterChange?.({ ...filter, statusCategories })}
          />
          <AnalyticsMultiSelectFilter
            allLabel={t('analytics.filter.allWorkItemTypes')}
            label={t('analytics.filter.workItemType')}
            noneLabel={t('analytics.filter.noWorkItemTypes')}
            options={workItemTypeOptions}
            selectedValues={filter.workItemTypeIds}
            testId="analytics-work-item-type-filter"
            onChange={(workItemTypeIds) =>
              onFilterChange?.({ ...filter, workItemTypeIds })}
          />
        </div>
        <details className="mt-3">
          <summary className="w-fit cursor-pointer text-xs font-semibold text-[var(--workbench-primary-text)]">
            {t('analytics.filter.advanced')}
          </summary>
          <div className="mt-3 grid grid-cols-[repeat(4,minmax(170px,1fr))_auto] items-end gap-3 max-[1180px]:grid-cols-2 max-[760px]:grid-cols-1">
            <div className="col-span-full">
              <AnalyticsCustomFieldFilters
                fields={customFields}
                filters={filter.customFields}
                t={t}
                onChange={(customFields) => onFilterChange?.({
                  ...filter,
                  customFields,
                })}
              />
            </div>
            <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
              {t('analytics.filter.baselineFrom')}
              <input
                className="workbench-input min-h-10 px-3"
                type="date"
                value={forecastBaseline
                  ? formatAnalyticsCalendarDate(forecastBaseline.from, timeZone)
                  : ''}
                onChange={(event) => {
                  if (!event.target.value) {
                    onForecastBaselineChange?.(undefined)
                    return
                  }
                  onForecastBaselineChange?.({
                    from: analyticsCalendarDateBoundaryToInstant(
                      event.target.value,
                      timeZone,
                      'start',
                    ),
                    to: forecastBaseline?.to ?? filter.period.to,
                  })
                }}
              />
            </label>
            <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
              {t('analytics.filter.baselineTo')}
              <input
                className="workbench-input min-h-10 px-3"
                type="date"
                value={forecastBaseline
                  ? formatAnalyticsCalendarDate(forecastBaseline.to, timeZone)
                  : ''}
                onChange={(event) => {
                  if (!event.target.value) {
                    onForecastBaselineChange?.(undefined)
                    return
                  }
                  onForecastBaselineChange?.({
                    from: forecastBaseline?.from ?? filter.period.from,
                    to: analyticsCalendarDateBoundaryToInstant(
                      event.target.value,
                      timeZone,
                      'end',
                    ),
                  })
                }}
              />
            </label>
            <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
              {t('analytics.filter.forecastWeighting')}
              <select
                className="workbench-input min-h-10 px-3"
                data-testid="analytics-forecast-weighting"
                value={forecastWeighting ?? 'count'}
                onChange={(event) => onForecastWeightingChange?.(event.target.value === 'effort' ? 'effort' : undefined)}
              >
                <option value="count">{t('analytics.weighting.count')}</option>
                <option value="effort">{t('analytics.weighting.effort')}</option>
              </select>
            </label>
            <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
              {t('analytics.filter.timeZone')}
              <input
                className="workbench-input min-h-10 px-3"
                value={timeZoneDraft.value}
                onBlur={timeZoneDraft.flush}
                onChange={(event) => timeZoneDraft.update(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    timeZoneDraft.flush()
                  }
                }}
              />
            </label>
            <label className="flex min-h-10 cursor-pointer items-center gap-3 rounded-lg border border-[var(--workbench-border)] bg-surface px-3 text-sm font-semibold text-[var(--workbench-text)]">
              <input
                checked={filter.includeArchived ?? false}
                className="h-4 w-4 accent-[var(--workbench-primary)]"
                type="checkbox"
                onChange={(event) => onFilterChange?.({
                  ...filter,
                  includeArchived: event.target.checked,
                })}
              />
              {t('analytics.filter.includeArchived')}
            </label>
          </div>
        </details>
      </ResponsiveDisclosure>
    </section>
  )
}

/** i18n keys of the period preset labels. */
const periodPresetLabelKeys: Readonly<Record<WorkspaceCalendarPeriodPreset, MessageKey>> = {
  'this-week': 'analytics.filter.period.thisWeek',
  'last-week': 'analytics.filter.period.lastWeek',
  'this-fiscal-quarter': 'analytics.filter.period.thisFiscalQuarter',
  'last-fiscal-quarter': 'analytics.filter.period.lastFiscalQuarter',
  'this-fiscal-year': 'analytics.filter.period.thisFiscalYear',
  'last-fiscal-year': 'analytics.filter.period.lastFiscalYear',
}

/**
 * Renders the period picker that sets the filter dates to a week, fiscal quarter, or fiscal year.
 *
 * It shows the preset matching the current dates, or "Custom" when none does, and stays disabled
 * until the Workspace calendar settings are loaded. A failed read is explained with a retry action.
 *
 * @param props - Picker props.
 * @param props.calendarSettings - Workspace fiscal year start and week start, once loaded.
 * @param props.calendarSettingsFailed - Whether the latest settings read failed.
 * @param props.onRetryCalendarSettings - Reads the settings again.
 * @param props.filter - Current Analytics filter.
 * @param props.onFilterChange - Receives the filter with the preset period applied.
 * @param props.t - Translator for labels.
 * @param props.timeZone - IANA time zone the report reads calendar dates in.
 * @returns The labelled select element.
 */
function AnalyticsPeriodPresetPicker({
  calendarSettings,
  calendarSettingsFailed,
  filter,
  onFilterChange,
  onRetryCalendarSettings,
  t,
  timeZone,
}: {
  calendarSettings?: AnalyticsPeriodCalendar
  calendarSettingsFailed: boolean
  onRetryCalendarSettings?: () => void
  filter: AnalyticsFilter
  onFilterChange?: (filter: AnalyticsFilter) => void
  t: ReturnType<typeof createTranslator>
  timeZone: string
}) {
  const selectedPreset = calendarSettings
    ? selectAnalyticsPeriodPreset(filter, new Date(), timeZone, calendarSettings)
    : filter.periodPreset
  return (
    <div className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
      <label className="grid gap-1.5">
        {t('analytics.filter.period')}
        <select
          className="workbench-input min-h-10 px-3"
          data-testid="analytics-period-preset"
          disabled={!calendarSettings || !onFilterChange}
          value={selectedPreset ?? 'custom'}
          onChange={(event) => {
            const preset = event.target.value
            if (preset === 'custom') {
              // Keep the dates shown but stop moving them with the calendar.
              onFilterChange?.(applyAnalyticsFixedPeriod(filter, filter.period))
              return
            }
            if (!calendarSettings || !isAnalyticsPeriodPreset(preset)) return
            onFilterChange?.(
              applyAnalyticsPeriodPreset(filter, preset, new Date(), timeZone, calendarSettings),
            )
          }}
        >
          <option value="custom">{t('analytics.filter.period.custom')}</option>
          {WORKSPACE_CALENDAR_PERIOD_PRESETS.map((preset) => (
            <option key={preset} value={preset}>{t(periodPresetLabelKeys[preset])}</option>
          ))}
        </select>
      </label>
      {!calendarSettings && calendarSettingsFailed ? (
        <span className="flex flex-wrap items-center gap-2 font-medium text-fg-red-800" role="alert">
          {t('analytics.filter.period.settingsError')}
          {onRetryCalendarSettings ? (
            <button className="underline underline-offset-2" type="button" onClick={onRetryCalendarSettings}>
              {t('analytics.action.retry')}
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  )
}

function AnalyticsMultiSelectFilter({
  allLabel,
  label,
  noneLabel,
  onChange,
  options,
  selectedValues,
  testId,
}: {
  allLabel: string
  label: string
  noneLabel: string
  onChange: (values: string[] | undefined) => void
  options: Array<{ label: string; value: string }>
  selectedValues?: string[]
  testId: string
}) {
  const selected = new Set(selectedValues ?? [])
  const hasExplicitEmptySelection = selectedValues !== undefined &&
    selectedValues.length === 0
  const selectionLabel = options
    .filter((option) => selected.has(option.value))
    .map((option) => option.label)
    .join(', ')

  return (
    <fieldset className="grid min-w-0 gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
      <legend>{label}</legend>
      <div
        className="workbench-input grid max-h-28 min-h-10 gap-1 overflow-y-auto p-2"
        data-testid={testId}
      >
        <button
          aria-pressed={selectedValues === undefined}
          className={`mb-1 min-h-7 rounded px-2 py-1 text-left text-xs font-semibold transition ${
            selectedValues === undefined
              ? 'bg-tone-e5f7f4 text-[var(--workbench-primary-text)]'
              : 'text-[var(--workbench-muted)] hover:bg-[var(--workbench-surface-muted)]'
          }`}
          data-testid={`${testId}-all`}
          type="button"
          onClick={() => onChange(undefined)}
        >
          {allLabel}
        </button>
        {options.map((option) => (
          <label
            className="flex min-w-0 cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm font-medium text-[var(--workbench-text)] hover:bg-[var(--workbench-surface-muted)]"
            key={option.value}
          >
            <input
              checked={selected.has(option.value)}
              className="h-4 w-4 shrink-0 accent-[var(--workbench-primary)]"
              type="checkbox"
              value={option.value}
              onChange={(event) => {
                onChange(updateAnalyticsMultiSelectValues(
                  selectedValues,
                  option.value,
                  event.target.checked,
                ))
              }}
            />
            <span className="truncate">{option.label}</span>
          </label>
        ))}
      </div>
      <span
        className="truncate text-[11px] font-medium text-[var(--workbench-muted-soft)]"
        title={hasExplicitEmptySelection
          ? noneLabel
          : selected.size === 0
            ? allLabel
            : selectionLabel}
      >
        {hasExplicitEmptySelection
          ? noneLabel
          : selected.size === 0
            ? allLabel
            : selectionLabel}
      </span>
    </fieldset>
  )
}

function AnalyticsCustomFieldFilters({
  fields,
  filters = [],
  onChange,
  t,
}: {
  /** Custom fields to pick from; field IDs are typed while this is empty. */
  fields: readonly AnalyticsCustomFieldOption[]
  filters?: AnalyticsCustomFieldFilter[]
  onChange: (filters: AnalyticsCustomFieldFilter[] | undefined) => void
  t: ReturnType<typeof createTranslator>
}) {
  const [newFieldId, setNewFieldId] = useState('')
  const [newOperator, setNewOperator] = useState<
    AnalyticsCustomFieldFilter['operator']
  >('equals')
  const [newValue, setNewValue] = useState('')
  const newOperatorNeedsValue = customFieldOperatorNeedsValue(newOperator)
  const parsedNewValue = newOperatorNeedsValue
    ? parseAnalyticsCustomFieldDraftValue(newValue, newOperator)
    : undefined
  const newValueIsValid = !newOperatorNeedsValue ||
    parsedNewValue !== undefined

  return (
    <section className="grid gap-2" data-testid="analytics-custom-field-filters">
      <h3 className="text-xs font-semibold text-[var(--workbench-muted)]">
        {t('analytics.filter.customField')}
      </h3>
      {filters.length > 0 ? (
        <div className="grid gap-2">
          {filters.map((customFilter, index) => (
            <AnalyticsCustomFieldFilterRow
              customFilter={customFilter}
              fields={fields}
              index={index}
              key={`${index}:${customFilter.fieldId}:${customFilter.operator}`}
              t={t}
              onChange={(nextFilter) => onChange(
                filters.map((candidate, candidateIndex) =>
                  candidateIndex === index ? nextFilter : candidate),
              )}
              onRemove={() => {
                const nextFilters = filters.filter(
                  (_, candidateIndex) => candidateIndex !== index,
                )
                onChange(nextFilters.length > 0 ? nextFilters : undefined)
              }}
            />
          ))}
        </div>
      ) : (
        <p className="rounded-md border border-dashed border-[var(--workbench-border)] px-3 py-2 text-xs font-medium text-[var(--workbench-muted-soft)]">
          {t('analytics.filter.customFieldEmpty')}
        </p>
      )}
      <form
        className="grid grid-cols-[minmax(140px,1fr)_minmax(170px,1fr)_minmax(140px,1fr)_auto] items-end gap-2 max-[900px]:grid-cols-2 max-[600px]:grid-cols-1"
        onSubmit={(event) => {
          event.preventDefault()
          const fieldId = newFieldId.trim()
          if (!fieldId || !newValueIsValid) return
          const nextFilter: AnalyticsCustomFieldFilter = {
            fieldId,
            operator: newOperator,
            ...(newOperatorNeedsValue ? { value: parsedNewValue } : {}),
          }
          onChange([...filters, nextFilter])
          setNewFieldId('')
          setNewOperator('equals')
          setNewValue('')
        }}
      >
        {fields.length > 0 ? (
          <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('analytics.filter.customFieldName')}
            <AnalyticsCustomFieldSelect
              className="workbench-input min-h-10 px-3"
              fields={fields}
              t={t}
              value={newFieldId}
              onSelect={setNewFieldId}
            />
          </label>
        ) : (
          <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('analytics.filter.customFieldId')}
            <input
              className="workbench-input min-h-10 px-3"
              placeholder={t('analytics.filter.customFieldIdPlaceholder')}
              value={newFieldId}
              onChange={(event) => setNewFieldId(event.target.value)}
            />
          </label>
        )}
        <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.filter.customFieldOperator')}
          <select
            className="workbench-input min-h-10 px-3"
            value={newOperator}
            onChange={(event) => setNewOperator(
              event.target.value as AnalyticsCustomFieldFilter['operator'],
            )}
          >
            {customFieldOperators.map((operator) => (
              <option key={operator} value={operator}>
                {t(`analytics.filter.operator.${operator}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.filter.customFieldValue')}
          <input
            className="workbench-input min-h-10 px-3 disabled:bg-[var(--workbench-surface-muted)]"
            disabled={!newOperatorNeedsValue}
            inputMode={analyticsCustomFieldOperatorUsesNumericValue(newOperator)
              ? 'decimal'
              : undefined}
            value={newOperatorNeedsValue ? newValue : ''}
            onChange={(event) => setNewValue(event.target.value)}
          />
        </label>
        <button
          className="workbench-button-secondary min-h-10 px-3 disabled:opacity-50"
          disabled={!newFieldId.trim() || !newValueIsValid}
          type="submit"
        >
          {t('analytics.filter.customFieldAdd')}
        </button>
      </form>
    </section>
  )
}

function AnalyticsCustomFieldFilterRow({
  customFilter,
  fields,
  index,
  onChange,
  onRemove,
  t,
}: {
  customFilter: AnalyticsCustomFieldFilter
  /** Custom fields to pick from; the field ID is typed while this is empty. */
  fields: readonly AnalyticsCustomFieldOption[]
  index: number
  onChange: (filter: AnalyticsCustomFieldFilter) => void
  onRemove: () => void
  t: ReturnType<typeof createTranslator>
}) {
  const fieldIdDraft = useDebouncedDraft(
    customFilter.fieldId,
    (value) => {
      const fieldId = value.trim()
      if (fieldId) onChange({ ...customFilter, fieldId })
    },
  )
  const valueDraft = useDebouncedDraft(
    formatCustomFieldFilterValue(customFilter.value),
    (value) => {
      const parsedValue = parseAnalyticsCustomFieldDraftValue(
        value,
        customFilter.operator,
        customFilter.value,
      )
      if (parsedValue !== undefined) {
        onChange({ ...customFilter, value: parsedValue })
      }
    },
  )
  const operatorNeedsValue = customFieldOperatorNeedsValue(
    customFilter.operator,
  )

  return (
    <div
      className="grid grid-cols-[minmax(140px,1fr)_minmax(170px,1fr)_minmax(140px,1fr)_auto] items-end gap-2 rounded-md border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] p-2 max-[900px]:grid-cols-2 max-[600px]:grid-cols-1"
      data-testid={`analytics-custom-field-filter-${index}`}
    >
      {fields.length > 0 ? (
        <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.filter.customFieldName')}
          <AnalyticsCustomFieldSelect
            className="workbench-input min-h-10 px-3"
            fields={fields}
            t={t}
            value={customFilter.fieldId}
            onSelect={(fieldId) => onChange({ ...customFilter, fieldId })}
          />
        </label>
      ) : (
        <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.filter.customFieldId')}
          <input
            className="workbench-input min-h-10 px-3"
            value={fieldIdDraft.value}
            onBlur={fieldIdDraft.flush}
            onChange={(event) => fieldIdDraft.update(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                fieldIdDraft.flush()
              }
            }}
          />
        </label>
      )}
      <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
        {t('analytics.filter.customFieldOperator')}
        <select
          className="workbench-input min-h-10 px-3"
          value={customFilter.operator}
          onChange={(event) => {
            const operator = event.target
              .value as AnalyticsCustomFieldFilter['operator']
            const parsedValue = parseAnalyticsCustomFieldDraftValue(
              formatCustomFieldFilterValue(customFilter.value),
              operator,
              customFilter.value,
            )
            onChange({
              fieldId: customFilter.fieldId,
              operator,
              ...(customFieldOperatorNeedsValue(operator)
                ? { value: parsedValue ?? customFilter.value ?? '' }
                : {}),
            })
          }}
        >
          {customFieldOperators.map((operator) => (
            <option key={operator} value={operator}>
              {t(`analytics.filter.operator.${operator}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
        {t('analytics.filter.customFieldValue')}
        <input
          aria-invalid={operatorNeedsValue &&
            parseAnalyticsCustomFieldDraftValue(
              valueDraft.value,
              customFilter.operator,
              customFilter.value,
            ) === undefined}
          className="workbench-input min-h-10 px-3 disabled:bg-[var(--workbench-surface-muted)]"
          disabled={!operatorNeedsValue}
          inputMode={analyticsCustomFieldOperatorUsesNumericValue(customFilter.operator)
            ? 'decimal'
            : undefined}
          value={operatorNeedsValue ? valueDraft.value : ''}
          onBlur={valueDraft.flush}
          onChange={(event) => valueDraft.update(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              valueDraft.flush()
            }
          }}
        />
      </label>
      <button
        aria-label={t('analytics.filter.customFieldRemove')}
        className="grid h-10 w-10 place-items-center rounded-md border border-red-200 bg-surface text-lg font-semibold text-fg-red-700"
        type="button"
        onClick={onRemove}
      >
        ×
      </button>
    </div>
  )
}

function AnalyticsBuilderPanel({
  customFields,
  description,
  name,
  onDescriptionChange,
  onNameChange,
  onSelectedProjectIdChange,
  onSelectedTeamIdChange,
  onVisibilityChange,
  onWidgetsChange,
  selectedProjectId,
  selectedTeamId,
  t,
  teams,
  visibility,
  widgets,
}: {
  /** Custom fields the custom field group picker offers. */
  customFields: readonly AnalyticsCustomFieldOption[]
  description: string
  name: string
  onDescriptionChange: (description: string) => void
  onNameChange: (name: string) => void
  /** Receives the Project a Project report is shared with. */
  onSelectedProjectIdChange: (projectId: string) => void
  onSelectedTeamIdChange: (teamId: string) => void
  onVisibilityChange: (visibility: AnalyticsReport['visibility']) => void
  onWidgetsChange?: (widgets: AnalyticsWidget[]) => void
  /** Project a Project report is shared with; empty until one is chosen. */
  selectedProjectId: string
  selectedTeamId: string
  t: ReturnType<typeof createTranslator>
  teams: ProjectDirectoryTeam[]
  visibility: AnalyticsReport['visibility']
  widgets: AnalyticsWidget[]
}) {
  const addWidget = (
    type: AnalyticsWidget['type'],
    visualization?: AnalyticsVisualization,
    chartMetric?: AnalyticsMetricKey,
  ) => {
    const metric: AnalyticsMetricKey = chartMetric ?? (type === 'metric'
      ? metricKeys[Math.min(widgets.filter((widget) => widget.type === 'metric').length, 3)]
      : type === 'table'
        ? 'overdue'
        : visualization === 'area'
          ? 'cumulative-flow'
          : visualization === 'burndown' || visualization === 'burnup'
            ? 'remaining-scope'
            : 'throughput')
    const nextWidget = {
      id: createAnalyticsClientId('widget'),
      metric,
      size: type === 'metric' ? 'small' : 'large',
      title: t(metricLabelKeys[metric]),
      type,
      visualization,
      ...(type === 'chart'
        ? { groupBy: { dimension: isAnalyticsFlowVisualization(visualization) ? 'day' as const : 'week' as const } }
        : {}),
    } as AnalyticsWidget

    onWidgetsChange?.([...widgets, nextWidget])
  }

  return (
    <aside className="workbench-panel sticky top-[92px] max-h-[calc(100svh-112px)] overflow-auto p-4 max-[980px]:static max-[980px]:max-h-none" data-testid="analytics-builder">
      <div>
        <p className="workbench-eyebrow">{t('analytics.builder.eyebrow')}</p>
        <h2 className="mt-2 text-base font-semibold text-[var(--workbench-text)]">
          {t('analytics.builder.title')}
        </h2>
        <p className="mt-1 text-sm font-medium text-[var(--workbench-muted)]">
          {t('analytics.builder.description')}
        </p>
      </div>

      <div className="mt-5 grid gap-3">
        <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.name')}
          <input className="workbench-input min-h-10 px-3" value={name} onChange={(event) => onNameChange(event.target.value)} />
        </label>
        <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.descriptionLabel')}
          <textarea className="workbench-input min-h-20 resize-y p-3" value={description} onChange={(event) => onDescriptionChange(event.target.value)} />
        </label>
        <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.visibility')}
          <select className="workbench-input min-h-10 px-3" value={visibility} onChange={(event) => onVisibilityChange(event.target.value as AnalyticsReport['visibility'])}>
            <option value="personal">{t('analytics.visibility.personal')}</option>
            <option value="team">{t('analytics.visibility.team')}</option>
            <option value="project">{t('analytics.visibility.project')}</option>
            <option value="shared">{t('analytics.visibility.shared')}</option>
          </select>
        </label>
        {visibility === 'team' || visibility === 'project' ? (
          <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('analytics.builder.team')}
            <select className="workbench-input min-h-10 px-3" value={selectedTeamId} onChange={(event) => onSelectedTeamIdChange(event.target.value)}>
              <option value="">{t('analytics.builder.selectTeam')}</option>
              {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
            </select>
          </label>
        ) : null}
        {visibility === 'project' ? (
          <label className="grid gap-1.5 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('analytics.builder.project')}
            <select className="workbench-input min-h-10 px-3" disabled={!selectedTeamId} value={selectedProjectId} onChange={(event) => onSelectedProjectIdChange(event.target.value)}>
              <option value="">{t('analytics.builder.selectProject')}</option>
              {teams.find((team) => team.id === selectedTeamId)?.projects.map((project) =>
                <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>
        ) : null}
      </div>

      <div className="mt-6 border-t border-[var(--workbench-border)] pt-4">
        <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--workbench-muted)]">
          {t('analytics.builder.addWidget')}
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('metric')}>
            {t('analytics.builder.type.metric')}
          </button>
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('chart', 'line')}>
            {t('analytics.builder.type.line')}
          </button>
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('chart', 'bar')}>
            {t('analytics.builder.type.bar')}
          </button>
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('chart', 'burndown')}>
            {t('analytics.builder.type.burndown')}
          </button>
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('chart', 'burnup')}>
            {t('analytics.builder.type.burnup')}
          </button>
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('chart', 'area')}>
            {t('analytics.builder.type.area')}
          </button>
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('chart', 'line', 'milestone-trend')}>
            {t('analytics.builder.type.milestoneTrend')}
          </button>
          <button className="workbench-button-secondary min-h-10 px-3" type="button" onClick={() => addWidget('table')}>
            {t('analytics.builder.type.table')}
          </button>
        </div>
      </div>

      <div className="mt-5 grid gap-3">
        {widgets.map((widget, index) => (
          <AnalyticsWidgetEditor
            customFields={customFields}
            index={index}
            key={widget.id}
            t={t}
            total={widgets.length}
            widget={widget}
            onChange={(nextWidget) => onWidgetsChange?.(
              widgets.map((candidate) => candidate.id === widget.id ? nextWidget : candidate),
            )}
            onMove={(direction) => onWidgetsChange?.(moveItem(widgets, index, index + direction))}
            onRemove={() => onWidgetsChange?.(
              widgets.filter((candidate) => candidate.id !== widget.id),
            )}
          />
        ))}
        {widgets.length === 0 ? (
          <p className="rounded-lg border border-dashed border-[var(--workbench-border-strong)] px-4 py-6 text-center text-sm font-medium text-[var(--workbench-muted)]">
            {t('analytics.builder.noWidgets')}
          </p>
        ) : null}
      </div>
    </aside>
  )
}

function AnalyticsWidgetEditor({
  customFields,
  index,
  onChange,
  onMove,
  onRemove,
  t,
  total,
  widget,
}: {
  /** Custom fields to pick from; the field ID is typed while this is empty. */
  customFields: readonly AnalyticsCustomFieldOption[]
  index: number
  onChange: (widget: AnalyticsWidget) => void
  onMove: (direction: -1 | 1) => void
  onRemove: () => void
  t: ReturnType<typeof createTranslator>
  total: number
  widget: AnalyticsWidget
}) {
  const size = readWidgetSize(widget)
  const group = widget.groupBy?.dimension ?? ''
  const customFieldId = widget.groupBy?.dimension === 'custom-field'
    ? widget.groupBy.customFieldId
    : ''
  const titleDraft = useDebouncedDraft(
    widget.title,
    (title) => onChange({ ...widget, title }),
  )
  const customFieldIdDraft = useDebouncedDraft(
    customFieldId,
    (value) => {
      const normalized = value.trim()
      if (!normalized) return
      onChange({
        ...widget,
        groupBy: {
          customFieldId: normalized,
          dimension: 'custom-field',
        },
      })
    },
  )
  const slaTargetDraft = useDebouncedDraft(
    String(widget.slaTargetHours ?? 24),
    (value) => {
      const slaTargetHours = Number(value)
      if (Number.isFinite(slaTargetHours) && slaTargetHours > 0) {
        onChange({ ...widget, slaTargetHours })
      }
    },
  )

  return (
    <section className="rounded-lg border border-[var(--workbench-border)] bg-[var(--workbench-surface-muted)] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="workbench-badge">{t(widgetTypeLabelKeys[widget.type])}</span>
        <span className="flex items-center gap-1">
          <button aria-label={t('analytics.builder.moveUp')} className="grid h-8 w-8 place-items-center rounded-md border border-[var(--workbench-border)] bg-surface disabled:opacity-35" disabled={index === 0} type="button" onClick={() => onMove(-1)}>↑</button>
          <button aria-label={t('analytics.builder.moveDown')} className="grid h-8 w-8 place-items-center rounded-md border border-[var(--workbench-border)] bg-surface disabled:opacity-35" disabled={index === total - 1} type="button" onClick={() => onMove(1)}>↓</button>
          <button aria-label={t('analytics.builder.remove')} className="grid h-8 w-8 place-items-center rounded-md border border-red-200 bg-surface text-fg-red-700" type="button" onClick={onRemove}>×</button>
        </span>
      </div>
      <label className="mt-3 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
        {t('analytics.builder.widgetTitle')}
        <input
          className="workbench-input min-h-9 px-2"
          value={titleDraft.value}
          onBlur={titleDraft.flush}
          onChange={(event) => titleDraft.update(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              titleDraft.flush()
            }
          }}
        />
      </label>
      <label className="mt-2 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
        {t('analytics.builder.metric')}
        <select
          className="workbench-input min-h-9 px-2"
          value={widget.metric}
          onChange={(event) => {
            const metric = event.target.value as AnalyticsMetricKey
            // Only throughput, velocity, and remaining scope accept effort weighting, so other metrics drop it.
            const weighted = isEffortWeightableMetric(metric) ? { ...widget, metric } : { ...withoutWidgetWeighting(widget), metric }
            // Only Work Item cost metrics take a mean or median.
            if (!isWorkItemCostMetric(metric)) delete weighted.aggregation
            // Only Agent usage metrics split by model.
            const next = weighted.groupBy?.dimension === 'model' && !isAgentUsageMetric(metric) ? { ...weighted, groupBy: undefined } : weighted
            // A Milestone trend groups by Milestone, so it keeps only a calendar bucket.
            onChange(metric === 'milestone-trend' && !isCalendarGroup(next.groupBy)
              ? { ...next, groupBy: next.type === 'chart' ? { dimension: 'week' } : undefined }
              : isEarnedValueMetric(metric)
                ? withEarnedValueGroupBy(next)
                : metric !== 'status-time' && next.groupBy?.dimension === 'phase'
                  // Only time in status groups by work phase.
                  ? { ...next, groupBy: undefined }
                  : next)
          }}
        >
          {metricKeys.map((metric) => <option key={metric} value={metric}>{t(metricLabelKeys[metric])}</option>)}
        </select>
      </label>
      <div className="mt-2 grid grid-cols-2 gap-2">
        <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.group')}
          <select
            className="workbench-input min-h-9 px-2"
            value={group}
            onChange={(event) => onChange({
              ...widget,
              groupBy: event.target.value
                ? event.target.value === 'custom-field'
                  ? {
                      customFieldId,
                      dimension: 'custom-field',
                    }
                  : {
                      dimension: event.target.value,
                    } as AnalyticsWidget['groupBy']
                : undefined,
            })}
          >
            {isEarnedValueMetric(widget.metric) && widget.type === 'chart'
              ? null
              : <option value="">{t('analytics.builder.groupNone')}</option>}
            {(widget.metric === 'milestone-trend' ? calendarGroupDimensions : isEarnedValueMetric(widget.metric) ? earnedValueGroupDimensions : [
              ...calendarGroupDimensions,
              'team',
              'project',
              'assignee',
              'status',
              'work-item-type',
              'priority',
              'cycle',
              'milestone',
              ...(widget.metric === 'status-time' ? ['phase'] : []),
              ...(isAgentUsageMetric(widget.metric) ? ['model'] : []),
              'custom-field',
            ]).map((dimension) => (
              <option key={dimension} value={dimension}>
                {t(dimension === 'custom-field'
                  ? 'analytics.group.customField'
                  : `analytics.group.${dimension}` as MessageKey)}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.size')}
          <select className="workbench-input min-h-9 px-2" value={size} onChange={(event) => onChange({ ...widget, size: event.target.value } as AnalyticsWidget)}>
            <option value="small">{t('analytics.size.small')}</option>
            <option value="medium">{t('analytics.size.medium')}</option>
            <option value="large">{t('analytics.size.large')}</option>
          </select>
        </label>
      </div>
      {group === 'custom-field' && customFields.length > 0 ? (
        <label className="mt-2 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.customField')}
          <AnalyticsCustomFieldSelect
            className="workbench-input min-h-9 px-2"
            fields={customFields}
            required
            t={t}
            value={customFieldId}
            onSelect={(fieldId) => onChange({
              ...widget,
              groupBy: { customFieldId: fieldId, dimension: 'custom-field' },
            })}
          />
        </label>
      ) : group === 'custom-field' ? (
        <label className="mt-2 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.customFieldId')}
          <input
            className="workbench-input min-h-9 px-2"
            placeholder={t('analytics.builder.customFieldIdPlaceholder')}
            required
            value={customFieldIdDraft.value}
            onBlur={customFieldIdDraft.flush}
            onChange={(event) => customFieldIdDraft.update(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                customFieldIdDraft.flush()
              }
            }}
          />
        </label>
      ) : null}
      {isEffortWeightableMetric(widget.metric) ? (
        <label className="mt-2 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.weighting')}
          <select
            className="workbench-input min-h-9 px-2"
            value={widget.weighting ?? 'count'}
            onChange={(event) => onChange(event.target.value === 'effort'
              ? { ...widget, weighting: 'effort' }
              : withoutWidgetWeighting(widget))}
          >
            <option value="count">{t('analytics.weighting.count')}</option>
            <option value="effort">{t('analytics.weighting.effort')}</option>
          </select>
        </label>
      ) : null}
      {isWorkItemCostMetric(widget.metric) ? (
        <label className="mt-2 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.aggregation')}
          <select
            className="workbench-input min-h-9 px-2"
            data-testid="analytics-widget-aggregation"
            value={widget.aggregation ?? 'mean'}
            onChange={(event) => onChange(setWorkItemCostAggregation(
              widget,
              event.target.value === 'median' ? 'median' : 'mean',
              t,
            ))}
          >
            <option value="mean">{t('analytics.aggregation.mean')}</option>
            <option value="median">{t('analytics.aggregation.median')}</option>
          </select>
        </label>
      ) : null}
      {widget.metric === 'sla' ? (
        <label className="mt-2 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
          {t('analytics.builder.slaTarget')}
          <input
            className="workbench-input min-h-9 px-2"
            min="1"
            type="number"
            value={slaTargetDraft.value}
            onBlur={slaTargetDraft.flush}
            onChange={(event) => slaTargetDraft.update(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                slaTargetDraft.flush()
              }
            }}
          />
        </label>
      ) : null}
    </section>
  )
}

function AnalyticsMetricCard({
  locale,
  onOpenEvidence,
  result,
  snapshot,
  t,
  widget,
}: {
  locale: Locale
  onOpenEvidence?: (input: AnalyticsEvidenceInput) => void
  result: AnalyticsWidgetResult
  snapshot: AnalyticsSnapshot
  t: ReturnType<typeof createTranslator>
  widget?: AnalyticsWidget
}) {
  return (
    <section className="workbench-panel min-w-0 p-4" data-testid={`analytics-widget-${result.widgetId}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold text-[var(--workbench-muted)]" title={widget?.title ?? result.definition.label}>
            {widget?.title ?? result.definition.label}
          </p>
          <p className="mt-2 text-3xl font-semibold leading-none tabular-nums text-[var(--workbench-text)]">
            {formatMetricValue(result.value, result.definition.unit, locale, t, result.currency)}
          </p>
        </div>
        <span className="workbench-badge">{result.sampleSize}</span>
      </div>
      <p className="mt-3 line-clamp-2 text-xs font-medium leading-5 text-[var(--workbench-muted)]">
        {t(metricDescriptionKeys[result.metric])}
      </p>
      {result.warnings.length > 0 ? (
        <p className="mt-3 text-xs font-semibold text-fg-amber-700">
          {result.warnings.map((warning) => formatAnalyticsWarning(warning, t)).join(' ')}
        </p>
      ) : null}
      <button
        className="mt-4 text-xs font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline disabled:text-[var(--workbench-muted-soft)]"
        disabled={!onOpenEvidence}
        type="button"
        onClick={() => onOpenEvidence?.(createEvidenceInput(result, snapshot, widget))}
      >
        {t('analytics.drillDown')}
      </button>
    </section>
  )
}

function AnalyticsResultWidget({
  groupLabelLookup,
  locale,
  onOpenEvidence,
  periodEnd,
  result,
  snapshot,
  t,
  widget,
}: {
  /** Resolves group labels to names in the current locale. */
  groupLabelLookup: AnalyticsGroupLabelLookup
  locale: Locale
  onOpenEvidence?: (input: AnalyticsEvidenceInput) => void
  /** Requested period end (before the API clips it to `asOf`), where a burndown ideal reaches zero. */
  periodEnd?: string
  result: AnalyticsWidgetResult
  snapshot: AnalyticsSnapshot
  t: ReturnType<typeof createTranslator>
  widget?: AnalyticsWidget
}) {
  const widgetType = widget?.type ?? (result.rows.length > 0 ? 'table' : 'chart')
  const size = readWidgetSize(widget)
  const columnClassName = size === 'small'
    ? 'col-span-4 max-[1000px]:col-span-6 max-[680px]:col-span-12'
    : size === 'medium'
      ? 'col-span-6 max-[900px]:col-span-12'
      : 'col-span-8 max-[1100px]:col-span-12'
  const points = normalizeWidgetPoints(
    result,
    snapshot.timeZone,
    widget?.groupBy,
    groupLabelLookup,
  )

  return (
    <section className={`workbench-panel min-w-0 overflow-hidden ${columnClassName}`} data-testid={`analytics-widget-${result.widgetId}`}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3 border-b border-[var(--workbench-border)] px-5 py-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-[var(--workbench-text)]">
            {widget?.title ?? result.definition.label}
          </h2>
          <p className="mt-1 text-xs font-medium text-[var(--workbench-muted)]">
            {t(metricDescriptionKeys[result.metric])}
          </p>
        </div>
        <button
          className="text-xs font-semibold text-[var(--workbench-primary-text)] underline-offset-2 hover:underline disabled:text-[var(--workbench-muted-soft)]"
          disabled={!onOpenEvidence}
          type="button"
          onClick={() => onOpenEvidence?.(createEvidenceInput(result, snapshot, widget))}
        >
          {t('analytics.drillDown')}
        </button>
      </div>
      <div className="p-5">
        {result.warnings.length > 0 ? (
          <p className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-fg-amber-800">
            {result.warnings
              .map((warning) => formatAnalyticsWarning(warning, t))
              .join(' ')}
          </p>
        ) : null}
        {widgetType === 'table' ? (
          <AnalyticsTable
            groupBy={widget?.groupBy}
            groupLabelLookup={groupLabelLookup}
            locale={locale}
            result={result}
            t={t}
          />
        ) : result.metric === 'milestone-trend' && result.series.length > 0 ? (
          <AnalyticsMilestoneTrendChart
            groups={result.groups}
            label={widget?.title ?? result.definition.label}
            series={result.series}
            t={t}
            timeZone={snapshot.timeZone}
          />
        ) : isAnalyticsFlowVisualization(widget?.visualization) && result.series.length > 0 &&
          isFlowVisualizationCompatible(widget.visualization, result.metric) ? (
          <AnalyticsFlowChart
            granularity={readFlowGranularity(widget)}
            label={widget?.title ?? result.definition.label}
            locale={locale}
            {...(periodEnd === undefined
              ? {}
              : { plannedEndDate: formatAnalyticsCalendarDate(periodEnd, snapshot.timeZone) })}
            series={result.series}
            t={t}
            timeZone={snapshot.timeZone}
            visualization={widget.visualization}
          />
        ) : points.length > 0 ? (
          <AccessibleChart
            {...(result.currency === undefined ? {} : { currency: result.currency })}
            label={widget?.title ?? result.definition.label}
            locale={locale}
            points={points}
            t={t}
            unit={result.definition.unit}
            visualization={readWidgetVisualization(widget)}
          />
        ) : (
          <p className="py-12 text-center text-sm font-medium text-[var(--workbench-muted)]">
            {t('analytics.widget.empty')}
          </p>
        )}
      </div>
    </section>
  )
}

function AccessibleChart({
  currency,
  label,
  locale,
  points,
  t,
  unit,
  visualization,
}: {
  currency?: string
  label: string
  locale: Locale
  points: ReturnType<typeof normalizeWidgetPoints>
  t: ReturnType<typeof createTranslator>
  unit: AnalyticsWidgetResult['definition']['unit']
  visualization: 'bar' | 'line'
}) {
  const values = points.flatMap((point) =>
    isDrawableChartValue(point.value) ? [point.value] : [])
  const maximum = Math.max(...values, 1)
  const width = 640
  const height = 220
  const padding = 28
  const chartWidth = width - padding * 2
  const chartHeight = height - padding * 2
  const barSlotWidth = chartWidth / Math.max(points.length, 1)
  const coordinates = points.map((point, index) => ({
    ...point,
    index,
    x: visualization === 'bar'
      ? padding + barSlotWidth * (index + 0.5)
      : padding + (points.length === 1
          ? chartWidth / 2
          : index * chartWidth / (points.length - 1)),
    y: isDrawableChartValue(point.value)
      ? padding + chartHeight - (point.value / maximum) * chartHeight
      : undefined,
  }))
  const linePaths: string[] = []
  let currentLinePath = ''
  for (const point of coordinates) {
    if (point.y === undefined) {
      if (currentLinePath) linePaths.push(currentLinePath)
      currentLinePath = ''
      continue
    }
    currentLinePath += `${currentLinePath ? ' L' : 'M'} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`
  }
  if (currentLinePath) linePaths.push(currentLinePath)

  return (
    <div>
      <div aria-label={label} role="img">
        <svg className="h-auto w-full overflow-visible" viewBox={`0 0 ${width} ${height}`}>
          <title>{label}</title>
          {[0, 0.5, 1].map((ratio) => (
            <line
              key={ratio}
              strokeDasharray="4 5"
              style={{ stroke: analyticsChartColors.grid }}
              x1={padding}
              x2={width - padding}
              y1={padding + chartHeight * ratio}
              y2={padding + chartHeight * ratio}
            />
          ))}
          {visualization === 'bar'
            ? coordinates.map((point, index) => {
                const barWidth = Math.max(6, Math.min(72, barSlotWidth * 0.58))
                if (point.y === undefined) {
                  const markerRadius = Math.min(7, barWidth / 3)
                  const markerY = padding + chartHeight - 5
                  return (
                    <g
                      aria-hidden="true"
                      data-testid={`analytics-bar-missing-${index}`}
                      key={`${point.label}-${index}`}
                      strokeLinecap="round"
                      strokeWidth="2"
                      style={{ stroke: analyticsChartColors.missing }}
                    >
                      <line
                        x1={point.x - markerRadius}
                        x2={point.x + markerRadius}
                        y1={markerY - markerRadius}
                        y2={markerY + markerRadius}
                      />
                      <line
                        x1={point.x - markerRadius}
                        x2={point.x + markerRadius}
                        y1={markerY + markerRadius}
                        y2={markerY - markerRadius}
                      />
                    </g>
                  )
                }
                const barHeight = Math.max(2, padding + chartHeight - point.y)
                return (
                  <rect
                    data-testid={`analytics-bar-${index}`}
                    height={barHeight}
                    key={`${point.label}-${index}`}
                    rx="4"
                    style={{ fill: analyticsChartColors.series }}
                    width={barWidth}
                    x={point.x - barWidth / 2}
                    y={padding + chartHeight - barHeight}
                  />
                )
              })
            : (
              <>
                {linePaths.map((path, index) => (
                  <path
                    d={path}
                    data-testid={`analytics-line-segment-${index}`}
                    fill="none"
                    key={path}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="4"
                    style={{ stroke: analyticsChartColors.series }}
                  />
                ))}
                {coordinates.map((point) => point.y === undefined ? null : (
                  <circle
                    cx={point.x}
                    cy={point.y}
                    data-testid={`analytics-line-point-${point.index}`}
                    key={`${point.label}-${point.index}`}
                    r="5"
                    strokeWidth="3"
                    style={{ fill: analyticsChartColors.pointFill, stroke: analyticsChartColors.series }}
                  />
                ))}
              </>
            )}
        </svg>
      </div>
      <div className="mt-2 flex items-center justify-between gap-3 text-xs font-semibold text-[var(--workbench-muted)]">
        <span>{points[0]?.label}</span>
        <span>{points.at(-1)?.label}</span>
      </div>
      <details className="mt-4">
        <summary className="cursor-pointer text-xs font-semibold text-[var(--workbench-primary-text)]">
          {t('analytics.chart.tableFallback')}
        </summary>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[360px] border-collapse text-left text-sm">
            <thead>
              <tr className="workbench-table-head">
                <th className="px-3 py-2" scope="col">{t('analytics.chart.bucket')}</th>
                <th className="px-3 py-2 text-right" scope="col">{t('analytics.chart.value')}</th>
                <th className="px-3 py-2 text-right" scope="col">{t('analytics.chart.samples')}</th>
              </tr>
            </thead>
            <tbody>
              {points.map((point) => (
                <tr className="border-b border-[var(--workbench-border)]" key={point.key}>
                  <td className="px-3 py-2">{point.label}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {formatMetricValue(point.value, unit, locale, t, currency)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{point.sampleSize}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}

/**
 * Returns the calendar bucket size of a flow chart widget.
 *
 * @param widget - Widget definition.
 * @returns `week` or `month` when the widget is grouped so, otherwise `day`.
 */
function readFlowGranularity(widget: AnalyticsWidget) {
  const dimension = widget.groupBy?.dimension
  return dimension === 'week' || dimension === 'month' ? dimension : 'day'
}

/**
 * Returns whether a flow visualization can draw a metric's series.
 *
 * Cumulative flow needs status-category segments and burnup needs scope / completed segments, so
 * other metrics fall back to the line chart.
 *
 * @param visualization - Flow visualization of the widget.
 * @param metric - Metric of the widget result.
 * @returns Whether the flow chart can draw the result.
 */
function isFlowVisualizationCompatible(
  visualization: AnalyticsFlowVisualization,
  metric: AnalyticsMetricKey,
) {
  if (visualization === 'area') return metric === 'cumulative-flow'
  if (visualization === 'burnup') return metric === 'remaining-scope'
  return true
}

function isDrawableChartValue(value: number | null): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function AnalyticsTable({
  groupBy,
  groupLabelLookup,
  locale,
  result,
  t,
}: {
  /** Dimension the widget groups by. */
  groupBy: AnalyticsGroupBy | undefined
  /** Resolves Team, Project, and Work Item Type names. */
  groupLabelLookup: AnalyticsGroupLabelLookup
  /** Display locale, for money values. */
  locale: Locale
  result: AnalyticsWidgetResult
  t: ReturnType<typeof createTranslator>
}) {
  // Earned value rows carry eight figures per Project; other tables carry at most six.
  const columns = [...new Set(result.rows.flatMap((row) => Object.keys(row.values)))].slice(0, 8)

  if (result.rows.length === 0) {
    return (
      <p className="py-12 text-center text-sm font-medium text-[var(--workbench-muted)]">
        {t('analytics.widget.empty')}
      </p>
    )
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[620px] border-collapse text-left text-sm">
        <thead>
          <tr className="workbench-table-head">
            <th className="px-3 py-2" scope="col">{t('analytics.table.item')}</th>
            {columns.map((column) => (
              <th className="px-3 py-2" key={column} scope="col">
                {tableColumnLabelKeys[column]
                  ? t(tableColumnLabelKeys[column])
                  : column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row) => (
            <tr className="border-b border-[var(--workbench-border)]" key={row.id}>
              <th className="px-3 py-3 font-semibold" scope="row">
                {groupBy?.dimension === 'work-item-type'
                  ? groupLabelLookup.workItemType?.(row.label) ?? row.label
                  : row.label}
              </th>
              {columns.map((column) => (
                <td className="px-3 py-3 tabular-nums text-[var(--workbench-muted)]" key={column}>
                  {formatTableCell(column, resolveTableValueName(column, row.values, groupLabelLookup), result, locale, t)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function AnalyticsForecastCard({
  locale,
  snapshot,
  t,
}: {
  locale: Locale
  snapshot: AnalyticsSnapshot
  t: ReturnType<typeof createTranslator>
}) {
  const forecast = snapshot.forecast
  const confidence = Math.round(Math.max(0, Math.min(1, forecast.confidence)) * 100)
  const riskClasses = {
    unknown: 'workbench-badge',
    low: 'workbench-badge-success',
    medium: 'workbench-badge-warning',
    high: 'workbench-badge-danger',
  } as const

  return (
    <section className="workbench-panel col-span-4 overflow-hidden max-[1100px]:col-span-12" data-testid="analytics-forecast">
      <div className="border-b border-[var(--workbench-border)] px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[var(--workbench-text)]">{t('analytics.forecast.title')}</h2>
            <p className="mt-1 text-xs font-medium text-[var(--workbench-muted)]">{t('analytics.forecast.description')}</p>
          </div>
          <span className={riskClasses[forecast.risk]}>
            {t(`analytics.forecast.risk.${forecast.risk}`)}
          </span>
        </div>
      </div>
      <div className="grid gap-4 p-5">
        <div>
          <div className="flex items-center justify-between gap-3 text-xs font-semibold text-[var(--workbench-muted)]">
            <span>{t('analytics.forecast.confidence')}</span>
            <span className="tabular-nums">{confidence}%</span>
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-[var(--workbench-surface-muted)]">
            <div className="h-full rounded-full bg-[var(--workbench-primary)]" style={{ width: `${confidence}%` }} />
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-3">
          <ForecastValue label={t('analytics.forecast.p50')} value={formatForecastDate(forecast.p50, locale, snapshot.timeZone, t)} />
          <ForecastValue label={t('analytics.forecast.p85')} value={formatForecastDate(forecast.p85, locale, snapshot.timeZone, t)} />
          <ForecastValue label={t('analytics.forecast.p95')} value={formatForecastDate(forecast.p95, locale, snapshot.timeZone, t)} />
          {forecast.weighting === 'effort' ? (
            <ForecastValue
              label={t('analytics.forecast.remainingEffort')}
              value={t('analytics.value.hours').replace('{value}', String(forecast.remainingEffortHours ?? 0))}
            />
          ) : (
            <ForecastValue label={t('analytics.forecast.remaining')} value={String(forecast.remainingWorkItems)} />
          )}
        </dl>
        {forecast.weighting === 'effort' && forecast.unestimatedRemainingWorkItems !== undefined ? (
          <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]">
            {t('analytics.forecast.unestimatedRemaining')
              .replace('{count}', String(forecast.unestimatedRemainingWorkItems))}
          </p>
        ) : null}
        <p className="text-xs font-medium leading-5 text-[var(--workbench-muted)]">
          {t(forecast.weighting === 'effort' ? 'analytics.forecast.sampleEffort' : 'analytics.forecast.sample')
            .replace('{count}', String(forecast.sampleSize))
            .replace('{rate}', forecast.dailyThroughput.toFixed(2))}
        </p>
        {forecast.baseline ? (
          <p className="rounded-md bg-[var(--workbench-surface-muted)] px-3 py-2 text-xs font-semibold text-[var(--workbench-muted)]">
            {t('analytics.forecast.baseline')
              .replace('{from}', formatDateTime(forecast.baseline.from, locale, snapshot.timeZone))
              .replace('{to}', formatDateTime(forecast.baseline.to, locale, snapshot.timeZone))}
          </p>
        ) : null}
      </div>
    </section>
  )
}

function ForecastValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-[var(--workbench-border)] p-3">
      <dt className="text-xs font-semibold text-[var(--workbench-muted)]">{label}</dt>
      <dd className="mt-1 text-sm font-semibold tabular-nums text-[var(--workbench-text)]">{value}</dd>
    </div>
  )
}

function AnalyticsEvidenceDrawer({
  evidence,
  isLoading,
  locale,
  metric,
  onClose,
  onLoadMore,
  onOpenWorkItem,
  t,
  timeZone,
}: {
  evidence?: AnalyticsEvidenceResponse
  isLoading: boolean
  locale: Locale
  metric?: AnalyticsMetricKey
  onClose?: () => void
  onLoadMore?: () => void
  onOpenWorkItem?: (item: AnalyticsEvidenceItem) => void
  t: ReturnType<typeof createTranslator>
  timeZone: string
}) {
  const dialogRef = useModalFocus<HTMLElement>(() => onClose?.())

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/30" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose?.()
    }}>
      <aside ref={dialogRef} aria-label={t('analytics.evidence.title')} aria-modal="true" className="ml-auto flex h-full w-full max-w-[560px] flex-col border-l border-[var(--workbench-border)] bg-surface shadow-2xl" role="dialog" tabIndex={-1}>
        <header className="flex items-start justify-between gap-4 border-b border-[var(--workbench-border)] px-5 py-4">
          <div>
            <p className="workbench-eyebrow">{t('analytics.evidence.eyebrow')}</p>
            <h2 className="mt-2 text-lg font-semibold text-[var(--workbench-text)]">
              {metric ? t(metricLabelKeys[metric]) : t('analytics.evidence.title')}
            </h2>
            <p className="mt-1 text-sm font-medium text-[var(--workbench-muted)]">
              {t('analytics.evidence.description')}
            </p>
          </div>
          <button aria-label={t('analytics.evidence.close')} className="grid h-10 w-10 place-items-center rounded-md border border-[var(--workbench-border)] text-xl" type="button" onClick={onClose}>×</button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto">
          {isLoading && !evidence ? (
            <p className="p-5 text-sm font-semibold text-[var(--workbench-muted)]">{t('analytics.evidence.loading')}</p>
          ) : evidence?.items.length ? (
            <div className="divide-y divide-[var(--workbench-border)]">
              {evidence.items.map((item) => (
                <button
                  className="grid w-full gap-2 px-5 py-4 text-left transition hover:bg-[var(--workbench-surface-muted)] disabled:hover:bg-surface"
                  disabled={!onOpenWorkItem}
                  key={item.id}
                  type="button"
                  onClick={() => onOpenWorkItem?.(item)}
                >
                  <span className="font-semibold text-[var(--workbench-text)]">{item.title}</span>
                  <span className="flex flex-wrap items-center gap-2 text-xs font-medium text-[var(--workbench-muted)]">
                    <span>{item.teamId}</span>
                    {item.projectId ? <span>· {item.projectId}</span> : null}
                    <span>· {formatDateTime(item.occurredAt, locale, timeZone)}</span>
                  </span>
                  <span className="flex flex-wrap gap-2">
                    <span className="workbench-badge">{item.workItemId}</span>
                    {item.eventId ? <span className="workbench-badge-primary">{item.eventId}</span> : null}
                    {item.value !== undefined ? <span className="workbench-badge">{item.value}</span> : null}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <p className="p-8 text-center text-sm font-semibold text-[var(--workbench-muted)]">{t('analytics.evidence.empty')}</p>
          )}
        </div>
        {evidence?.nextCursor ? (
          <div className="border-t border-[var(--workbench-border)] p-4">
            <button className="workbench-button-secondary min-h-10 w-full px-4 disabled:opacity-50" disabled={isLoading || !onLoadMore} type="button" onClick={onLoadMore}>
              {isLoading ? t('analytics.evidence.loading') : t('analytics.evidence.loadMore')}
            </button>
          </div>
        ) : null}
      </aside>
    </div>
  )
}

function AnalyticsScheduleDialog({
  defaultDayOfWeek,
  initialSchedule,
  isProjectReport,
  isTeamVisibilityValid,
  members,
  onClose,
  onSave,
  reportName,
  t,
  timeZone,
}: {
  /** Weekday a new weekly delivery is sent on, as `Date#getDay()` numbers it. */
  defaultDayOfWeek: number
  initialSchedule?: AnalyticsSchedule
  /** Whether the report is shared with a Project, which needs both a Team and a Project. */
  isProjectReport: boolean
  isTeamVisibilityValid: boolean
  /** Members the recipient picker offers; recipients are typed while this is empty. */
  members: readonly AnalyticsMemberOption[]
  onClose: () => void
  onSave: (schedule: AnalyticsSchedule | null) => Promise<void> | void
  reportName: string
  t: ReturnType<typeof createTranslator>
  timeZone: string
}) {
  const [isSaving, setIsSaving] = useState(false)
  // The recipient control is fixed while the dialog is open, so a member list that loads late
  // never replaces recipients already being edited; reopening the dialog shows the picker.
  const [recipientMembers] = useState(members)
  const visibilityRequiredKey = isProjectReport
    ? 'analytics.schedule.projectRequired'
    : 'analytics.schedule.teamRequired'
  const [frequency, setFrequency] = useState(
    initialSchedule?.frequency ?? 'weekly',
  )
  const [validationMessage, setValidationMessage] = useState<string | undefined>(
    isTeamVisibilityValid ? undefined : t(visibilityRequiredKey),
  )
  const dialogRef = useModalFocus<HTMLElement>(onClose)

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-950/45 px-4 py-6" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section ref={dialogRef} aria-label={t('analytics.schedule.title')} aria-modal="true" className="workbench-panel w-full max-w-[560px] overflow-hidden" role="dialog" tabIndex={-1}>
        <div className="flex items-start justify-between gap-4 border-b border-[var(--workbench-border)] px-5 py-4">
          <div>
            <h2 className="text-lg font-semibold text-[var(--workbench-text)]">{t('analytics.schedule.title')}</h2>
            <p className="mt-1 text-sm font-medium text-[var(--workbench-muted)]">
              {t('analytics.schedule.description').replace('{name}', reportName)}
            </p>
          </div>
          <button aria-label={t('analytics.schedule.close')} className="grid h-9 w-9 place-items-center rounded-md border border-[var(--workbench-border)]" type="button" onClick={onClose}>×</button>
        </div>
        <form
          className="grid gap-4 p-5"
          key={`${reportName}:${initialSchedule?.nextRunAt ?? 'new'}`}
          onSubmit={async (event) => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            const frequency = readScheduleFrequency(data.get('frequency'))
            const dayOfWeek = Number(data.get('dayOfWeek'))
            const dayOfMonth = Number(data.get('dayOfMonth'))
            const recipientMemberKeys = readScheduleRecipients(data)
            if (!isTeamVisibilityValid) {
              setValidationMessage(t(visibilityRequiredKey))
              return
            }
            if (recipientMemberKeys.length === 0) {
              setValidationMessage(t('analytics.schedule.recipientsRequired'))
              return
            }
            setValidationMessage(undefined)
            const schedule = {
              dayOfMonth: frequency === 'monthly' && dayOfMonth ? dayOfMonth : undefined,
              dayOfWeek: frequency === 'weekly' && Number.isFinite(dayOfWeek) ? dayOfWeek : undefined,
              enabled: true,
              format: data.get('format') === 'pdf' ? 'pdf' : 'csv',
              frequency,
              localTime: String(data.get('localTime') || '09:00'),
              recipientMemberKeys,
              timeZone: String(data.get('timeZone') || timeZone),
            } satisfies AnalyticsSchedule
            setIsSaving(true)
            try {
              await onSave(schedule)
            } finally {
              setIsSaving(false)
            }
          }}
        >
          <div className="grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
            <label className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
              {t('analytics.schedule.frequency')}
              <select
                className="workbench-input min-h-10 px-3"
                data-modal-initial-focus
                name="frequency"
                value={frequency}
                onChange={(event) =>
                  setFrequency(readScheduleFrequency(event.target.value))}
              >
                <option value="daily">{t('analytics.schedule.daily')}</option>
                <option value="weekly">{t('analytics.schedule.weekly')}</option>
                <option value="monthly">{t('analytics.schedule.monthly')}</option>
              </select>
            </label>
            <label className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
              {t('analytics.schedule.time')}
              <input className="workbench-input min-h-10 px-3" defaultValue={initialSchedule?.localTime ?? '09:00'} name="localTime" type="time" />
            </label>
            {frequency === 'weekly' ? (
              <label className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
                {t('analytics.schedule.dayOfWeek')}
                <select className="workbench-input min-h-10 px-3" defaultValue={initialSchedule?.dayOfWeek ?? defaultDayOfWeek} name="dayOfWeek">
                  {listAnalyticsScheduleWeekdays(defaultDayOfWeek).map(({ dayOfWeek, key }) => (
                    <option key={key} value={dayOfWeek}>{t(key)}</option>
                  ))}
                </select>
              </label>
            ) : null}
            {frequency === 'monthly' ? (
              <label className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
                {t('analytics.schedule.dayOfMonth')}
                <input className="workbench-input min-h-10 px-3" defaultValue={initialSchedule?.dayOfMonth ?? 1} max="31" min="1" name="dayOfMonth" type="number" />
              </label>
            ) : null}
            <label className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
              {t('analytics.schedule.timeZone')}
              <input className="workbench-input min-h-10 px-3" defaultValue={initialSchedule?.timeZone ?? timeZone} name="timeZone" />
            </label>
            <label className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
              {t('analytics.schedule.format')}
              <select className="workbench-input min-h-10 px-3" defaultValue={initialSchedule?.format ?? 'pdf'} name="format">
                <option value="pdf">PDF</option>
                <option value="csv">CSV</option>
              </select>
            </label>
          </div>
          {recipientMembers.length > 0 ? (
            <AnalyticsRecipientPicker
              initialRecipients={initialSchedule?.recipientMemberKeys ?? []}
              members={recipientMembers}
              t={t}
            />
          ) : (
            <label className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]">
              {t('analytics.schedule.recipients')}
              <textarea className="workbench-input min-h-20 p-3" defaultValue={initialSchedule?.recipientMemberKeys.join(', ') ?? ''} name="recipientsOther" placeholder={t('analytics.schedule.recipientsPlaceholder')} required />
            </label>
          )}
          {validationMessage ? (
            <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-fg-red-700" role="alert">
              {validationMessage}
            </p>
          ) : null}
          {initialSchedule?.nextRunAt ? (
            <p className="text-xs font-semibold text-[var(--workbench-muted)]">
              {t('analytics.schedule.nextRun')}: {initialSchedule.nextRunAt}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-between gap-3 border-t border-[var(--workbench-border)] pt-4">
            <button
              className="text-sm font-semibold text-fg-red-700 disabled:opacity-50"
              disabled={isSaving || !initialSchedule}
              type="button"
              onClick={async () => {
                setIsSaving(true)
                try {
                  await onSave(null)
                } finally {
                  setIsSaving(false)
                }
              }}
            >
              {t('analytics.schedule.disable')}
            </button>
            <span className="flex gap-2">
              <button className="workbench-button-secondary min-h-10 px-4" disabled={isSaving} type="button" onClick={onClose}>{t('analytics.schedule.cancel')}</button>
              <button className="workbench-button-primary min-h-10 px-4 disabled:opacity-50" disabled={isSaving || !isTeamVisibilityValid} type="submit">{isSaving ? t('analytics.schedule.saving') : t('analytics.schedule.save')}</button>
            </span>
          </div>
        </form>
      </section>
    </div>
  )
}

/**
 * Lets people pick schedule recipients from the members by name, and type others who are not
 * listed. Members already saved as recipients stay checked even when they are no longer listed.
 *
 * @param props - Picker props.
 * @param props.initialRecipients - Member keys saved on the schedule.
 * @param props.members - Members to pick from.
 * @param props.t - Translator for labels.
 * @returns The recipient fieldset; checked boxes submit as `recipients`, typed keys as `recipientsOther`.
 */
function AnalyticsRecipientPicker({
  initialRecipients,
  members,
  t,
}: {
  initialRecipients: readonly string[]
  members: readonly AnalyticsMemberOption[]
  t: ReturnType<typeof createTranslator>
}) {
  const options = includeSelectedFilterOptions(createAnalyticsMemberOptions(members), initialRecipients)
  const initial = new Set(initialRecipients)
  return (
    <fieldset className="grid gap-1.5 text-sm font-semibold text-[var(--workbench-text)]" data-testid="analytics-recipient-picker">
      <legend>{t('analytics.schedule.recipients')}</legend>
      <div className="workbench-input grid max-h-40 gap-1 overflow-y-auto p-2">
        {options.map((option) => (
          <label
            className="flex min-w-0 cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-sm font-medium hover:bg-[var(--workbench-surface-muted)]"
            key={option.value}
          >
            <input
              className="h-4 w-4 shrink-0 accent-[var(--workbench-primary)]"
              defaultChecked={initial.has(option.value)}
              name="recipients"
              type="checkbox"
              value={option.value}
            />
            <span className="truncate" title={option.value}>{option.label}</span>
          </label>
        ))}
      </div>
      <label className="mt-1 grid gap-1 text-xs font-semibold text-[var(--workbench-muted)]">
        {t('analytics.schedule.recipientsOther')}
        <input className="workbench-input min-h-10 px-3" name="recipientsOther" />
      </label>
    </fieldset>
  )
}

/**
 * Picks a custom field by name. A saved field ID that is no longer offered stays selectable under
 * its ID so that opening the form does not change it.
 *
 * @param props - Select props.
 * @param props.className - Select class names.
 * @param props.fields - Custom fields to offer.
 * @param props.onSelect - Receives the chosen field ID.
 * @param props.required - Whether the form requires a field.
 * @param props.t - Translator for the placeholder option.
 * @param props.value - Selected field ID, or an empty string.
 * @returns The select element.
 */
function AnalyticsCustomFieldSelect({
  className,
  fields,
  onSelect,
  required = false,
  t,
  value,
}: {
  className: string
  fields: readonly AnalyticsCustomFieldOption[]
  onSelect: (fieldId: string) => void
  required?: boolean
  t: ReturnType<typeof createTranslator>
  value: string
}) {
  const options = includeSelectedFilterOptions(
    fields.map((field) => ({ label: field.label, value: field.id })),
    value ? [value] : [],
  )
  return (
    <select
      className={className}
      required={required}
      value={value}
      onChange={(event) => {
        if (event.target.value) onSelect(event.target.value)
      }}
    >
      <option disabled value="">{t('analytics.filter.customFieldChoose')}</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  )
}

/**
 * Converts members into picker options labelled by name, or by email for members without one.
 *
 * @param members - Members to offer.
 * @returns Options sorted by label.
 */
function createAnalyticsMemberOptions(members: readonly AnalyticsMemberOption[]) {
  return members
    .map((member) => ({ label: member.name?.trim() || member.email, value: member.id }))
    .sort((left, right) => left.label.localeCompare(right.label))
}

/**
 * Reads the schedule recipients from the picked members and the typed keys, without duplicates.
 *
 * @param data - Schedule form data.
 * @returns Recipient member keys.
 */
function readScheduleRecipients(data: FormData) {
  const picked = data.getAll('recipients').flatMap((value) =>
    typeof value === 'string' && value ? [value] : []
  )
  const typed = splitValues(String(data.get('recipientsOther') || '')) ?? []
  return [...new Set([...picked, ...typed])]
}

function AnalyticsLoadingState({ t }: { t: ReturnType<typeof createTranslator> }) {
  return (
    <div aria-label={t('analytics.loading')} className="grid gap-5" role="status">
      <div className="grid grid-cols-4 gap-4 max-[680px]:grid-cols-1">
        {Array.from({ length: 4 }, (_, index) => (
          <div className="h-28 animate-pulse rounded-lg border border-[var(--workbench-border)] bg-surface" key={index} />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-5 max-[900px]:grid-cols-1">
        <div className="h-80 animate-pulse rounded-lg border border-[var(--workbench-border)] bg-surface" />
        <div className="h-80 animate-pulse rounded-lg border border-[var(--workbench-border)] bg-surface" />
      </div>
    </div>
  )
}

function AnalyticsNoResults({ t }: { t: ReturnType<typeof createTranslator> }) {
  return (
    <section className="workbench-panel grid min-h-[320px] place-items-center px-6 py-12 text-center">
      <div>
        <p className="text-lg font-semibold text-[var(--workbench-text)]">{t('analytics.noResults.title')}</p>
        <p className="mx-auto mt-2 max-w-[520px] text-sm font-medium text-[var(--workbench-muted)]">{t('analytics.noResults.description')}</p>
      </div>
    </section>
  )
}

function createEvidenceInput(
  result: AnalyticsWidgetResult,
  snapshot: AnalyticsSnapshot,
  widget?: AnalyticsWidget,
) {
  return {
    asOf: snapshot.asOf,
    filter: snapshot.filter,
    limit: 40,
    metric: result.metric,
    slaTargetHours: widget?.slaTargetHours,
    timeZone: snapshot.timeZone,
    // The drill-down explains the displayed value, so it uses the widget's weighting.
    ...(widget?.weighting === 'effort' ? { weighting: 'effort' as const } : {}),
  } satisfies AnalyticsEvidenceInput
}

/**
 * Converts a widget result into chart points, with group labels resolved to names.
 *
 * @param result - Widget result.
 * @param timeZone - Time zone of calendar buckets.
 * @param groupBy - Dimension the widget groups by.
 * @param groupLabelLookup - Resolves group keys to names.
 * @returns Chart points.
 */
function normalizeWidgetPoints(
  result: AnalyticsWidgetResult,
  timeZone: string,
  groupBy: AnalyticsGroupBy | undefined,
  groupLabelLookup: AnalyticsGroupLabelLookup,
) {
  if (result.series.length > 0) {
    return result.series.map((point, index) => ({
      key: `${point.from}:${point.to}:${index}`,
      label: formatBucketLabel(point.from, point.to, timeZone),
      sampleSize: point.sampleSize,
      value: point.value,
    }))
  }

  return result.groups.map((group) => ({
    key: group.key,
    label: resolveAnalyticsGroupLabel(groupBy, group, groupLabelLookup),
    sampleSize: group.sampleSize,
    value: group.value,
  }))
}

function resolveWidgetType(
  widgets: readonly AnalyticsWidget[],
  widgetId: string,
) {
  return widgets.find((widget) => widget.id === widgetId)?.type ?? 'chart'
}

function readWidgetSize(widget?: AnalyticsWidget) {
  const size = readRecord(widget).size
  return size === 'small' || size === 'medium' || size === 'large'
    ? size
    : widget?.type === 'metric'
      ? 'small'
      : 'large'
}

function readWidgetVisualization(widget?: AnalyticsWidget) {
  return readRecord(widget).visualization === 'bar' ? 'bar' : 'line'
}

/**
 * Formats a metric value with its unit for display.
 *
 * @param value - Metric value, or null when it could not be calculated.
 * @param unit - Unit of the metric definition.
 * @param locale - Display locale.
 * @param t - Translator.
 * @param currency - ISO 4217 currency of a `money` value (ADR 0126).
 * @returns The formatted value.
 */
function formatMetricValue(
  value: number | null,
  unit: AnalyticsWidgetResult['definition']['unit'],
  locale: Locale,
  t: ReturnType<typeof createTranslator>,
  currency?: string,
) {
  if (value === null || !Number.isFinite(value)) {
    return t('analytics.value.unavailable')
  }

  if (unit === 'money' && currency !== undefined) {
    try {
      return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value)
    } catch {
      return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)} ${currency}`
    }
  }

  if (unit === 'usd') {
    return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(value)
  }
  if (unit === 'index') {
    return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)
  }
  const formatter = new Intl.NumberFormat(locale, {
    maximumFractionDigits: unit === 'count' || unit === 'tokens' ? 0 : 1,
  })
  const formatted = formatter.format(value)

  if (unit === 'hours') return t('analytics.value.hours').replace('{value}', formatted)
  if (unit === 'items-per-week') return t('analytics.value.perWeek').replace('{value}', formatted)
  if (unit === 'hours-per-week') return t('analytics.value.hoursPerWeek').replace('{value}', formatted)
  if (unit === 'percent') return `${formatted}%`
  if (unit === 'tokens') return t('analytics.value.tokens').replace('{value}', formatted)
  return formatted
}

/**
 * Copies a widget without its effort weighting, so it measures item counts.
 *
 * @param widget - Widget to copy.
 * @returns The copy without `weighting`.
 */
function withoutWidgetWeighting(widget: AnalyticsWidget): AnalyticsWidget {
  const copy = { ...widget }
  delete copy.weighting
  return copy
}

/**
 * Returns whether a metric can be weighted by the canonical estimate.
 *
 * @param metric - Widget metric.
 * @returns Whether it is throughput, velocity, or remaining scope.
 */
function isEffortWeightableMetric(metric: AnalyticsMetricKey): boolean {
  return metric === 'throughput' || metric === 'velocity' || metric === 'remaining-scope'
}

function formatForecastDate(
  value: string | null,
  locale: Locale,
  timeZone: string,
  t: ReturnType<typeof createTranslator>,
) {
  return value ? formatDateTime(value, locale, timeZone) : t('analytics.value.unavailable')
}

function formatDateTime(value: string, locale: Locale, timeZone: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value

  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone,
    }).format(date)
  } catch {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(date)
  }
}

function formatBucketLabel(from: string, to: string, timeZone: string) {
  const fromDate = formatAnalyticsCalendarDate(from, timeZone)
  const toDate = formatAnalyticsCalendarDate(to, timeZone)
  return fromDate === toDate ? fromDate : `${fromDate} – ${toDate}`
}

/**
 * Replaces the Team and Project IDs of table rows with their names.
 *
 * @param column - Table column key.
 * @param values - Row values; the row's Team qualifies its Project ID.
 * @param lookup - Resolves Team and Project names.
 * @returns The name for a known Team or Project ID, otherwise the value.
 */
function resolveTableValueName(
  column: string,
  values: AnalyticsTableRow['values'],
  lookup: AnalyticsGroupLabelLookup,
) {
  const value = values[column]
  if (typeof value !== 'string') return value
  if (column === 'teamId') return lookup.team?.(value) ?? value
  if (column === 'projectId') {
    return lookup.project?.(value, typeof values.teamId === 'string' ? values.teamId : undefined) ??
      value
  }
  return value
}

/**
 * Formats one table cell. The value of a Work Item cost row names its currency: the Workspace
 * currency of a `money` result, or US dollars of a `usd` one (ADR 0126).
 *
 * @param column - Column key.
 * @param value - Cell value.
 * @param result - Widget result the row belongs to.
 * @param locale - Display locale.
 * @param t - Translator.
 * @returns The formatted cell.
 */
function formatTableCell(
  column: string,
  value: string | number | boolean | null | undefined,
  result: AnalyticsWidgetResult,
  locale: Locale,
  t: ReturnType<typeof createTranslator>,
) {
  if (column !== 'value' || typeof value !== 'number' || !isWorkItemCostMetric(result.metric)) return formatTableValue(value)
  if (result.definition.unit === 'money' && result.currency === undefined) {
    return `${formatTableValue(value)} (${t('analytics.value.currencyUnknown')})`
  }
  return formatMetricValue(value, result.definition.unit, locale, t, result.currency)
}

function formatTableValue(value: string | number | boolean | null | undefined) {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'boolean') return value ? '✓' : '—'
  return String(value)
}

function formatAnalyticsWarning(
  warning: string,
  t: ReturnType<typeof createTranslator>,
) {
  if (warning === 'No effective completions were recorded in this period.') {
    return t('analytics.warning.noCompletions')
  }
  if (warning === 'No cycle time samples are available.') {
    return t('analytics.warning.noCycleTime')
  }
  if (warning === 'No lead time samples are available.') {
    return t('analytics.warning.noLeadTime')
  }
  if (warning === 'No Project scope changes were recorded in this period.') {
    return t('analytics.warning.noScopeChanges')
  }
  if (warning === 'No SLA samples are available.') {
    return t('analytics.warning.noSlaSamples')
  }
  if (warning === 'No Milestones match this report scope.') {
    return t('analytics.warning.noMilestones')
  }
  if (warning === 'Milestone history is not available for this run.') {
    return t('analytics.warning.milestoneHistoryUnavailable')
  }
  if (warning === 'Cycle and Milestone membership is not available for this run.') {
    return t('analytics.warning.planningGroupsUnavailable')
  }
  if (warning === 'Agent Run usage is not available for this run.') {
    return t('analytics.warning.agentUsageUnavailable')
  }
  if (warning === 'No Agent Runs with usage finished in this period.') {
    return t('analytics.warning.noAgentUsage')
  }
  if (warning === 'No Agent Runs finished in this period.') {
    return t('analytics.warning.noAgentRuns')
  }
  if (warning === 'Work Item cost is not available for this run.') {
    return t('analytics.warning.workItemCostUnavailable')
  }
  if (warning === 'No Work Items were completed in this period.') {
    return t('analytics.warning.noCompletedWorkItems')
  }
  if (warning === 'The AI cost is in US dollars and is not added to this currency; see the Work Item AI cost.') {
    return t('analytics.warning.workItemAgentCostSeparate')
  }
  if (warning === 'Earned value is not available for this run.') {
    return t('analytics.warning.earnedValueUnavailable')
  }
  if (warning === 'Earned value uses the Work Items\' current progress, so it is measured only when the as-of time is within the last day.') {
    return t('analytics.warning.earnedValueAsOf')
  }
  if (warning === 'No Project you manage in this scope has a baseline with planned effort.') {
    return t('analytics.warning.noEarnedValue')
  }
  const agentUsageWarnings = [
    [/^(\d+) Agent Run\(s\) whose cost you may not see were left out of the estimated cost\.$/u, 'analytics.warning.agentCostHidden'],
    [/^(\d+) Agent Run\(s\) reported no estimated cost and counted as zero\.$/u, 'analytics.warning.agentCostMissing'],
    [/^(\d+) Agent Run\(s\) had more usage than one read returns, so the total is a lower bound\.$/u, 'analytics.warning.agentUsageTruncated'],
    [/^(\d+) Agent Run\(s\) were left out because their Work Item has more runs or reports than one read returns\.$/u, 'analytics.warning.agentOutcomeUnknown'],
    [/^(\d+) Work Item\(s\) of Teams whose costs you may not see were left out\.$/u, 'analytics.warning.workItemCostHidden'],
    [/^(\d+) time entr\(ies\) recorded in another currency were left out\.$/u, 'analytics.warning.workItemCostOtherCurrency'],
    [/^(\d+) Work Item\(s\) had more Agent Runs or usage than one read returns, so their AI cost is a lower bound\.$/u, 'analytics.warning.workItemAgentCostTruncated'],
    [/^(\d+) Project\(s\) you do not manage were left out of the earned value\.$/u, 'analytics.warning.earnedValueUnmanaged'],
    [/^(\d+) Project\(s\) have no baseline with planned effort and were left out\.$/u, 'analytics.warning.earnedValueWithoutBaseline'],
  ] as const satisfies readonly (readonly [RegExp, MessageKey])[]
  for (const [pattern, key] of agentUsageWarnings) {
    const count = pattern.exec(warning)?.[1]
    if (count) return t(key).replace('{count}', count)
  }
  const milestonesWithoutHistory = /^(\d+) Milestone\(s\) have no recorded date history; their current date is shown since creation\.$/u
    .exec(warning)
  if (milestonesWithoutHistory?.[1]) {
    return t('analytics.warning.milestonesWithoutHistory').replace('{count}', milestonesWithoutHistory[1])
  }
  const unestimatedCompletions = /^(\d+) completed Work Item\(s\) had no estimate and counted as zero effort\.$/u
    .exec(warning)
  if (unestimatedCompletions?.[1]) {
    return t('analytics.warning.unestimatedCompletions').replace(
      '{count}',
      unestimatedCompletions[1],
    )
  }
  const invalidDueDates = /^(\d+) Work Item due date value\(s\) were invalid and excluded\.$/u
    .exec(warning)
  if (invalidDueDates?.[1]) {
    return t('analytics.warning.invalidDueDates').replace(
      '{count}',
      invalidDueDates[1],
    )
  }
  return warning
}

function splitValues(value: string) {
  const values = [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))]
  return values.length > 0 ? values : undefined
}

function customFieldOperatorNeedsValue(
  operator: AnalyticsCustomFieldFilter['operator'],
) {
  return operator !== 'is-empty' && operator !== 'is-not-empty'
}

function formatCustomFieldFilterValue(
  value: AnalyticsCustomFieldFilter['value'],
) {
  return Array.isArray(value) ? value.join(', ') : String(value ?? '')
}

/**
 * Keeps a text input's draft and commits it after the user pauses typing.
 *
 * @param sourceValue - Value shown while the user is not editing.
 * @param onCommit - Receives the draft and the source value the user started editing from.
 * @param delayMilliseconds - Pause before the draft is committed.
 * @returns The draft value with update and flush handlers.
 */
function useDebouncedDraft(
  sourceValue: string,
  onCommit: (value: string, editedFrom: string) => void,
  delayMilliseconds = 400,
) {
  const [value, setValue] = useState(sourceValue)
  const valueRef = useRef(sourceValue)
  const editedFromRef = useRef(sourceValue)
  const isDirtyRef = useRef(false)
  // Bumped after each commit so the draft resyncs even when the source string did not change.
  const [commitCount, setCommitCount] = useState(0)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const commitRef = useRef(onCommit)

  useEffect(() => {
    commitRef.current = onCommit
  }, [onCommit])

  useEffect(() => {
    if (!isDirtyRef.current) {
      valueRef.current = sourceValue
      editedFromRef.current = sourceValue
      setValue(sourceValue)
    }
  }, [sourceValue, commitCount])

  useEffect(() => () => {
    if (timeoutRef.current !== undefined) {
      clearTimeout(timeoutRef.current)
    }
  }, [])

  const flush = useCallback(() => {
    if (!isDirtyRef.current) return
    if (timeoutRef.current !== undefined) {
      clearTimeout(timeoutRef.current)
      timeoutRef.current = undefined
    }
    isDirtyRef.current = false
    commitRef.current(valueRef.current, editedFromRef.current)
    setCommitCount((count) => count + 1)
  }, [])

  const update = useCallback((nextValue: string) => {
    if (timeoutRef.current !== undefined) {
      clearTimeout(timeoutRef.current)
    }
    valueRef.current = nextValue
    isDirtyRef.current = true
    setValue(nextValue)
    timeoutRef.current = setTimeout(() => {
      timeoutRef.current = undefined
      isDirtyRef.current = false
      commitRef.current(nextValue, editedFromRef.current)
      setCommitCount((count) => count + 1)
    }, delayMilliseconds)
  }, [delayMilliseconds])

  return { flush, update, value }
}

function uniqueProjects(teams: readonly ProjectDirectoryTeam[]) {
  const projects = new Map<string, { id: string; name: string }>()
  for (const team of teams) {
    for (const project of team.projects) {
      if (!projects.has(project.id)) {
        projects.set(project.id, { id: project.id, name: project.name })
      }
    }
  }
  return [...projects.values()]
}

function includeSelectedFilterOptions(
  options: Array<{ label: string; value: string }>,
  selectedValues?: readonly string[],
) {
  const nextOptions = [...options]
  const knownValues = new Set(options.map((option) => option.value))
  for (const value of selectedValues ?? []) {
    if (!knownValues.has(value)) {
      nextOptions.push({ label: value, value })
      knownValues.add(value)
    }
  }
  return nextOptions
}

function moveItem<T>(items: readonly T[], from: number, to: number) {
  if (to < 0 || to >= items.length || from === to) return [...items]
  const next = [...items]
  const [item] = next.splice(from, 1)
  if (item !== undefined) next.splice(to, 0, item)
  return next
}

function readScheduleFrequency(value: FormDataEntryValue | null) {
  return value === 'daily' || value === 'monthly' ? value : 'weekly'
}

function createAnalyticsClientId(prefix: string) {
  const suffix = globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `${prefix}-${suffix}`
}

