import { describe, expect, test } from 'bun:test'
import {
  createAnalyticsTemplateWidgets,
  createDefaultAnalyticsWidgets,
  isAnalyticsReportTemplate,
  setWorkItemCostAggregation,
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

  test('moves a template unit cost title with its aggregation and keeps titles the user wrote', () => {
    const widgets = createAnalyticsTemplateWidgets('ai-scorecard', 'ja')
    const median = widgets.find((widget) => widget.aggregation === 'median')
    if (median === undefined) throw new Error('median card missing')
    const mean = setWorkItemCostAggregation(median, 'mean')
    expect(mean.aggregation).toBeUndefined()
    expect(mean.title).toBe('Economics · Work Item 単価')
    expect(setWorkItemCostAggregation(mean, 'median').title).toBe('Economics · Work Item 単価（中央値）')
    const custom = setWorkItemCostAggregation({ ...median, title: '自分の題' }, 'mean')
    expect(custom.title).toBe('自分の題')
    const agentCost = widgets.find((widget) => widget.metric === 'work-item-agent-cost')
    if (agentCost === undefined) throw new Error('agent cost card missing')
    const agentMedian = setWorkItemCostAggregation(agentCost, 'median')
    expect(agentMedian.aggregation).toBe('median')
    expect(agentMedian.title).toBe('Economics · Work Item あたりの AI コスト（中央値）')
    expect(setWorkItemCostAggregation(agentMedian, 'mean').title).toBe(agentCost.title)
    // The title follows in the language it was saved in, whatever the display language is now.
    const english = createAnalyticsTemplateWidgets('ai-scorecard', 'en').find((widget) => widget.aggregation === 'median')
    expect(english?.title).toBe('Economics · Work Item unit cost (median)')
    if (english === undefined) throw new Error('median card missing')
    expect(setWorkItemCostAggregation(english, 'mean').title).toBe('Economics · Work Item unit cost')
  })
})
