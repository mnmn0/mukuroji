import type { Meta, StoryObj } from '@storybook/react-vite'
import type { AnalyticsWidgetResult } from '@mukuroji/contracts'
import { MemoryRouter } from 'react-router'
import { analyticsReportFixtures, analyticsSnapshotFixture } from '../fixtures'
import { createTranslator } from '../../shared/i18n/i18n'
import { createScorecardSections } from '../model/teamScorecard'
import { TeamAnalyticsView } from './TeamAnalyticsView'

/**
 * Creates a scorecard result.
 *
 * @param widgetId - Question id.
 * @param unit - Unit of the value.
 * @param value - Value.
 * @param sampleSize - Items counted.
 * @returns Widget result.
 */
function answer(widgetId: string, unit: AnalyticsWidgetResult['definition']['unit'], value: number | null, sampleSize: number): AnalyticsWidgetResult {
  return {
    widgetId,
    metric: 'lead-time',
    definition: { key: 'lead-time', version: 1, label: widgetId, unit, description: '' },
    value,
    sampleSize,
    series: [],
    groups: [],
    rows: [],
    warnings: [],
  }
}

/** Scorecard sections shown by the stories. */
const sections = createScorecardSections({
  ...analyticsSnapshotFixture,
  widgets: [
    answer('lead-time', 'hours', 52.5, 18),
    answer('cycle-time', 'hours', 21, 18),
    answer('rework', 'percent', 12.5, 24),
    answer('failure', 'percent', 8.3, 24),
    answer('intervention', 'percent', 33.3, 24),
    answer('autonomy', 'percent', 58.3, 24),
    answer('agent-cost', 'usd', 182.4, 24),
    answer('unit-cost', 'usd', 41.2, 18),
    answer('unit-cost-median', 'usd', 35, 18),
    answer('item-agent-cost', 'usd', null, 0),
  ],
})

/** Storybook metadata of TeamAnalyticsView. */
const meta = {
  title: 'Analytics/TeamAnalyticsView',
  component: TeamAnalyticsView,
  decorators: [(Story) => <MemoryRouter><Story /></MemoryRouter>],
  args: {
    tab: 'scorecard',
    period: 30,
    sections,
    isScorecardLoading: false,
    hasScorecardError: false,
    reports: analyticsReportFixtures,
    isReportsLoading: false,
    hasReportsError: false,
    locale: 'ja',
    reportPath: (report) => `/reports?report=${report.id}`,
    newReportPath: '/reports',
    onTabChange: () => undefined,
    onPeriodChange: () => undefined,
    onRetryScorecard: () => undefined,
    onRetryReports: () => undefined,
    t: createTranslator('ja'),
  },
} satisfies Meta<typeof TeamAnalyticsView>

export default meta

/** Story type of TeamAnalyticsView. */
type Story = StoryObj<typeof meta>

/** The scorecard asked as questions. */
export const Scorecard: Story = {}

/** The saved reports with their metrics and deliveries. */
export const SavedReports: Story = { args: { tab: 'reports' } }

/** The scorecard on a phone. */
export const Phone: Story = { globals: { viewport: { value: 'mobile1', isRotated: false } } }
