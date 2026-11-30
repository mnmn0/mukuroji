import { describe, expect, test } from 'bun:test'
import {
  createAnalyticsTemplateWidgets,
  createDefaultAnalyticsWidgets,
  isAnalyticsReportTemplate,
} from '../src/analytics/model/defaults'

describe('Analytics default widgets', () => {
  test('localizes metric titles while preserving chart and table semantics', () => {
    expect(createDefaultAnalyticsWidgets('ja').map((widget) => widget.title))
      .toEqual([
        'Throughput',
        'Cycle time',
        'WIP',
        '期限超過',
        'Throughput の推移',
        'チーム別 Cycle time',
        '期限超過 Work Item',
      ])
    expect(createDefaultAnalyticsWidgets('en').map((widget) => widget.title))
      .toEqual([
        'Throughput',
        'Cycle time',
        'WIP',
        'Overdue',
        'Throughput trend',
        'Cycle time by team',
        'Overdue work items',
      ])
  })

  test('lays out the AI-driven development scorecard by observation area (ADR 0126)', () => {
    const widgets = createAnalyticsTemplateWidgets('ai-scorecard', 'ja')
    expect(widgets.map((widget) => [widget.title, widget.metric, widget.aggregation ?? null])).toEqual([
      ['Flow · Lead time', 'lead-time', null],
      ['Flow · Cycle time', 'cycle-time', null],
      ['Quality · エージェントの手戻り率', 'agent-rework-rate', null],
      ['Quality · Agent Run の失敗率', 'agent-run-failure-rate', null],
      ['Autonomy · 人の介入率', 'agent-intervention-rate', null],
      ['Autonomy · 自律完遂率', 'agent-autonomy-rate', null],
      ['Economics · エージェントの推定費用', 'agent-cost', null],
      ['Economics · Work Item 単価', 'work-item-unit-cost', null],
      ['Economics · Work Item 単価（中央値）', 'work-item-unit-cost', 'median'],
      ['Economics · Work Item あたりの AI コスト', 'work-item-agent-cost', null],
      ['Autonomy · 週ごとの自律完遂率', 'agent-autonomy-rate', null],
    ])
    expect(new Set(widgets.map((widget) => widget.id)).size).toBe(widgets.length)
    expect(isAnalyticsReportTemplate('ai-scorecard')).toBe(true)
    expect(isAnalyticsReportTemplate('unknown')).toBe(false)
  })
})
