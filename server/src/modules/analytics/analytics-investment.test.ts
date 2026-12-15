import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  ANALYTICS_INVESTMENT_UNAVAILABLE_WARNING,
  analyticsSnapshotReadInvestment,
  createAnalyticsInvestmentWidgetParts,
  type AnalyticsInvestment,
} from './analytics-investment'
import { createAnalyticsCsv, createAnalyticsPdf, createAnalyticsSnapshot } from './analytics'
import { analyticsSnapshotReadAgentCost } from './analytics-agent-usage'

/** pdf.js character maps that decode the Japanese text of the PDF. */
const pdfCMapDirectory = `${dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')))}/cmaps/`

/**
 * Extracts the text of every page of a PDF with pdf.js.
 *
 * @param bytes - PDF bytes.
 * @returns Page texts joined without separators.
 */
async function readPdfText(bytes: Uint8Array) {
  const loadingTask = getDocument({ data: bytes, cMapUrl: pdfCMapDirectory, cMapPacked: true })
  const document = await loadingTask.promise
  const pages = await Promise.all(
    Array.from({ length: document.numPages }, async (_, index) => {
      const page = await document.getPage(index + 1)
      const content = await page.getTextContent()
      return content.items.flatMap((item) => 'str' in item ? [item.str] : []).join('')
    }),
  )
  await loadingTask.destroy()
  return pages.join('')
}

/** Two Teams' time: 160 hours of new development, 80 of operations, and 80 without a category. */
const investment: AnalyticsInvestment = {
  categories: [
    { key: 'new-development', label: 'new-development', group: 'capex' },
    { key: 'operations', label: 'Run', group: 'opex' },
    { key: 'unclassified', label: 'unclassified', group: 'unclassified' },
  ],
  personMonthHours: 160,
  currency: 'JPY',
  currencyFractionDigits: 0,
  measuredTeamIds: ['alpha', 'beta'],
  unmeasuredTeamCount: 1,
  cells: [
    { teamId: 'alpha', categoryKey: 'new-development', minutes: 120 * 60, costMinorByCurrency: { JPY: 600_000 } },
    { teamId: 'beta', categoryKey: 'new-development', minutes: 40 * 60, costMinorByCurrency: { JPY: 200_000, USD: 5_000 } },
    { teamId: 'beta', categoryKey: 'operations', minutes: 80 * 60, costMinorByCurrency: { JPY: 300_000 } },
    { teamId: 'alpha', categoryKey: 'unclassified', minutes: 80 * 60, costMinorByCurrency: {} },
  ],
  teamScopeKeys: ['scope:alpha', 'scope:beta', 'scope:gamma', 'whole-team:alpha', 'whole-team:beta'],
}

test('converts hours to person-months by category and by Team', () => {
  const byCategory = createAnalyticsInvestmentWidgetParts(
    { type: 'chart', metric: 'investment-person-months', groupBy: { dimension: 'investment-category' } },
    investment,
  )
  expect(byCategory.value).toBe(2)
  expect(byCategory.groups.map((group) => [group.key, group.label, group.value, group.sampleSize])).toEqual([
    ['new-development', 'new-development', 1, 2],
    ['operations', 'Run', 0.5, 1],
    ['unclassified', 'unclassified', 0.5, 1],
  ])
  const byTeam = createAnalyticsInvestmentWidgetParts(
    { type: 'chart', metric: 'investment-person-months', groupBy: { dimension: 'team' } },
    investment,
  )
  expect(byTeam.groups.map((group) => [group.key, group.value])).toEqual([['alpha', 1.25], ['beta', 0.75]])
  expect(byCategory.warnings).toEqual(['1 Team(s) you do not manage as a whole were left out.'])
})

test('gives the share of each accounting group, and the Capex share without a grouping', () => {
  const byGroup = createAnalyticsInvestmentWidgetParts(
    { type: 'chart', metric: 'investment-share', groupBy: { dimension: 'investment-group' } },
    investment,
  )
  expect(byGroup.groups.map((group) => [group.key, group.value])).toEqual([['capex', 50], ['opex', 25], ['unclassified', 25]])
  const capex = createAnalyticsInvestmentWidgetParts({ type: 'metric', metric: 'investment-share' }, investment)
  expect(capex.value).toBe(50)
})

test('adds up cost in the Workspace currency and names the currencies left out', () => {
  const cost = createAnalyticsInvestmentWidgetParts({ type: 'table', metric: 'investment-cost' }, investment)
  expect(cost.value).toBe(1_100_000)
  expect(cost.currency).toBe('JPY')
  expect(cost.rows.map((row) => row.values)).toEqual([
    { investmentGroup: 'capex', hours: 160, personMonths: 1, share: 50, cost: 800_000 },
    { investmentGroup: 'opex', hours: 80, personMonths: 0.5, share: 25, cost: 300_000 },
    { investmentGroup: 'unclassified', hours: 80, personMonths: 0.5, share: 25, cost: 0 },
  ])
  expect(cost.warnings).toContain('Cost recorded in USD was left out of the JPY cost.')
})

test('has no share when no time was recorded', () => {
  const parts = createAnalyticsInvestmentWidgetParts({ type: 'metric', metric: 'investment-share' }, { ...investment, cells: [] })
  expect(parts.value).toBeNull()
  expect(parts.warnings).toContain('No time was recorded in this period by the Teams you manage.')
})

test('a run without the time returns only the unavailable warning, and its snapshot fixes no investment Teams', () => {
  const query = {
    filter: { period: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.999Z' } },
    widgets: [{ id: 'share', title: 'Share', type: 'metric' as const, metric: 'investment-share' as const }],
    asOf: '2026-07-01T00:00:00.000Z',
    timeZone: 'UTC',
  }
  const without = createAnalyticsSnapshot({ workItems: [], events: [], authorizedProjectIds: new Set(), query })
  expect(without.widgets[0]?.warnings).toEqual([ANALYTICS_INVESTMENT_UNAVAILABLE_WARNING])
  expect(analyticsSnapshotReadInvestment(without)).toBe(false)
  expect(analyticsSnapshotReadAgentCost(without)).toBe(false)
  const withTime = createAnalyticsSnapshot({ workItems: [], events: [], authorizedProjectIds: new Set(), query, investment })
  expect(withTime.widgets[0]?.value).toBe(50)
  expect(analyticsSnapshotReadInvestment(withTime)).toBe(true)
  expect(analyticsSnapshotReadAgentCost(withTime)).toBe(false)
  expect(withTime.permissionScopeHash).not.toBe(without.permissionScopeHash)
  // Another Team in the report scope changes the scope the snapshot fixed.
  const widerScope = createAnalyticsSnapshot({
    workItems: [],
    events: [],
    authorizedProjectIds: new Set(),
    query,
    investment: { ...investment, teamScopeKeys: [...investment.teamScopeKeys, 'scope:delta'] },
  })
  expect(widerScope.permissionScopeHash).not.toBe(withTime.permissionScopeHash)
})

test('the CSV and PDF keep every figure of an investment table row, with the cost currency', async () => {
  const snapshot = createAnalyticsSnapshot({
    workItems: [],
    events: [],
    authorizedProjectIds: new Set(),
    investment,
    query: {
      filter: { period: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.999Z' } },
      widgets: [{ id: 'by-category', title: 'By category', type: 'table', metric: 'investment-share' }],
      asOf: '2026-07-01T00:00:00.000Z',
      timeZone: 'UTC',
    },
  })
  const pdf = await readPdfText(createAnalyticsPdf(snapshot))
  expect(pdf).toContain('Run (Operations (Opex)): 80 hours · 0.5 person-months · 25 %')
  expect(pdf).toContain('300000 JPY')
  const lines = createAnalyticsCsv(snapshot).split('\r\n')
  const operations = lines.find((line) => line.includes(',operations,'))
  expect(operations).toContain(',25,')
  expect(operations).toContain('group=opex; hours=80; personMonths=0.5; share=25; cost=300000 JPY')
  // Built-in categories take the export language's names; a Workspace name stays as it is.
  const japanese = await readPdfText(createAnalyticsPdf(snapshot, 'ja'))
  expect(japanese).toContain('新規開発 (開発')
  expect(japanese).toContain('区分なし (区分なし)')
  expect(japanese).toContain('Run (運用')
  expect(createAnalyticsCsv(snapshot, 'ja')).toContain(',new-development,新規開発,')
})
